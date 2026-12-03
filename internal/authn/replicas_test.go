package authn

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/spirilis/generic-go-mcp/auth"
	mcpconfig "github.com/spirilis/generic-go-mcp/config"

	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/oauthstore"
)

// Two replicas behind one address, every request going to the other replica than the one before: the whole
// OAuth code flow (dynamic client, provider sign-in, consent, code, token, refresh) crosses replicas at every
// hop, and works only because they share the PostgreSQL store. The same flow on two BoltDB files fails.
// Needs `make test-postgres`.
func TestTwoReplicasShareOAuth(t *testing.T) {
	pg := pgConfig(t)
	clearStore(t, pg)
	idp := newIdP(t)
	stores := [2]*flaky{}
	front := newFront(t, func(issuer string, i int) http.Handler {
		s, err := oauthstore.Open(context.Background(), pg)
		if err != nil {
			t.Fatal(err)
		}
		stores[i] = &flaky{Storage: s}
		return newReplica(t, issuer, idp, stores[i], "")
	})

	tok, err := codeFlow(front)
	if err != nil {
		t.Fatalf("code flow across replicas: %v\nhops: %s", err, front.hops())
	}
	t.Logf("hops: %s", front.hops())
	for range 2 { // one request per replica
		if code, body := whoami(front, tok.Access); code != http.StatusOK || !strings.Contains(body, "alice") {
			t.Fatalf("whoami with the OAuth token = %d %s", code, body)
		}
	}

	next, code, body := refreshGrant(front, tok)
	if code != http.StatusOK {
		t.Fatalf("refresh = %d %s", code, body)
	}
	for range 2 {
		if code, body := whoami(front, next.Access); code != http.StatusOK {
			t.Fatalf("whoami with the refreshed token = %d %s", code, body)
		}
	}
	if _, code, body := refreshGrant(front, tok); code != http.StatusBadRequest || !strings.Contains(body, "invalid_grant") {
		t.Errorf("spending the old refresh token again = %d %s, want 400 invalid_grant", code, body)
	}

	// The store goes down: no "signed out" (401 / invalid_grant), only "try again" (503), and the refresh
	// token survives to work once the store is back.
	for _, s := range stores {
		s.down.Store(true)
	}
	for range 2 {
		if code, body := whoami(front, next.Access); code != http.StatusServiceUnavailable {
			t.Errorf("whoami during the outage = %d %s, want 503", code, body)
		}
	}
	for range 2 {
		if _, code, body := refreshGrant(front, next); code != http.StatusServiceUnavailable || !strings.Contains(body, "temporarily_unavailable") {
			t.Errorf("refresh during the outage = %d %s, want 503 temporarily_unavailable", code, body)
		}
	}
	for _, s := range stores {
		s.down.Store(false)
	}
	if _, code, body := refreshGrant(front, next); code != http.StatusOK {
		t.Errorf("refresh after the outage = %d %s, want 200", code, body)
	}

	// Local sign-in: the token from one replica works on the other (shared session key).
	for range 2 {
		lt, code, body := localLogin(front)
		if code != http.StatusOK {
			t.Fatalf("local login = %d %s", code, body)
		}
		if code, body := whoami(front, lt); code != http.StatusOK || !strings.Contains(body, "smoke") {
			t.Errorf("whoami with the local token on the other replica = %d %s", code, body)
		}
	}
}

// The negative control: each replica on its own BoltDB file cannot complete a sign-in that crosses them.
func TestTwoReplicasOnBoltCannotShareOAuth(t *testing.T) {
	idp := newIdP(t)
	front := newFront(t, func(issuer string, i int) http.Handler {
		return newReplica(t, issuer, idp, nil, fmt.Sprintf("%s/oauth-%d.db", t.TempDir(), i))
	})
	if _, err := codeFlow(front); err == nil {
		t.Fatalf("the code flow worked across two BoltDB replicas; the two-replica test proves nothing\nhops: %s", front.hops())
	} else {
		t.Logf("fails as expected: %v", err)
	}
}

// --- The deployment under test ---

func pgConfig(t *testing.T) oauthstore.Config {
	t.Helper()
	dsn := os.Getenv("KAGENT_PWA_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("KAGENT_PWA_TEST_POSTGRES is not set (make test-postgres)")
	}
	return oauthstore.Config{DSN: dsn, Role: "kagent_pwa_readwrite", OwnerDSN: os.Getenv("KAGENT_PWA_TEST_POSTGRES_OWNER"),
		OwnerRole: "kagent_pwa_owner", Schema: "kagent_pwa"}
}

