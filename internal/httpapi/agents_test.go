package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/spirilis/kagent-pwa/internal/controller"
	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/kube"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// fakeKagent is the controller's agents and egress policies.
type fakeKagent struct {
	mu                       sync.Mutex
	agents, policies, mcpSrv map[string]map[string]any
	mcpSecrets               map[string][]*apiv1.SecretMaterial
	calls                    []string
	// Errors to answer with. lateErr comes after the agent was in fact created.
	getErr, agentErr, lateErr, policyErr, deleteErr, mcpErr error
	onPolicy                                                func(name string)
	unseen                                                  int // deletes to answer NotFound first (a cache behind)
}

func newFakeKagent(policies ...string) *fakeKagent {
	f := &fakeKagent{
		agents:     map[string]map[string]any{},
		policies:   map[string]map[string]any{},
		mcpSrv:     map[string]map[string]any{},
		mcpSecrets: map[string][]*apiv1.SecretMaterial{},
	}
	for _, p := range policies {
		f.policies[p] = map[string]any{"mine": false}
	}
	return f
}

func (f *fakeKagent) call(op, name string) { f.calls = append(f.calls, op+" "+name) }

func (f *fakeKagent) AgentSpec(_ context.Context, ref controller.Ref) (map[string]any, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.getErr != nil && len(f.policies) > 0 { // only once something was made
		return nil, f.getErr
	}
	if a, ok := f.agents[ref.Name]; ok {
		return a, nil
	}
	return nil, status.Error(codes.NotFound, "no agent")
}

func (f *fakeKagent) CreateAgent(_ context.Context, ref controller.Ref, spec map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.call("agent", ref.Tenant())
	if f.agentErr != nil {
		return f.agentErr
	}
	if _, ok := f.agents[ref.Name]; ok {
		return status.Error(codes.AlreadyExists, "Agent already exists")
	}
	f.agents[ref.Name] = clone(spec)
	return f.lateErr
}

func (f *fakeKagent) CreateEgressPolicy(_ context.Context, ref controller.Ref, spec map[string]any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.call("policy", ref.Tenant())
	if f.policyErr != nil {
		return f.policyErr
	}
	if _, ok := f.policies[ref.Name]; ok {
		return status.Error(codes.AlreadyExists, "EgressPolicy already exists")
	}
	f.policies[ref.Name] = clone(spec)
	if f.onPolicy != nil {
		f.onPolicy(ref.Name)
	}
	return nil
}

func (f *fakeKagent) DeleteEgressPolicy(ctx context.Context, ref controller.Ref) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.call("delete-policy", ref.Tenant())
	if err := ctx.Err(); err != nil {
		return err
	}
	if f.unseen > 0 {
		f.unseen--
		return status.Error(codes.NotFound, "not yet")
	}
	if f.deleteErr != nil {
		return f.deleteErr
	}
	delete(f.policies, ref.Name)
	return nil
}

func (f *fakeKagent) ListToolServers(_ context.Context) ([]*apiv1.ToolServer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*apiv1.ToolServer
	for name := range f.mcpSrv {
		out = append(out, &apiv1.ToolServer{Ref: "kagent/" + name, GroupKind: "RemoteMCPServer.api.kagent.dev"})
	}
	return out, nil
}

func (f *fakeKagent) CreateToolServer(_ context.Context, ref controller.Ref, spec map[string]any, secrets []*apiv1.SecretMaterial) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.call("mcp", ref.Tenant())
	if f.mcpErr != nil {
		return f.mcpErr
	}
	if _, ok := f.mcpSrv[ref.Name]; ok {
		return status.Error(codes.AlreadyExists, "RemoteMCPServer already exists")
	}
	f.mcpSrv[ref.Name] = clone(spec)
	f.mcpSecrets[ref.Name] = secrets
	return nil
}

