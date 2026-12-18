package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/metrics"
)

// secretsMethod is how a typed-in credential write is named to the Authorizer (the RBAC hook). FUTURE: a
// SubjectAccessReview for update secrets in the namespace, as the user, before kagent-pwa writes with its own
// ServiceAccount.
var secretsMethod = grpcproxy.Method{Verb: "update", Resource: "secrets"}

// secretsReadMethod names the read (which keys hold a value, never the values) to the same hook.
var secretsReadMethod = grpcproxy.Method{Verb: "get", Resource: "secrets"}

// authorized asks the Authorizer, if there is one, and answers 403 when it refuses.
func (s *Server) authorized(w http.ResponseWriter, r *http.Request, m grpcproxy.Method) bool {
	if s.Authz == nil {
		return true
	}
	u, _ := identity.FromContext(r.Context())
	if err := s.Authz.Authorize(r.Context(), u, "egress-secrets", m); err != nil {
		problem(w, http.StatusForbidden, "forbidden", err.Error())
		return false
	}
	return true
}

// foreignNamespace answers a request about a policy in a namespace other than the one this server keeps
// typed-in values in, and reports whether it did. The path names only the policy, so without this a page
// showing other-ns/foo would read and write the Secret of <app namespace>/foo. An empty namespace is the app's
// (a page cached from before the field existed sends none).
func (s *Server) foreignNamespace(w http.ResponseWriter, namespace string) bool {
	if namespace == "" || namespace == s.Secrets.Namespace {
		return false
	}
	problem(w, http.StatusBadRequest, "invalid", "typed-in values are kept only for policies in "+s.Secrets.Namespace)
	return true
}

// GET /api/v1/egress-secrets/{policy}[?namespace=]: which keys of <policy>-userui-manual hold a value (never
// the values).
func (s *Server) getEgressSecret(w http.ResponseWriter, r *http.Request) {
	if s.Secrets == nil {
		problem(w, http.StatusNotImplemented, "not_configured", "typed-in secrets need the Kubernetes API, which this server has no access to")
		return
	}
	if !s.authorized(w, r, secretsReadMethod) {
		return
	}
	if s.foreignNamespace(w, r.URL.Query().Get("namespace")) {
		return
	}
	st, err := s.Secrets.Get(r.Context(), r.PathValue("policy"))
	if err != nil {
		secretProblem(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

type putEgressSecret struct {
	Namespace string            `json:"namespace"` // the policy's; empty or the app's, else refused
	Keys      []string          `json:"keys"`      // every key the policy's rules reference; others are removed
	Values    map[string]string `json:"values"`    // new or replaced values only
}

// PUT /api/v1/egress-secrets/{policy}: write the values typed into the policy's "Enter value" rules.
func (s *Server) putEgressSecret(w http.ResponseWriter, r *http.Request) {
	if s.Secrets == nil {
		problem(w, http.StatusNotImplemented, "not_configured", "typed-in secrets need the Kubernetes API, which this server has no access to")
		return
	}
	if !s.authorized(w, r, secretsMethod) {
		return
	}
	u, _ := identity.FromContext(r.Context())
	var in putEgressSecret
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxJSONBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		problem(w, http.StatusBadRequest, "bad_request", "body must be {namespace, keys, values}")
		return
	}
	if s.foreignNamespace(w, in.Namespace) {
		return
	}
	policy := r.PathValue("policy")
	st, err := s.Secrets.Put(r.Context(), policy, in.Keys, in.Values, u)
	if err != nil {
		metrics.EgressSecretWrites.WithLabelValues("error").Inc()
		s.log().Warn("egress secret write refused", "user", u.Name, "policy", policy, "err", err)
		secretProblem(w, err)
		return
	}
	metrics.EgressSecretWrites.WithLabelValues("ok").Inc()
	// The keys only: values are never logged.
	s.log().Info("egress secret written", "user", u.Name, "secret", st.Namespace+"/"+st.Name, "keys", st.Keys, "changed", len(in.Values))
	writeJSON(w, http.StatusOK, st)
}

func secretProblem(w http.ResponseWriter, err error) {
	status, code, detail := secretProblemOf(err)
	problem(w, status, code, detail)
}

func secretProblemOf(err error) (status int, code, detail string) {
	switch {
	case errors.Is(err, manualsecret.ErrInvalid):
		return http.StatusBadRequest, "invalid", err.Error()
	case errors.Is(err, manualsecret.ErrPolicyNotFound):
		return http.StatusNotFound, "policy_not_found", err.Error()
	case errors.Is(err, manualsecret.ErrNotOurs):
		return http.StatusConflict, "not_managed", "a Secret of that name exists and was not created by kagent-pwa; it is left alone"
	case errors.Is(err, manualsecret.ErrConflict):
		return http.StatusConflict, "conflict", "the Secret changed while saving; try again"
	default:
		return http.StatusBadGateway, "kubernetes", "the Kubernetes API refused or failed: " + err.Error()
	}
}