// clearStore empties the store's tables (other packages' tests leave users whose issuers would stop the start).
func clearStore(t *testing.T, cfg oauthstore.Config) {
	t.Helper()
	s, err := oauthstore.Open(context.Background(), cfg) // migrates
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, cfg.DSN)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "SELECT set_config('role', $1, false), set_config('search_path', $2, false)", cfg.Role, cfg.Schema); err != nil {
		t.Fatal(err)
	}
	rows, err := conn.Query(ctx, "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_migrations'", cfg.Schema)
	if err != nil {
		t.Fatal(err)
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	for _, tb := range tables {
		if _, err := conn.Exec(ctx, "DELETE FROM "+pgx.Identifier{tb}.Sanitize()); err != nil {
			t.Fatal(err)
		}
	}
}

// flaky is the store with an outage switch: while down, the reads a signed-in client depends on fail like a
// database that went away.
type flaky struct {
	auth.Storage
	down atomic.Bool
}

var errDown = errors.New("dial tcp 10.0.0.1:5432: connect: connection refused")

func (f *flaky) GetAccessToken(ctx context.Context, tok string) (*auth.AccessToken, error) {
	if f.down.Load() {
		return nil, errDown
	}
	return f.Storage.GetAccessToken(ctx, tok)
}

func (f *flaky) GetRefreshToken(ctx context.Context, tok string) (*auth.RefreshToken, error) {
	if f.down.Load() {
		return nil, errDown
	}
	return f.Storage.GetRefreshToken(ctx, tok)
}

func (f *flaky) GetClient(ctx context.Context, id string) (*auth.RegisteredClient, error) {
	if f.down.Load() {
		return nil, errDown
	}
	return f.Storage.GetClient(ctx, id)
}

func (f *flaky) GetUser(ctx context.Context, id string) (*auth.User, error) {
	if f.down.Load() {
		return nil, errDown
	}
	return f.Storage.GetUser(ctx, id)
}

// The optional contracts pass through, as for the bare store.
func (f *flaky) ForEachUser(ctx context.Context, fn func(*auth.User) error) error {
	return f.Storage.(auth.UserIterator).ForEachUser(ctx, fn)
}

func (f *flaky) Sweep(ctx context.Context, now time.Time, age time.Duration) (int, error) {
	return f.Storage.(auth.Sweeper).Sweep(ctx, now, age)
}

// Replicas share the users file and the session key. One hash, not one per replica: a local token carries a
// fingerprint of its user's hash, so a different hash (a changed password) ends the session.
var (
	sessionKey = []byte("replicas-share-this-session-key-0123456789")
	smokeHash  = sync.OnceValues(func() (string, error) { return HashPassword("smoke-password-0123") })
)

// newReplica is one kagent-pwa's sign-in routes plus a whoami, on store (nil: BoltDB at dbPath).
func newReplica(t *testing.T, issuer string, idp *idp, store auth.Storage, dbPath string) http.Handler {
	t.Helper()
	hash, err := smokeHash()
	if err != nil {
		t.Fatal(err)
	}
	cfg := mcpconfig.AuthConfig{
		Enabled: true,
		Issuer:  issuer,
		Storage: mcpconfig.StorageConfig{DBPath: dbPath},
		Providers: []mcpconfig.ProviderConfig{{Name: "corp", Type: mcpconfig.ProviderTypeOIDC, DisplayName: "Corp",
			IssuerURL: idp.srv.URL, ClientID: idp.clientID, ClientSecret: "idp-secret"}},
		Access: &mcpconfig.AccessConfig{Rules: []mcpconfig.AccessRule{{Provider: "corp", Groups: []string{"staff"}}}},
	}
	o := Options{OAuth: &cfg, LocalUsers: map[string][]byte{"smoke": []byte(hash)}, SessionKey: sessionKey,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if store != nil {
		o.OAuthStore = store
	}
	a, err := New(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	mux := http.NewServeMux()
	a.RegisterRoutes(mux)
	mux.HandleFunc("POST /api/v1/login", a.Login)
	mux.Handle("GET /api/v1/whoami", a.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _ := identity.FromContext(r.Context())
		json.NewEncoder(w).Encode(u)
	})))
	return mux
}

// front is the one address of two replicas; request n goes to replica n%2.
type front struct {
	srv  *httptest.Server
	mu   sync.Mutex
	path []string
}

