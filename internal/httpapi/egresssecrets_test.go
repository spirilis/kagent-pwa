package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/spirilis/kagent-pwa/internal/authn"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/kube"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// kubeFake is just enough of the API server: one EgressPolicy and a Secret store.
type kubeFake struct {
	mu      sync.Mutex
	secrets map[string]json.RawMessage
	policy  string // one more EgressPolicy that exists
}

func (k *kubeFake) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	k.mu.Lock()
	defer k.mu.Unlock()
	const secrets = "/api/v1/namespaces/kagent/secrets"
	switch {
	case r.URL.Path == "/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/github-api",
		k.policy != "" && r.URL.Path == "/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/"+k.policy:
		_, _ = io.WriteString(w, `{"metadata":{"name":"github-api","uid":"uid-9"}}`)
	case r.Method == http.MethodPost && r.URL.Path == secrets:
		b, _ := io.ReadAll(r.Body)
		var s kube.Secret
		_ = json.Unmarshal(b, &s)
		s.Metadata.ResourceVersion = "1"
		k.secrets[s.Metadata.Name], _ = json.Marshal(s)
		w.WriteHeader(201)
		_, _ = io.WriteString(w, "{}")
	case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, secrets+"/"):
		if b, ok := k.secrets[strings.TrimPrefix(r.URL.Path, secrets+"/")]; ok {
			_, _ = w.Write(b)
			return
		}
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"code":404,"reason":"NotFound"}`)
	default:
		w.WriteHeader(404)
	}
}

func secretsServer(t *testing.T, withKube bool) (http.Handler, *kubeFake, string) {
	t.Helper()
	return secretsServerWith(t, withKube, nil)
}

// secretsServerWith is secretsServer with an Authorizer (the RBAC hook).
func secretsServerWith(t *testing.T, withKube bool, authz grpcproxy.Authorizer) (http.Handler, *kubeFake, string) {
	t.Helper()
	hash, _ := authn.HashPassword(pw)
	auth, err := authn.New(authn.Options{LocalUsers: map[string][]byte{"alice": []byte(hash)}})
	if err != nil {
		t.Fatal(err)
	}
	as, _ := upstream.New("trusted-proxy", "sub")
	kf := &kubeFake{secrets: map[string]json.RawMessage{}}
	s := &Server{Version: "test", Auth: auth, Proxy: http.NotFoundHandler(), Asserter: as, Namespace: "kagent", Authz: authz, Logger: slog.New(slog.DiscardHandler)}
	if withKube {
		ks := httptest.NewServer(kf)
		t.Cleanup(ks.Close)
		kc, err := kube.New(kube.Options{URL: ks.URL})
		if err != nil {
			t.Fatal(err)
		}
		s.Secrets = &manualsecret.Store{API: kc, Namespace: "kagent"}
	}
	h := s.Handler()
	tok, _ := login(t, h, "alice", pw)
	return h, kf, tok
}

// refuse is an Authorizer that refuses the verbs it lists.
type refuse []string

func (v refuse) Authorize(_ context.Context, _ identity.User, _ string, m grpcproxy.Method) error {
	for _, verb := range v {
		if m.Verb == verb {
			return errors.New("not allowed to " + verb + " " + m.Resource)
		}
	}
	return nil
}

// The read asks the Authorizer as the write does: which keys a policy's Secret holds is not for everyone
// once there are rules.
func TestEgressSecretReadAndWriteAskTheAuthorizer(t *testing.T) {
	h, kf, tok := secretsServerWith(t, true, refuse{"get"})
	if rec := do(h, "GET", "/api/v1/egress-secrets/github-api", tok, nil, ""); rec.Code != 403 {
		t.Errorf("a refused read: %d %s", rec.Code, rec.Body.String())
	}
	if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, `{"keys":["token"],"values":{"token":"v"}}`); rec.Code != 200 {
		t.Errorf("the write, which is allowed: %d %s", rec.Code, rec.Body.String())
	}
	h, kf, tok = secretsServerWith(t, true, refuse{"update"})
	if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, `{"keys":["token"],"values":{"token":"v"}}`); rec.Code != 403 || len(kf.secrets) != 0 {
		t.Errorf("a refused write: %d, secrets written %d", rec.Code, len(kf.secrets))
	}
	if rec := do(h, "GET", "/api/v1/egress-secrets/github-api", tok, nil, ""); rec.Code != 200 {
		t.Errorf("the read, which is allowed: %d %s", rec.Code, rec.Body.String())
	}
}

func TestEgressSecretWriteAndRead(t *testing.T) {
	h, kf, tok := secretsServer(t, true)
	if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", "", nil, `{}`); rec.Code != 401 {
		t.Fatalf("anonymous PUT = %d", rec.Code)
	}
	body := `{"keys":["api.github.com.authorization"],"values":{"api.github.com.authorization":"ghp_TOPSECRET"}}`
	rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, body)
	if rec.Code != 200 || strings.Contains(rec.Body.String(), "TOPSECRET") {
		t.Fatalf("PUT = %d %s", rec.Code, rec.Body)
	}
	stored := string(kf.secrets["github-api-userui-manual"])
	if !strings.Contains(stored, `"uid":"uid-9"`) || !strings.Contains(stored, "kagent-pwa") {
		t.Errorf("stored secret %s", stored)
	}
	rec = do(h, "GET", "/api/v1/egress-secrets/github-api", tok, nil, "")
	var st manualsecret.State
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if rec.Code != 200 || !st.Exists || len(st.Keys) != 1 || strings.Contains(rec.Body.String(), "TOPSECRET") || strings.Contains(rec.Body.String(), "Z2hw") {
		t.Errorf("GET = %d %s", rec.Code, rec.Body)
	}
	for body, want := range map[string]int{
		`{"keys":["a"],"values":{"a":"x\r\nInjected: 1"}}`: 400,
		`{"keys":["a"],"extra":1}`:                         400,
	} {
		if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, body); rec.Code != want {
			t.Errorf("PUT %s = %d, want %d", body, rec.Code, want)
		}
	}
	if rec := do(h, "PUT", "/api/v1/egress-secrets/no-such-policy", tok, nil, `{"keys":["a"],"values":{"a":"1"}}`); rec.Code != 404 {
		t.Errorf("unknown policy = %d", rec.Code)
	}
}

// The path names only the policy: a request about another namespace's policy of the same name must not reach
// this namespace's Secret.
func TestEgressSecretOtherNamespace(t *testing.T) {
	h, kf, tok := secretsServer(t, true)
	const key = "api.github.com.authorization"
	put := func(ns, value string) int {
		body := `{"namespace":"` + ns + `","keys":["` + key + `"],"values":{"` + key + `":"` + value + `"}}`
		return do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, body).Code
	}
	if c := put("kagent", "first"); c != 200 {
		t.Fatalf("PUT in the app namespace = %d", c)
	}
	before := string(kf.secrets["github-api-userui-manual"])
	if c := put("team-b", "theirs"); c != 400 {
		t.Errorf("PUT for team-b = %d, want 400", c)
	}
	if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, `{"namespace":"team-b","keys":[]}`); rec.Code != 400 {
		t.Errorf("emptying PUT for team-b = %d, want 400", rec.Code)
	}
	if after := string(kf.secrets["github-api-userui-manual"]); after != before {
		t.Errorf("the app namespace's Secret changed:\n%s\n%s", before, after)
	}
	if rec := do(h, "GET", "/api/v1/egress-secrets/github-api?namespace=team-b", tok, nil, ""); rec.Code != 400 || strings.Contains(rec.Body.String(), key) {
		t.Errorf("GET for team-b = %d %s", rec.Code, rec.Body)
	}
	for _, q := range []string{"", "?namespace=", "?namespace=kagent"} {
		if rec := do(h, "GET", "/api/v1/egress-secrets/github-api"+q, tok, nil, ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), key) {
			t.Errorf("GET %q = %d %s", q, rec.Code, rec.Body)
		}
	}
}

func TestEgressSecretsOffWithoutKube(t *testing.T) {
	h, _, tok := secretsServer(t, false)
	if rec := do(h, "PUT", "/api/v1/egress-secrets/github-api", tok, nil, `{"keys":[]}`); rec.Code != 501 {
		t.Errorf("PUT without kube = %d", rec.Code)
	}
	rec := do(h, "GET", "/api/v1/info", "", nil, "")
	if !strings.Contains(rec.Body.String(), `"manualSecrets":false`) || !strings.Contains(rec.Body.String(), `"namespace":"kagent"`) {
		t.Errorf("info = %s", rec.Body)
	}
}