func (f *fakeKagent) DeleteToolServer(_ context.Context, ref controller.Ref) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.call("delete-mcp", ref.Tenant())
	delete(f.mcpSrv, ref.Name)
	delete(f.mcpSecrets, ref.Name)
	return nil
}

func clone(m map[string]any) map[string]any {
	b, _ := json.Marshal(m)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return out
}

func text(v any) string { b, _ := json.Marshal(v); return string(b) }

func agentsServer(t *testing.T, f *fakeKagent, base Server) (post func(body string) *httptest.ResponseRecorder) {
	t.Helper()
	base.Namespace, base.Logger = "kagent", slog.New(slog.DiscardHandler)
	if f != nil {
		base.Agents = func(u identity.User) (AgentController, error) {
			if u.Name != "alice" {
				return nil, fmt.Errorf("user %q", u.Name)
			}
			return f, nil
		}
	}
	// Straight to the handler: signing in for every case is slow. TestCreateAgentRoute covers the way there.
	return func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/v1/agents", strings.NewReader(body))
		rec := httptest.NewRecorder()
		base.createAgent(rec, req.WithContext(identity.WithUser(req.Context(), identity.User{Name: "alice"})))
		return rec
	}
}

func TestCreateAgentRoute(t *testing.T) {
	f := newFakeKagent()
	var user string
	h, _ := newServerWith(t, upstream.ModeTrustedProxy, Server{Namespace: "kagent", Logger: slog.New(slog.DiscardHandler),
		Agents: func(u identity.User) (AgentController, error) { user = u.Name; return f, nil }})
	if rec := do(h, "POST", "/api/v1/agents", "", nil, agentOnly); rec.Code != 401 || len(f.calls) != 0 {
		t.Fatalf("anonymous = %d", rec.Code)
	}
	tok, _ := login(t, h, "alice", pw)
	if rec := do(h, "POST", "/api/v1/agents", tok, nil, agentOnly); rec.Code != 201 || user != "local:alice" {
		t.Errorf("signed in = %d as %q", rec.Code, user)
	}
}

// withSecrets gives a server a Secret store on a fake API server.
func withSecrets(t *testing.T, policy string) (Server, *kubeFake) {
	t.Helper()
	kf := &kubeFake{secrets: map[string]json.RawMessage{}, policy: policy}
	ks := httptest.NewServer(kf)
	t.Cleanup(ks.Close)
	kc, err := kube.New(kube.Options{URL: ks.URL})
	if err != nil {
		t.Fatal(err)
	}
	return Server{Secrets: &manualsecret.Store{API: kc, Namespace: "kagent"}}, kf
}

func code(rec *httptest.ResponseRecorder) string {
	var p struct{ Code string }
	_ = json.Unmarshal(rec.Body.Bytes(), &p)
	return p.Code
}

func policyOf(rec *httptest.ResponseRecorder) string {
	var c createdAgent
	_ = json.Unmarshal(rec.Body.Bytes(), &c)
	return c.EgressPolicy
}

const (
	agentOnly  = `{"name":"bot","spec":{"template":{"ref":{"name":"t"}},"harnessRef":{"name":"claude"}}}`
	withPolicy = `{"name":"bot","spec":{"harnessRef":{"name":"claude"},"egressPolicyRefs":[{"name":"web"}]},"egressPolicy":{"name":"%s","destinations":[{"match":{"host":"example.com"},"rules":[]}]}}`
	withKey    = `{"name":"bot","spec":{"harnessRef":{"name":"claude"}},"egressPolicy":{"destinations":[{"rules":[{"secretKeyRef":{"key":"k1"}},{"secretKeyRef":{"name":"other","key":"k2"}}]}],"values":{"k1":"TOPSECRET"}}}`
)