func newFront(t *testing.T, replica func(issuer string, i int) http.Handler) *front {
	f := &front{}
	var reps [2]http.Handler
	var n atomic.Int64
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		i := int(n.Add(1)-1) % 2
		f.mu.Lock()
		f.path = append(f.path, fmt.Sprintf("%s→%c", r.URL.Path, 'A'+i))
		f.mu.Unlock()
		reps[i].ServeHTTP(w, r)
	}))
	t.Cleanup(f.srv.Close)
	for i := range reps {
		reps[i] = replica(f.srv.URL, i)
	}
	return f
}

func (f *front) hops() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.path, " ")
}

// --- The client side ---

type tokens struct{ Access, Refresh, ClientID string }

var noRedirects = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// codeFlow is an MCP-style client: it registers itself, sends the browser through sign-in and consent, and
// redeems the code. It returns the first hop that went wrong.
func codeFlow(f *front) (tokens, error) {
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar, CheckRedirect: noRedirects, Timeout: 10 * time.Second}
	const redirect = "http://127.0.0.1:1/cb"

	reg, _ := json.Marshal(map[string]any{"client_name": "probe", "redirect_uris": []string{redirect},
		"token_endpoint_auth_method": "none", "grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"}})
	res, body, err := do(browser, http.MethodPost, f.srv.URL+"/register", "application/json", string(reg))
	if err != nil || res.StatusCode != http.StatusCreated {
		return tokens{}, hop("register", res, body, err)
	}
	var client struct {
		ClientID string `json:"client_id"`
	}
	json.Unmarshal([]byte(body), &client)

	verifier := base64.RawURLEncoding.EncodeToString([]byte("a-verifier-of-enough-length-0123456789-abcdef"))
	sum := sha256.Sum256([]byte(verifier))
	q := url.Values{"response_type": {"code"}, "client_id": {client.ClientID}, "redirect_uri": {redirect},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "code_challenge_method": {"S256"}, "state": {"st-1"}}
	res, body, err = do(browser, http.MethodGet, f.srv.URL+"/authorize?"+q.Encode(), "", "")
	if err != nil || res.StatusCode/100 != 3 {
		return tokens{}, hop("authorize", res, body, err)
	}
	res, body, err = do(browser, http.MethodGet, res.Header.Get("Location"), "", "") // the IdP signs alice in
	if err != nil || res.StatusCode/100 != 3 {
		return tokens{}, hop("IdP authorize", res, body, err)
	}
	res, body, err = do(browser, http.MethodGet, res.Header.Get("Location"), "", "") // back to /callback
	if err != nil || res.StatusCode != http.StatusOK {
		return tokens{}, hop("callback", res, body, err)
	}
	m := regexp.MustCompile(`name="consent_id" value="([^"]+)"`).FindStringSubmatch(body)
	if m == nil {
		return tokens{}, fmt.Errorf("callback: no consent form in %q", body)
	}
	res, body, err = do(browser, http.MethodPost, f.srv.URL+"/consent", "application/x-www-form-urlencoded",
		url.Values{"consent_id": {m[1]}, "decision": {"approve"}}.Encode())
	if err != nil || res.StatusCode/100 != 3 {
		return tokens{}, hop("consent", res, body, err)
	}
	back, err := url.Parse(res.Header.Get("Location"))
	if err != nil || back.Query().Get("state") != "st-1" || back.Query().Get("code") == "" {
		return tokens{}, fmt.Errorf("consent redirected to %q", res.Header.Get("Location"))
	}

	res, body, err = do(browser, http.MethodPost, f.srv.URL+"/token", "application/x-www-form-urlencoded", url.Values{
		"grant_type": {"authorization_code"}, "code": {back.Query().Get("code")}, "redirect_uri": {redirect},
		"client_id": {client.ClientID}, "code_verifier": {verifier}}.Encode())
	if err != nil || res.StatusCode != http.StatusOK {
		return tokens{}, hop("token", res, body, err)
	}
	var tr struct {
		Access  string `json:"access_token"`
		Refresh string `json:"refresh_token"`
	}
	if err := json.Unmarshal([]byte(body), &tr); err != nil || tr.Access == "" || tr.Refresh == "" {
		return tokens{}, fmt.Errorf("token: %q", body)
	}
	return tokens{tr.Access, tr.Refresh, client.ClientID}, nil
}

