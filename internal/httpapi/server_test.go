package httpapi

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/spirilis/kagent-pwa/internal/authn"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

const pw = "correct horse battery staple"

// fakeController records what the proxy forwards and answers like a gRPC-Web server.
type fakeController struct {
	mu   sync.Mutex
	last *http.Request
	body []byte
}

func (f *fakeController) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.last, f.body = r.Clone(r.Context()), b
	f.mu.Unlock()
	w.Header().Set("Content-Type", "application/grpc-web+proto")
	w.Header().Set("Grpc-Status", "0")
	w.WriteHeader(200)
}

func newServer(t *testing.T, mode string) (http.Handler, *fakeController) {
	t.Helper()
	return newServerWith(t, mode, Server{})
}

// newServerWith is newServer with the settings in base (Version, Auth, Proxy and Asserter are filled in).
func newServerWith(t *testing.T, mode string, base Server) (http.Handler, *fakeController) {
	t.Helper()
	hash, err := authn.HashPassword(pw)
	if err != nil {
		t.Fatal(err)
	}
	auth, err := authn.New(authn.Options{LocalUsers: map[string][]byte{"alice": []byte(hash)}, LocalIssuer: "kagent-pwa-test"})
	if err != nil {
		t.Fatal(err)
	}
	fc := &fakeController{}
	up := httptest.NewServer(fc)
	t.Cleanup(up.Close)
	as, err := upstream.New(mode, "sub")
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := grpcproxy.New(up.URL, as, nil, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	base.Version, base.Auth, base.Proxy, base.Asserter = "test", auth, proxy, as
	return base.Handler(), fc
}

func do(h http.Handler, method, path, token string, hdr map[string]string, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func login(t *testing.T, h http.Handler, user, pass string) (string, int) {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"username": user, "password": pass})
	rec := do(h, "POST", "/api/v1/login", "", map[string]string{"Content-Type": "application/json"}, string(b))
	var out struct {
		AccessToken string `json:"access_token"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return out.AccessToken, rec.Code
}

func TestRoutesAndLogin(t *testing.T) {
	h, _ := newServer(t, upstream.ModeTrustedProxy)
	if _, code := login(t, h, "alice", "wrong password!!"); code != 401 {
		t.Fatalf("bad password: %d", code)
	}
	if _, code := login(t, h, "mallory", pw); code != 401 {
		t.Fatalf("unknown user: %d", code)
	}
	tok, code := login(t, h, "Alice", pw)
	if code != 200 || !strings.HasPrefix(tok, "kpl1.") {
		t.Fatalf("login: %d %q", code, tok)
	}
	cases := []struct {
		method, path, token string
		want                int
	}{
		{"GET", "/healthz", "", 200},
		{"GET", "/api/v1/info", "", 200},
		{"GET", "/api/v1/whoami", "", 401},
		{"GET", "/api/v1/whoami", "kpl1.forged.sig", 401},
		{"GET", "/api/v1/whoami", tok, 200},
		{"GET", "/ui", "", 301},
		{"GET", "/api/v1/nope", tok, 404},
		{"POST", "/api/kagent.api.v1.AgentService/ListAgents", "", 401},
	}
	for _, c := range cases {
		if rec := do(h, c.method, c.path, c.token, nil, ""); rec.Code != c.want {
			t.Errorf("%s %s = %d, want %d (%s)", c.method, c.path, rec.Code, c.want, rec.Body.String())
		}
	}
	rec := do(h, "GET", "/api/v1/whoami", tok, nil, "")
	var who struct {
		User struct{ APIGroup, Kind, Name string }
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &who)
	if who.User.APIGroup != "auth.kagent.dev" || who.User.Kind != "User" || who.User.Name != "local:alice" {
		t.Errorf("whoami = %s", rec.Body.String())
	}
}

func TestProxyScrubsAndAssertsIdentity(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	rec := do(h, "POST", "/api/kagent.api.v1.AgentService/ListAgents", tok, map[string]string{
		"Content-Type": "application/grpc-web+proto", "X-Grpc-Web": "1",
		"X-User-Id": "admin@kagent.dev", "X-Agent-Name": "kagent/evil", "X-Share-Token": "s", "Cookie": "a=b",
	}, "\x00\x00\x00\x00\x00")
	if rec.Code != 200 || rec.Header().Get("Grpc-Status") != "0" {
		t.Fatalf("proxy: %d %v", rec.Code, rec.Header())
	}
	r := fc.last
	if r == nil || r.URL.Path != "/api/kagent.api.v1.AgentService/ListAgents" {
		t.Fatalf("forwarded %v", r)
	}
	for _, k := range []string{"X-User-Id", "X-Agent-Name", "X-Share-Token", "Cookie"} {
		if r.Header.Get(k) != "" {
			t.Errorf("forwarded client header %s", k)
		}
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || got == tok {
		t.Fatalf("the browser's own token reached the controller, or none was asserted: %q", r.Header.Get("Authorization"))
	}
	c, err := upstream.DecodeClaims(got)
	if err != nil || c["iss"] != "kagent-pwa-test" || c["sub"] != "alice" || c["kagent.dev/user"] != "local:alice" {
		t.Fatalf("claims %v %v", c, err)
	}
	if !bytes.Equal(fc.body, []byte("\x00\x00\x00\x00\x00")) || r.Header.Get("X-Grpc-Web") != "1" {
		t.Error("payload or gRPC-Web headers not passed through")
	}
}

func TestProxyInsecureMode(t *testing.T) {
	h, fc := newServer(t, upstream.ModeInsecure)
	tok, _ := login(t, h, "alice", pw)
	do(h, "POST", "/api/kagent.api.v1.SessionService/ListSessions", tok,
		map[string]string{"Content-Type": "application/grpc-web+proto"}, "")
	if fc.last.Header.Get("X-User-Id") != "alice" || fc.last.Header.Get("Authorization") != "" {
		t.Fatalf("headers %v", fc.last.Header)
	}
}

func TestProxyRefusesUnlistedMethods(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	for _, m := range []string{
		"/api/kagent.runtime.v1.TaskStoreService/GetTask",
		"/api/grpc.reflection.v1.ServerReflection/ServerReflectionInfo",
		"/api/kagent.api.v1.AgentService/CreateAgent", // only through POST /api/v1/agents
	} {
		rec := do(h, "POST", m, tok, map[string]string{"Content-Type": "application/grpc-web+proto"}, "")
		if rec.Header().Get("Grpc-Status") != "12" {
			t.Errorf("%s: grpc-status %q", m, rec.Header().Get("Grpc-Status"))
		}
	}
	if fc.last != nil {
		t.Fatalf("an unlisted method reached the controller: %s", fc.last.URL.Path)
	}
	if rec := do(h, "POST", "/api/kagent.api.v1.AgentService/ListAgents", tok,
		map[string]string{"Content-Type": "application/json"}, "{}"); rec.Code != 415 {
		t.Errorf("non gRPC-Web = %d", rec.Code)
	}
}

func TestRouteLabelsAreBounded(t *testing.T) {
	h, _ := newServer(t, upstream.ModeTrustedProxy)
	do(h, "GET", "/ui/chats/some/deep/client/route", "", nil, "")
	do(h, "GET", "/no/such/thing/123", "", nil, "")
	do(h, "BREW", "/healthz", "", nil, "")
	if n := testutil.ToFloat64(metrics.HTTPRequests.WithLabelValues("GET", "/ui/", "200")) +
		testutil.ToFloat64(metrics.HTTPRequests.WithLabelValues("GET", "/ui/", "503")); n < 1 {
		t.Error("a deep /ui/ path is not counted under the /ui/ route")
	}
	if testutil.ToFloat64(metrics.HTTPRequests.WithLabelValues("GET", "unmatched", "404")) < 1 {
		t.Error("an unknown path is not counted as unmatched")
	}
}

func TestCredentialProvidersNeedSignIn(t *testing.T) {
	for want, names := range map[string][]string{`{"names":[]}`: nil, `{"names":["vault.example.com","b"]}`: {"vault.example.com", "b"}} {
		h, _ := newServerWith(t, "trusted-proxy", Server{CredentialProviders: names})
		tok, _ := login(t, h, "alice", pw)
		rec := do(h, "GET", "/api/v1/credential-providers", tok, nil, "")
		if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != want {
			t.Errorf("signed in: %d %s, want %s", rec.Code, rec.Body, want)
		}
		if rec := do(h, "GET", "/api/v1/credential-providers", "", nil, ""); rec.Code != 401 || strings.Contains(rec.Body.String(), "vault") {
			t.Errorf("signed out: %d %s", rec.Code, rec.Body)
		}
		if rec := do(h, "GET", "/api/v1/info", "", nil, ""); strings.Contains(rec.Body.String(), "vault") {
			t.Errorf("the public info names the providers: %s", rec.Body)
		}
	}
}

func TestInfoNamesTheTitlerAgent(t *testing.T) {
	for _, agent := range []string{"", "chat-titler"} {
		h, _ := newServerWith(t, "trusted-proxy", Server{Namespace: "kagent", TitlerAgent: agent})
		rec := do(h, "GET", "/api/v1/info", "", nil, "")
		var got map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got["titlerAgent"] != agent {
			t.Errorf("titlerAgent = %v, want %q", got["titlerAgent"], agent)
		}
	}
}