func TestCreateAgent(t *testing.T) {
	f := newFakeKagent()
	post := agentsServer(t, f, Server{})
	rec := post(agentOnly)
	if rec.Code != 201 || rec.Body.String() != `{"namespace":"kagent","name":"bot"}`+"\n" {
		t.Fatalf("= %d %s", rec.Code, rec.Body)
	}
	if got := text(f.agents["bot"]); got != `{"harnessRef":{"name":"claude"},"template":{"ref":{"name":"t"}}}` {
		t.Errorf("spec %s", got)
	}
	if !slices.Equal(f.calls, []string{"agent kagent/bot"}) {
		t.Errorf("calls %v", f.calls)
	}
	if rec := post(agentOnly); rec.Code != 409 || code(rec) != "agent_exists" {
		t.Errorf("again = %d %s", rec.Code, rec.Body)
	}
}

func TestCreateAgentRefuses(t *testing.T) {
	f := newFakeKagent()
	post := agentsServer(t, f, Server{})
	for _, body := range []string{
		``, `[]`, `{"name":"bot"}`,
		`{"name":"Bot","spec":{}}`, `{"name":"a/b","spec":{}}`, `{"name":"","spec":{}}`,
		`{"name":"` + strings.Repeat("a", 64) + `","spec":{}}`,
		`{"name":"bot","spec":{},"namespace":"other"}`, // the namespace is the app's own
		fmt.Sprintf(withPolicy, "No Good"),
		`{"name":"bot","spec":{},"egressPolicy":{"destinations":[]}}`,
		`{"name":"bot","spec":{"egressPolicyRefs":"x"},"egressPolicy":{"destinations":[{}]}}`,
		`{"name":"bot","spec":{},"egressPolicy":{"destinations":[{}],"values":{"k":"v"}}}`,
	} {
		if rec := post(body); rec.Code != 400 {
			t.Errorf("%s = %d %s", body, rec.Code, rec.Body)
		}
	}
	if rec := post(withKey); rec.Code != 501 { // no Kubernetes API to keep the value in
		t.Errorf("typed-in value = %d", rec.Code)
	}
	if len(f.calls) != 0 {
		t.Errorf("calls %v", f.calls)
	}
	if rec := agentsServer(t, nil, Server{})(agentOnly); rec.Code != 501 {
		t.Errorf("no controller = %d", rec.Code)
	}
}

// The body is decoded into maps, which take many times its size in memory: a spec is small, and the limit is
// too.
func TestCreateAgentBodyLimit(t *testing.T) {
	body := func(n int) string {
		const head, tail = `{"name":"bot","spec":{"harnessRef":{"name":"claude"},"x":"`, `"}}`
		return head + strings.Repeat("a", n-len(head)-len(tail)) + tail
	}
	f := newFakeKagent()
	post := agentsServer(t, f, Server{})
	if rec := post(body(maxJSONBody + 1)); rec.Code != 413 || code(rec) != "too_large" || len(f.calls) != 0 {
		t.Errorf("over the limit = %d %s, calls %v", rec.Code, rec.Body, f.calls)
	}
	if rec := post(body(maxJSONBody)); rec.Code != 201 {
		t.Errorf("at the limit = %d %s", rec.Code, rec.Body)
	}
}

func TestCreateAgentControllerErrors(t *testing.T) {
	for c, want := range map[codes.Code]int{
		codes.InvalidArgument: 400, codes.AlreadyExists: 409, codes.PermissionDenied: 403,
		codes.Unauthenticated: 403, // a 401 would sign the user out
		codes.Unavailable:     503, codes.DeadlineExceeded: 504, codes.Internal: 502,
	} {
		f := newFakeKagent()
		f.agentErr = status.Error(c, "nope")
		if rec := agentsServer(t, f, Server{})(agentOnly); rec.Code != want {
			t.Errorf("%s = %d, want %d", c, rec.Code, want)
		}
	}
}

type denyAuthz struct{ resource string }

func (d denyAuthz) Authorize(_ context.Context, _ identity.User, _ string, m grpcproxy.Method) error {
	if m.Resource == d.resource {
		return errors.New("denied")
	}
	return nil
}

