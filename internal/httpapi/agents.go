package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/spirilis/kagent-pwa/internal/controller"
	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/metrics"
)

// Creating an agent is the server's own call, not a proxied one, because it may come with a new egress policy
// and/or new RemoteMCPServers: several writes that should all happen or none, and a policy name only the server
// can pick without racing another request.

// AgentController is what creating an agent needs from kagent, bound to one user (*controller.User).
type AgentController interface {
	AgentSpec(ctx context.Context, ref controller.Ref) (map[string]any, error)
	CreateAgent(ctx context.Context, ref controller.Ref, spec map[string]any) error
	CreateEgressPolicy(ctx context.Context, ref controller.Ref, spec map[string]any) error
	DeleteEgressPolicy(ctx context.Context, ref controller.Ref) error
	ListToolServers(ctx context.Context) ([]*apiv1.ToolServer, error)
	CreateToolServer(ctx context.Context, ref controller.Ref, spec map[string]any, secrets []*apiv1.SecretMaterial) error
	DeleteToolServer(ctx context.Context, ref controller.Ref) error
}

type newMCPHeader struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Secret bool   `json:"secret,omitempty"`
}

type newMCPServer struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	URL         string         `json:"url"`
	Protocol    string         `json:"protocol,omitempty"`
	Headers     []newMCPHeader `json:"headers,omitempty"`
}

type createAgent struct {
	Name         string           `json:"name"`
	Spec         map[string]any   `json:"spec"` // the Agent's spec
	EgressPolicy *newEgressPolicy `json:"egressPolicy,omitempty"`
	MCPServers   []newMCPServer   `json:"mcpServers,omitempty"`
}

// newEgressPolicy is made along with the agent and added to its egressPolicyRefs.
type newEgressPolicy struct {
	Name string `json:"name"` // blank: named after the agent
	// Destinations are the policy's spec.destinations, except that a rule's secretKeyRef with a key and no name
	// means the policy's own Secret of typed-in values (the browser cannot know its name yet).
	Destinations []any `json:"destinations"`
	// Values are the typed-in credentials, by key.
	Values map[string]string `json:"values"`
}

type createdAgent struct {
	Namespace    string   `json:"namespace"`
	Name         string   `json:"name"`
	EgressPolicy string   `json:"egressPolicy,omitempty"` // the policy made with it
	MCPServers   []string `json:"mcpServers,omitempty"`   // the RemoteMCPServers made with it
}

const (
	maxName       = 63
	maxMCPServers = 16
	maxMCPHeaders = 64
	// maxPolicyNames is how many names (<agent>, <agent>-1, …) are tried for a policy the user did not name.
	maxPolicyNames = 100
	// A phone that drops off mid-request must not leave half of it done, so the work outlives the request.
	createAgentTimeout = 45 * time.Second
	cleanupTimeout     = 15 * time.Second
)

// settle is how long to wait between looks at something made a moment ago: kagent reads from a cache, which may not
// have it yet. settleTries looks are made before a NotFound is believed.
var settle = 250 * time.Millisecond

const settleTries = 8