func refreshGrant(f *front, t tokens) (tokens, int, string) {
	res, body, err := do(http.DefaultClient, http.MethodPost, f.srv.URL+"/token", "application/x-www-form-urlencoded",
		url.Values{"grant_type": {"refresh_token"}, "refresh_token": {t.Refresh}, "client_id": {t.ClientID}}.Encode())
	if err != nil {
		return tokens{}, 0, err.Error()
	}
	var tr struct {
		A string `json:"access_token"`
		R string `json:"refresh_token"`
	}
	json.Unmarshal([]byte(body), &tr)
	return tokens{tr.A, tr.R, t.ClientID}, res.StatusCode, body
}

func whoami(f *front, token string) (int, string) {
	req, _ := http.NewRequest(http.MethodGet, f.srv.URL+"/api/v1/whoami", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func localLogin(f *front) (string, int, string) {
	res, body, err := do(http.DefaultClient, http.MethodPost, f.srv.URL+"/api/v1/login", "application/json",
		`{"username":"smoke","password":"smoke-password-0123"}`)
	if err != nil {
		return "", 0, err.Error()
	}
	var out struct {
		AccessToken string `json:"access_token"`
	}
	json.Unmarshal([]byte(body), &out)
	return out.AccessToken, res.StatusCode, body
}

func do(c *http.Client, method, u, ctype, body string) (*http.Response, string, error) {
	req, err := http.NewRequest(method, u, strings.NewReader(body))
	if err != nil {
		return nil, "", err
	}
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	res, err := c.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	return res, string(b), nil
}

func hop(name string, res *http.Response, body string, err error) error {
	if err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	if len(body) > 300 {
		body = body[:300] + "…"
	}
	return fmt.Errorf("%s answered %d: %s", name, res.StatusCode, strings.TrimSpace(body))
}

// --- A minimal OpenID provider: it signs alice in at once ---

type idp struct {
	srv      *httptest.Server
	key      *rsa.PrivateKey
	clientID string
	mu       sync.Mutex
	nonces   map[string]string // code -> nonce
}

func newIdP(t *testing.T) *idp {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	p := &idp{key: key, clientID: "kagent-pwa", nonces: map[string]string{}}
	mux := http.NewServeMux()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"issuer": p.srv.URL, "authorization_endpoint": p.srv.URL + "/authorize",
			"token_endpoint": p.srv.URL + "/token", "userinfo_endpoint": p.srv.URL + "/userinfo", "jwks_uri": p.srv.URL + "/jwks"})
	})
	mux.HandleFunc("/jwks", func(w http.ResponseWriter, r *http.Request) {
		b64 := base64.RawURLEncoding.EncodeToString
		writeJSON(w, map[string]any{"keys": []any{map[string]any{"kty": "RSA", "kid": "k1", "use": "sig", "alg": "RS256",
			"n": b64(key.N.Bytes()), "e": b64(big.NewInt(int64(key.E)).Bytes())}}})
	})
	mux.HandleFunc("/authorize", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		code := rand.Text()
		p.mu.Lock()
		p.nonces[code] = q.Get("nonce")
		p.mu.Unlock()
		http.Redirect(w, r, q.Get("redirect_uri")+"?"+url.Values{"code": {code}, "state": {q.Get("state")}}.Encode(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		p.mu.Lock()
		nonce, ok := p.nonces[r.PostForm.Get("code")]
		delete(p.nonces, r.PostForm.Get("code"))
		p.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusBadRequest)
			writeJSON(w, map[string]string{"error": "invalid_grant"})
			return
		}
		now := time.Now().Unix()
		claims := map[string]any{"iss": p.srv.URL, "sub": "alice-sub", "aud": p.clientID, "exp": now + 300, "iat": now,
			"nonce": nonce, "preferred_username": "alice", "email": "alice@example.com", "email_verified": true,
			"name": "Alice", "groups": []string{"staff"}}
		writeJSON(w, map[string]any{"access_token": "idp-at", "token_type": "Bearer", "id_token": p.sign(claims)})
	})
	mux.HandleFunc("/userinfo", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"sub": "alice-sub"})
	})
	p.srv = httptest.NewServer(mux)
	t.Cleanup(p.srv.Close)
	return p
}

func (p *idp) sign(claims map[string]any) string {
	h, _ := json.Marshal(map[string]any{"alg": "RS256", "kid": "k1", "typ": "JWT"})
	c, _ := json.Marshal(claims)
	in := base64.RawURLEncoding.EncodeToString(h) + "." + base64.RawURLEncoding.EncodeToString(c)
	d := sha256.Sum256([]byte(in))
	sig, _ := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, d[:])
	return in + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}