func TestCreateAgentAuthorizes(t *testing.T) {
	for _, res := range []string{"agents", "egresspolicies", "secrets"} {
		f := newFakeKagent()
		s, _ := withSecrets(t, "bot")
		s.Authz = denyAuthz{res}
		if rec := agentsServer(t, f, s)(withKey); rec.Code != 403 || len(f.calls) != 0 {
			t.Errorf("%s: %d, calls %v", res, rec.Code, f.calls)
		}
	}
}

func TestCreateAgentNamesPolicy(t *testing.T) {
	long := strings.Repeat("a", 62) + "b"
	cases := []struct {
		taken []string
		want  string
	}{
		{nil, "bot"},
		{[]string{"bot"}, "bot-1"},
		{[]string{"bot", "bot-1", "bot-2"}, "bot-3"},
		{[]string{"bot-1"}, "bot"},
	}
	for _, c := range cases {
		f := newFakeKagent(c.taken...)
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, " "))
		if rec.Code != 201 || policyOf(rec) != c.want {
			t.Errorf("taken %v: %d %s", c.taken, rec.Code, rec.Body)
		}
		if got := text(f.agents["bot"]["egressPolicyRefs"]); got != `[{"name":"web"},{"name":"`+c.want+`"}]` {
			t.Errorf("refs %s", got)
		}
	}
	f := newFakeKagent(long)
	rec := agentsServer(t, f, Server{})(strings.Replace(fmt.Sprintf(withPolicy, ""), "bot", long, 1))
	if want := strings.Repeat("a", 61) + "-1"; policyOf(rec) != want {
		t.Errorf("long name: %s", rec.Body)
	}

	var all []string
	for n := range maxPolicyNames {
		all = append(all, policyName("bot", n))
	}
	if rec := agentsServer(t, newFakeKagent(all...), Server{})(fmt.Sprintf(withPolicy, "")); rec.Code != 409 || code(rec) != "policy_exists" {
		t.Errorf("all taken = %d %s", rec.Code, rec.Body)
	}

	// A name the user typed is theirs or an error, never another.
	f = newFakeKagent("mine")
	if rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, "mine")); rec.Code != 409 || code(rec) != "policy_exists" {
		t.Errorf("typed and taken = %d %s", rec.Code, rec.Body)
	}
	if got := text(f.policies); got != `{"mine":{"mine":false}}` || len(f.agents) != 0 {
		t.Errorf("left %s %v", got, f.agents)
	}
	if rec := agentsServer(t, newFakeKagent(), Server{})(fmt.Sprintf(withPolicy, "mine")); rec.Code != 201 || policyOf(rec) != "mine" {
		t.Errorf("typed = %d %s", rec.Code, rec.Body)
	}
}

func TestPolicyName(t *testing.T) {
	for _, c := range []struct {
		agent string
		n     int
		want  string
	}{
		{"bot", 0, "bot"}, {"bot", 12, "bot-12"},
		{strings.Repeat("a", 60) + "-bc", 1, strings.Repeat("a", 60) + "-1"}, // no doubled dash
	} {
		if got := policyName(c.agent, c.n); got != c.want || !validName(got) {
			t.Errorf("policyName(%q, %d) = %q", c.agent, c.n, got)
		}
	}
}

// Requests at the same moment, for the same agent name: one agent, and no policy left over from the losers.
func TestCreateAgentConcurrently(t *testing.T) {
	f := newFakeKagent("bot")
	post := agentsServer(t, f, Server{})
	var wg sync.WaitGroup
	got := make([]*httptest.ResponseRecorder, 8)
	for i := range got {
		wg.Add(1)
		go func() { defer wg.Done(); got[i] = post(fmt.Sprintf(withPolicy, "")) }()
	}
	wg.Wait()
	var won []string
	for _, rec := range got {
		if rec.Code == 201 {
			won = append(won, policyOf(rec))
		} else if rec.Code != 409 || code(rec) != "agent_exists" {
			t.Errorf("= %d %s", rec.Code, rec.Body)
		}
	}
	if len(won) != 1 || len(f.policies) != 2 || f.policies[won[0]] == nil {
		t.Errorf("won %v, policies %v", won, f.policies)
	}
}