// settled calls f until it answers anything but NotFound, or has had time to.
func settled(ctx context.Context, f func() error) error {
	for n := 1; ; n++ {
		err := f()
		if status.Code(err) != codes.NotFound || n == settleTries {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(settle):
		}
	}
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`)

func validName(n string) bool { return len(n) <= maxName && dnsLabel.MatchString(n) }

// apiErr is an error with the problem it is answered with.
type apiErr struct {
	status       int
	code, detail string
}

func asAPIErr(err error) *apiErr {
	var ae *apiErr
	if errors.As(err, &ae) {
		return ae
	}
	return &apiErr{http.StatusBadGateway, "controller", err.Error()}
}

func (e *apiErr) Error() string { return e.detail }

// POST /api/v1/agents: create an agent, and an egress policy with it when asked.
func (s *Server) createAgent(w http.ResponseWriter, r *http.Request) {
	if s.Agents == nil {
		problem(w, http.StatusNotImplemented, "not_configured", "this server cannot call the kagent controller itself, so it cannot create agents")
		return
	}
	var in createAgent
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxJSONBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			problem(w, http.StatusRequestEntityTooLarge, "too_large", "the agent is too large to create here")
			return
		}
		problem(w, http.StatusBadRequest, "bad_request", "body must be {name, spec, egressPolicy?, mcpServers?}")
		return
	}
	u, _ := identity.FromContext(r.Context())
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), createAgentTimeout)
	defer cancel()
	out, err := s.doCreateAgent(ctx, u, in)
	if err != nil {
		var ae *apiErr
		if !errors.As(err, &ae) {
			ae = &apiErr{http.StatusBadGateway, "controller", err.Error()}
		}
		s.log().Warn("agent not created", "user", u.Name, "agent", in.Name, "err", ae.detail)
		problem(w, ae.status, ae.code, ae.detail)
		return
	}
	s.log().Info("agent created", "user", u.Name, "agent", out.Namespace+"/"+out.Name, "egressPolicy", out.EgressPolicy)
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) doCreateAgent(ctx context.Context, u identity.User, in createAgent) (*createdAgent, error) {
	if !validName(in.Name) {
		return nil, invalid("the agent's name must be lowercase letters, digits and '-', start and end with a letter or digit, at most 63 characters")
	}
	if in.Spec == nil {
		return nil, invalid("spec is required")
	}
	if err := s.authorize(ctx, u, "agents", "create"); err != nil {
		return nil, err
	}
	c, err := s.Agents(u)
	if err != nil {
		return nil, &apiErr{http.StatusForbidden, "forbidden", "the kagent controller would not know who you are"}
	}
	agent := controller.Ref{Namespace: s.Namespace, Name: in.Name}
	out := &createdAgent{Namespace: agent.Namespace, Name: agent.Name}

	if in.EgressPolicy == nil && len(in.MCPServers) == 0 {
		if err := c.CreateAgent(ctx, agent, in.Spec); err != nil {
			return nil, agentError(err, in.Name)
		}
		return out, nil
	}

	if err := validateMCPServers(in.MCPServers); err != nil {
		return nil, err
	}
	if len(in.MCPServers) > 0 {
		if err := s.authorize(ctx, u, "remotemcpservers", "create"); err != nil {
			return nil, err
		}
	}

	var p *newEgressPolicy
	var refs []any
	var keys []string
	if in.EgressPolicy != nil {
		p = in.EgressPolicy
		p.Name = strings.TrimSpace(p.Name)
		if p.Name != "" && !validName(p.Name) {
			return nil, invalid("the egress policy's name must be lowercase letters, digits and '-', start and end with a letter or digit, at most 63 characters")
		}
		if len(p.Destinations) == 0 {
			return nil, invalid("the egress policy needs at least one destination")
		}
		var err error
		refs, err = policyRefs(in.Spec)
		if err != nil {
			return nil, err
		}
		keys = typedKeys(p.Destinations)
		if err := s.authorize(ctx, u, "egresspolicies", "create"); err != nil {
			return nil, err
		}
		if len(keys) > 0 {
			if s.Secrets == nil {
				return nil, &apiErr{http.StatusNotImplemented, "not_configured", "typed-in secrets need the Kubernetes API, which this server has no access to"}
			}
			if err := s.authorize(ctx, u, "secrets", "update"); err != nil {
				return nil, err
			}
		} else if len(p.Values) > 0 {
			return nil, invalid("values for an egress policy with no typed-in credentials")
		}
	}

	// Nothing is made for an agent that cannot be: the common mistake, a name already in use, is found first.
	switch _, err := c.AgentSpec(ctx, agent); {
	case err == nil:
		return nil, agentError(status.Error(codes.AlreadyExists, ""), in.Name)
	case status.Code(err) != codes.NotFound:
		return nil, agentError(err, in.Name)
	}

	// Pre-flight check existing MCP server names before creating anything.
	if len(in.MCPServers) > 0 {
		existing, err := c.ListToolServers(ctx)
		if err != nil {
			return nil, grpcErr(err, "MCP server list")
		}
		prefix := agent.Namespace + "/"
		taken := map[string]bool{}
		for _, ts := range existing {
			if strings.HasPrefix(ts.GetRef(), prefix) {
				taken[strings.TrimPrefix(ts.GetRef(), prefix)] = true
			}
		}
		for _, ms := range in.MCPServers {
			if taken[ms.Name] {
				return nil, &apiErr{http.StatusConflict, "mcp_server_exists", fmt.Sprintf("an MCP server named %s already exists", ms.Name)}
			}
		}
	}

	// Create any new RemoteMCPServers first.
	var createdServers []controller.Ref
	for _, ms := range in.MCPServers {
		ref := controller.Ref{Namespace: agent.Namespace, Name: ms.Name}
		spec, secrets := buildMCPServerPayload(ms)
		if err := c.CreateToolServer(ctx, ref, spec, secrets); err != nil {
			var why *apiErr
			if status.Code(err) == codes.AlreadyExists {
				why = &apiErr{http.StatusConflict, "mcp_server_exists", fmt.Sprintf("an MCP server named %s already exists", ms.Name)}
			} else {
				why = grpcErr(err, "MCP server")
			}
			return nil, s.undoMCPServers(ctx, c, createdServers, why)
		}
		createdServers = append(createdServers, ref)
		out.MCPServers = append(out.MCPServers, ref.Name)
	}

	var policy controller.Ref
	hasPolicy := false
	if p != nil {
		var err error
		policy, err = makePolicy(ctx, c, agent, p)
		if err != nil {
			return nil, s.undoMCPServers(ctx, c, createdServers, asAPIErr(err))
		}
		hasPolicy = true
		out.EgressPolicy = policy.Name
		if len(keys) > 0 {
			if _, err := s.Secrets.Put(ctx, policy.Name, keys, p.Values, u); err != nil {
				metrics.EgressSecretWrites.WithLabelValues("error").Inc()
				why := asAPIErr(s.undoPolicy(ctx, c, policy, secretErr(err)))
				return nil, s.undoMCPServers(ctx, c, createdServers, why)
			}
			metrics.EgressSecretWrites.WithLabelValues("ok").Inc()
			s.log().Info("egress secret written", "user", u.Name, "secret", policy.Namespace+"/"+manualsecret.Name(policy.Name), "keys", keys)
		}
		in.Spec["egressPolicyRefs"] = append(refs, map[string]any{"name": policy.Name})
	}

	if err := c.CreateAgent(ctx, agent, in.Spec); err != nil {
		why := agentError(err, in.Name)
		if refused(err) {
			if hasPolicy {
				why = asAPIErr(s.undoPolicy(ctx, c, policy, why))
			}
			return nil, s.undoMCPServers(ctx, c, createdServers, why)
		}
		// No clear answer (a timeout, a dropped connection): the agent may be there.
		if !hasPolicy {
			return nil, s.undoMCPServers(ctx, c, createdServers, why)
		}
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
		defer cancel()
		var spec map[string]any
		gerr := settled(cctx, func() (err error) { spec, err = c.AgentSpec(cctx, agent); return })
		switch {
		case gerr == nil && uses(spec, policy.Name):
			return out, nil
		case gerr == nil || status.Code(gerr) == codes.NotFound:
			why = asAPIErr(s.undoPolicy(ctx, c, policy, why))
			return nil, s.undoMCPServers(ctx, c, createdServers, why)
		default:
			why.detail += fmt.Sprintf(". The agent may or may not have been created; its egress policy %s was kept", policy.Name)
			return nil, why
		}
	}
	return out, nil
}

var (
	headerTokenRe  = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
	badSecretKeyRe = regexp.MustCompile(`[^-._a-z0-9]`)
)

var blockedSecretHeaders = map[string]bool{
	"host": true, "connection": true, "content-length": true, "transfer-encoding": true,
	"te": true, "trailer": true, "upgrade": true, "keep-alive": true,
	"proxy-authorization": true, "proxy-authenticate": true, "cookie": true,
}

func validateMCPServers(servers []newMCPServer) error {
	if len(servers) > maxMCPServers {
		return invalid(fmt.Sprintf("create at most %d MCP servers at once", maxMCPServers))
	}
	seen := map[string]bool{}
	for _, ms := range servers {
		if !validName(ms.Name) {
			return invalid("each MCP server name must be lowercase letters, digits and '-', start and end with a letter or digit, at most 63 characters")
		}
		if seen[ms.Name] {
			return invalid(fmt.Sprintf("MCP server %s is listed twice", ms.Name))
		}
		seen[ms.Name] = true
		if strings.TrimSpace(ms.Description) == "" {
			return invalid(fmt.Sprintf("MCP server %s needs a description", ms.Name))
		}
		u, err := url.Parse(strings.TrimSpace(ms.URL))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return invalid(fmt.Sprintf("MCP server %s needs an http:// or https:// URL", ms.Name))
		}
		if ms.Protocol != "" && ms.Protocol != "STREAMABLE_HTTP" && ms.Protocol != "SSE" {
			return invalid(fmt.Sprintf("MCP server %s protocol must be STREAMABLE_HTTP or SSE", ms.Name))
		}
		if len(ms.Headers) > maxMCPHeaders {
			return invalid(fmt.Sprintf("MCP server %s supports at most %d headers", ms.Name, maxMCPHeaders))
		}
		seenHdr := map[string]bool{}
		for _, h := range ms.Headers {
			hn := strings.TrimSpace(h.Name)
			if hn == "" || len(hn) > 256 {
				return invalid(fmt.Sprintf("MCP server %s has an invalid header name", ms.Name))
			}
			low := strings.ToLower(hn)
			if seenHdr[low] {
				return invalid(fmt.Sprintf("MCP server %s lists header %s twice", ms.Name, hn))
			}
			seenHdr[low] = true
			if h.Secret {
				if !headerTokenRe.MatchString(hn) {
					return invalid(fmt.Sprintf("MCP server %s secret header %s has invalid characters", ms.Name, hn))
				}
				if blockedSecretHeaders[low] {
					return invalid(fmt.Sprintf("MCP server %s header %s cannot carry a secret", ms.Name, hn))
				}
			}
			if h.Value == "" {
				return invalid(fmt.Sprintf("MCP server %s header %s needs a value", ms.Name, hn))
			}
		}
	}
	return nil
}

func buildMCPServerPayload(ms newMCPServer) (map[string]any, []*apiv1.SecretMaterial) {
	proto := ms.Protocol
	if proto == "" {
		proto = "STREAMABLE_HTTP"
	}
	secretName := ms.Name + "-headers"
	usedKeys := map[string]bool{}
	var headersFrom []any
	var secrets []*apiv1.SecretMaterial
	for _, h := range ms.Headers {
		hn := strings.TrimSpace(h.Name)
		if h.Secret {
			base := badSecretKeyRe.ReplaceAllString(strings.ToLower(hn), "-")
			if len(base) > 240 {
				base = base[:240]
			}
			if base == "" {
				base = "header"
			}
			key := base
			for i := 2; usedKeys[key]; i++ {
				key = fmt.Sprintf("%s-%d", base, i)
			}
			usedKeys[key] = true
			headersFrom = append(headersFrom, map[string]any{
				"name":      hn,
				"valueFrom": map[string]any{"type": "Secret", "name": secretName, "key": key},
			})
			secrets = append(secrets, &apiv1.SecretMaterial{Name: secretName, Key: key, Value: h.Value})
		} else {
			headersFrom = append(headersFrom, map[string]any{"name": hn, "value": h.Value})
		}
	}
	spec := map[string]any{
		"description": strings.TrimSpace(ms.Description),
		"url":         strings.TrimSpace(ms.URL),
		"protocol":    proto,
	}
	if len(headersFrom) > 0 {
		spec["headersFrom"] = headersFrom
	}
	return spec, secrets
}

func (s *Server) undoMCPServers(ctx context.Context, c AgentController, servers []controller.Ref, why *apiErr) error {
	if len(servers) == 0 {
		return why
	}
	cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	var left []string
	for i := len(servers) - 1; i >= 0; i-- {
		ref := servers[i]
		err := settled(cctx, func() error { return c.DeleteToolServer(cctx, ref) })
		if err != nil && status.Code(err) != codes.NotFound {
			s.log().Error("MCP server left behind", "server", ref.Tenant(), "err", err)
			left = append(left, ref.Name)
		}
	}
	if len(left) > 0 {
		why.detail += fmt.Sprintf(". Created MCP server(s) could not be removed: %s", strings.Join(left, ", "))
	}
	return why
}

// makePolicy creates the egress policy: under the name given, else under the first free one of <agent>,
// <agent>-1, <agent>-2… Creating is the test of a name, so two requests can never both get it.
func makePolicy(ctx context.Context, c AgentController, agent controller.Ref, p *newEgressPolicy) (controller.Ref, error) {
	typed := typedRefs(p.Destinations) // read before any is named
	try := func(name string) (controller.Ref, error) {
		ref := controller.Ref{Namespace: agent.Namespace, Name: name}
		for _, t := range typed {
			t["name"] = manualsecret.Name(name)
		}
		return ref, c.CreateEgressPolicy(ctx, ref, map[string]any{"destinations": p.Destinations})
	}
	if p.Name != "" {
		ref, err := try(p.Name)
		if status.Code(err) == codes.AlreadyExists {
			return ref, &apiErr{http.StatusConflict, "policy_exists", fmt.Sprintf("an egress policy named %s already exists", p.Name)}
		}
		return ref, policyError(err, p.Name)
	}
	for n := range maxPolicyNames {
		name := policyName(agent.Name, n)
		ref, err := try(name)
		if status.Code(err) == codes.AlreadyExists {
			continue
		}
		return ref, policyError(err, name)
	}
	return controller.Ref{}, &apiErr{http.StatusConflict, "policy_exists", fmt.Sprintf("the egress policy names %s to %s are all taken; give it a name", agent.Name, policyName(agent.Name, maxPolicyNames-1))}
}

// policyName is the nth name to try for an agent's policy, shortened to stay a valid name.
func policyName(agent string, n int) string {
	if n == 0 {
		return agent
	}
	suffix := fmt.Sprintf("-%d", n)
	if len(agent) > maxName-len(suffix) {
		agent = strings.TrimRight(agent[:maxName-len(suffix)], "-")
	}
	return agent + suffix
}

// undoPolicy deletes the policy made for an agent that could not be (its Secret goes with it: the policy owns
// it), and returns why, saying so when the policy is still there.
func (s *Server) undoPolicy(ctx context.Context, c AgentController, policy controller.Ref, why *apiErr) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	err := settled(ctx, func() error { return c.DeleteEgressPolicy(ctx, policy) })
	if err != nil && status.Code(err) != codes.NotFound {
		s.log().Error("egress policy left behind", "policy", policy.Tenant(), "err", err)
		why.detail += fmt.Sprintf(". Its egress policy %s was created and could not be removed", policy.Name)
	}
	return why
}

// typedKeys lists the keys of the rules that read the policy's own Secret (a secretKeyRef with no name), once each.
func typedKeys(destinations []any) []string {
	var keys []string
	for _, ref := range typedRefs(destinations) {
		if k, _ := ref["key"].(string); !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	return keys
}

// typedRefs are the secretKeyRefs without a name, which are the policy's own Secret's.
func typedRefs(destinations []any) []map[string]any {
	var out []map[string]any
	for _, d := range destinations {
		dest, _ := d.(map[string]any)
		rules, _ := dest["rules"].([]any)
		for _, r := range rules {
			rule, _ := r.(map[string]any)
			ref, ok := rule["secretKeyRef"].(map[string]any)
			if !ok {
				continue
			}
			if name, _ := ref["name"].(string); name == "" {
				out = append(out, ref)
			}
		}
	}
	return out
}

// policyRefs is the spec's egressPolicyRefs.
func policyRefs(spec map[string]any) ([]any, error) {
	v, ok := spec["egressPolicyRefs"]
	if !ok || v == nil {
		return nil, nil
	}
	refs, ok := v.([]any)
	if !ok {
		return nil, invalid("spec.egressPolicyRefs must be a list")
	}
	return refs, nil
}

// uses reports whether an agent's spec refers to the policy.
func uses(spec map[string]any, policy string) bool {
	refs, _ := spec["egressPolicyRefs"].([]any)
	return slices.ContainsFunc(refs, func(r any) bool {
		m, _ := r.(map[string]any)
		return m["name"] == policy
	})
}

func (s *Server) authorize(ctx context.Context, u identity.User, resource, verb string) error {
	if s.Authz == nil {
		return nil
	}
	if err := s.Authz.Authorize(ctx, u, "agents", grpcproxy.Method{Verb: verb, Resource: resource}); err != nil {
		return &apiErr{http.StatusForbidden, "forbidden", err.Error()}
	}
	return nil
}

func invalid(detail string) *apiErr { return &apiErr{http.StatusBadRequest, "invalid", detail} }

// refused reports whether a failed call certainly changed nothing: kagent answered, and said no.
func refused(err error) bool {
	switch status.Code(err) {
	case codes.InvalidArgument, codes.AlreadyExists, codes.PermissionDenied, codes.Unauthenticated,
		codes.NotFound, codes.FailedPrecondition, codes.Unimplemented:
		return true
	}
	return false
}

func agentError(err error, name string) *apiErr {
	if status.Code(err) == codes.AlreadyExists {
		return &apiErr{http.StatusConflict, "agent_exists", fmt.Sprintf("an agent named %s already exists", name)}
	}
	return grpcErr(err, "agent")
}

// policyError is a policy that could not be made. Without a clear answer it may be there all the same; it is left
// alone, for nothing tells it from one someone else made at that moment.
func policyError(err error, name string) error {
	if err == nil {
		return nil
	}
	why := grpcErr(err, "egress policy")
	if !refused(err) {
		why.detail += fmt.Sprintf(". The egress policy %s may have been created; check Egress before trying again", name)
	}
	return why
}

// grpcErr is a controller error as an HTTP problem. Never a 401: that would sign the user out of this app.
func grpcErr(err error, what string) *apiErr {
	st := status.Convert(err)
	detail := fmt.Sprintf("kagent did not create the %s: %s", what, st.Message())
	switch st.Code() {
	case codes.InvalidArgument, codes.FailedPrecondition:
		return &apiErr{http.StatusBadRequest, "invalid", detail}
	case codes.PermissionDenied, codes.Unauthenticated:
		return &apiErr{http.StatusForbidden, "forbidden", detail}
	case codes.Unavailable:
		return &apiErr{http.StatusServiceUnavailable, "unavailable", "the kagent controller could not be reached"}
	case codes.DeadlineExceeded:
		return &apiErr{http.StatusGatewayTimeout, "timeout", "the kagent controller took too long to answer"}
	}
	return &apiErr{http.StatusBadGateway, "controller", detail}
}

// secretErr is a failed write of the typed-in values, as it is answered on the egress page.
func secretErr(err error) *apiErr {
	status, code, detail := secretProblemOf(err)
	return &apiErr{status, code, "the typed-in credentials could not be saved: " + detail}
}