func TestCreateAgentStoresTypedValues(t *testing.T) {
	f := newFakeKagent("bot")
	s, kf := withSecrets(t, "bot-1")
	rec := agentsServer(t, f, s)(withKey)
	if rec.Code != 201 || policyOf(rec) != "bot-1" || strings.Contains(rec.Body.String(), "TOPSECRET") {
		t.Fatalf("= %d %s", rec.Code, rec.Body)
	}
	// The server names the Secret, after the name the policy got in the end; a named Secret is left as it is.
	if got := text(f.policies["bot-1"]); got != `{"destinations":[{"rules":[{"secretKeyRef":{"key":"k1","name":"bot-1-userui-manual"}},{"secretKeyRef":{"key":"k2","name":"other"}}]}]}` {
		t.Errorf("policy %s", got)
	}
	var sec kube.Secret
	_ = json.Unmarshal(kf.secrets["bot-1-userui-manual"], &sec)
	if len(sec.Data) != 1 || string(sec.Data["k1"]) != "TOPSECRET" {
		t.Errorf("secrets %v", kf.secrets)
	}
}

func TestCreateAgentUndoes(t *testing.T) {
	defer func(d time.Duration) { settle = d }(settle)
	settle = time.Millisecond
	t.Run("agent refused before kagent sees the policy", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr, f.unseen = status.Error(codes.InvalidArgument, "bad"), 3
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 400 || len(f.policies) != 0 || strings.Contains(rec.Body.String(), "could not be removed") {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
	t.Run("policy with no answer", func(t *testing.T) {
		f := newFakeKagent()
		f.policyErr = status.Error(codes.Unavailable, "gone")
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 503 || !strings.Contains(rec.Body.String(), "policy bot may have been created") || len(f.calls) != 1 {
			t.Errorf("= %d %s, calls %v", rec.Code, rec.Body, f.calls)
		}
	})
	t.Run("name taken: nothing is made", func(t *testing.T) {
		f := newFakeKagent()
		f.agents["bot"] = map[string]any{}
		if rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, "")); rec.Code != 409 || len(f.calls) != 0 {
			t.Errorf("= %d, calls %v", rec.Code, f.calls)
		}
	})
	t.Run("policy refused", func(t *testing.T) {
		f := newFakeKagent()
		f.policyErr = status.Error(codes.InvalidArgument, "bad host")
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "bad host") || len(f.calls) != 1 {
			t.Errorf("= %d %s, calls %v", rec.Code, rec.Body, f.calls)
		}
	})
	t.Run("value not saved", func(t *testing.T) {
		f := newFakeKagent()
		s, _ := withSecrets(t, "") // the policy is not to be found
		rec := agentsServer(t, f, s)(withKey)
		if rec.Code != 404 || len(f.policies) != 0 || len(f.agents) != 0 {
			t.Errorf("= %d %s, left %v %v", rec.Code, rec.Body, f.policies, f.agents)
		}
	})
	t.Run("agent refused", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr = status.Error(codes.InvalidArgument, "bad template")
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "bad template") || len(f.policies) != 0 {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
	t.Run("agent refused and the policy stays", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr, f.deleteErr = status.Error(codes.InvalidArgument, "bad"), status.Error(codes.Internal, "x")
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), "egress policy bot was created and could not be removed") {
			t.Errorf("= %d %s", rec.Code, rec.Body)
		}
	})
	gone := status.Error(codes.Unavailable, "gone")
	t.Run("no answer, but it was created", func(t *testing.T) {
		f := newFakeKagent()
		f.lateErr = gone
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 201 || len(f.policies) != 1 || len(f.agents) != 1 {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
	t.Run("no answer, and it was not", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr = gone
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 503 || len(f.policies) != 0 {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
	t.Run("no answer, and someone else's is there", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr = gone
		f.onPolicy = func(string) { f.agents["bot"] = map[string]any{} }
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 503 || len(f.policies) != 0 {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
	t.Run("no answer at all", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr, f.getErr = gone, gone
		rec := agentsServer(t, f, Server{})(fmt.Sprintf(withPolicy, ""))
		if rec.Code != 503 || len(f.policies) != 1 || !strings.Contains(rec.Body.String(), "egress policy bot was kept") {
			t.Errorf("= %d %s, left %v", rec.Code, rec.Body, f.policies)
		}
	})
}

func TestCreateAgentWithMCPServersAndRollback(t *testing.T) {
	body := `{"name":"bot","spec":{"harnessRef":{"name":"claude"},"template":{"inline":{"modelConfig":{"name":"default-model-config"}}}},"mcpServers":[{"name":"docs-mcp","description":"Docs MCP","url":"https://mcp.docs.example.com/mcp","protocol":"STREAMABLE_HTTP","headers":[{"name":"Authorization","value":"Bearer tok","secret":true},{"name":"X-Env","value":"prod"}]}],"egressPolicy":{"name":"","destinations":[{"origin":"https://api.docs.example.com","rules":[]}]}}`

	t.Run("creates MCP server, secret material, policy and agent", func(t *testing.T) {
		f := newFakeKagent()
		rec := agentsServer(t, f, Server{})(body)
		if rec.Code != 201 {
			t.Fatalf("= %d %s", rec.Code, rec.Body)
		}
		var out createdAgent
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if !slices.Equal(out.MCPServers, []string{"docs-mcp"}) || out.EgressPolicy != "bot" {
			t.Fatalf("out = %+v", out)
		}
		if len(f.mcpSecrets["docs-mcp"]) != 1 || f.mcpSecrets["docs-mcp"][0].Name != "docs-mcp-headers" || f.mcpSecrets["docs-mcp"][0].Value != "Bearer tok" {
			t.Errorf("secrets = %+v", f.mcpSecrets["docs-mcp"])
		}
	})

	t.Run("existing MCP server returns 409 before creating anything", func(t *testing.T) {
		f := newFakeKagent()
		f.mcpSrv["docs-mcp"] = map[string]any{}
		rec := agentsServer(t, f, Server{})(body)
		if rec.Code != 409 || code(rec) != "mcp_server_exists" || len(f.policies) != 0 || len(f.agents) != 0 {
			t.Errorf("= %d %s, policies=%v agents=%v", rec.Code, rec.Body, f.policies, f.agents)
		}
	})

	t.Run("policy refusal rolls back created MCP server", func(t *testing.T) {
		f := newFakeKagent()
		f.policyErr = status.Error(codes.InvalidArgument, "bad policy")
		rec := agentsServer(t, f, Server{})(body)
		if rec.Code != 400 || len(f.mcpSrv) != 0 || len(f.policies) != 0 {
			t.Errorf("= %d %s, mcp=%v policies=%v", rec.Code, rec.Body, f.mcpSrv, f.policies)
		}
	})

	t.Run("agent refusal rolls back policy and MCP server", func(t *testing.T) {
		f := newFakeKagent()
		f.agentErr = status.Error(codes.InvalidArgument, "bad agent")
		rec := agentsServer(t, f, Server{})(body)
		if rec.Code != 400 || len(f.mcpSrv) != 0 || len(f.policies) != 0 {
			t.Errorf("= %d %s, mcp=%v policies=%v", rec.Code, rec.Body, f.mcpSrv, f.policies)
		}
	})

	t.Run("authorizes remotemcpservers create", func(t *testing.T) {
		f := newFakeKagent()
		rec := agentsServer(t, f, Server{Authz: denyAuthz{"remotemcpservers"}})(body)
		if rec.Code != 403 || len(f.calls) != 0 {
			t.Errorf("= %d, calls=%v", rec.Code, f.calls)
		}
	})
}
