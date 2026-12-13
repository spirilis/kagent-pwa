// Package authn signs people in and turns every caller into an identity.User (auth.kagent.dev/User).
//
// Three ways in, all ending in a bearer token the browser keeps:
//   - GitHub or any OIDC provider, through github.com/spirilis/generic-go-mcp: this server is the OAuth
//     authorization server (/authorize, /token, ...), the PWA is its public PKCE client, and the provider
//     only proves who the user is. Its access rules decide who is admitted (a GitHub provider must have a
//     real allowlist: "anyone" there means every GitHub account on earth).
//   - Local users (optional): username and password from a Secret, POST /api/v1/login, a signed session.
//   - Dev mode (local development only): everyone is dev:anonymous. Refused together with OAuth.
//
// For now every signed-in user may do everything (see grpcproxy.AllowAll).
package authn

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/spirilis/generic-go-mcp/auth"
	mcpconfig "github.com/spirilis/generic-go-mcp/config"

	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/metrics"
)

// Options configures New.
type Options struct {
	// OAuth, when Enabled, starts generic-go-mcp's authorization server with its providers and rules.
	OAuth *mcpconfig.AuthConfig
	// UIClientID is the PWA's public OAuth client; it is registered with redirect <issuer>/ui/callback.
	UIClientID string
	// OAuthStore replaces the store oauth.storage configures (tests use it to inject faults).
	// New takes it over: the OAuth service closes it, and New closes it when OAuth is off or New fails first.
	OAuthStore auth.Storage

	// LocalUsers maps usernames to bcrypt hashes; empty disables password sign-in.
	LocalUsers map[string][]byte
	// SessionKey signs local sessions (32+ bytes). Empty: a random key, so a restart signs everyone out.
	SessionKey []byte
	// SessionTTL is how long a local session lasts (default 7 days).
	SessionTTL time.Duration
	// LocalIssuer is the "iss" asserted to the controller for local users.
	LocalIssuer string

	DevNoAuth bool
	Logger    *slog.Logger
}

// Authenticator admits requests and puts their identity.User in the context.
type Authenticator struct {
	oauth       *auth.AuthService
	issuers     map[string]string // OAuth provider name -> issuer asserted upstream
	providers   []ProviderInfo
	issuer      string
	uiClientID  string
	local       *localUsers
	localIssuer string
	dev         bool
	log         *slog.Logger
}

// ProviderInfo is a sign-in button.
type ProviderInfo struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	Type        string `json:"type"` // github, oidc
}

// Info is what /api/v1/info tells the UI before sign-in.
type Info struct {
	OAuth      bool           `json:"oauth"`
	Local      bool           `json:"local"`
	Disabled   bool           `json:"disabled"`
	Issuer     string         `json:"issuer,omitempty"`
	UIClientID string         `json:"uiClientId,omitempty"`
	Providers  []ProviderInfo `json:"providers,omitempty"`
}

// New builds the Authenticator. Call Close to release the OAuth store.
func New(o Options) (*Authenticator, error) {
	a := &Authenticator{dev: o.DevNoAuth, log: o.Logger, issuers: map[string]string{}, localIssuer: o.LocalIssuer}
	store := o.OAuthStore // closed here unless the OAuth service takes it
	defer func() {
		if store != nil {
			store.Close()
		}
	}()
	if a.log == nil {
		a.log = slog.Default()
	}
	if a.localIssuer == "" {
		a.localIssuer = "kagent-pwa"
	}
	if len(o.LocalUsers) > 0 {
		l, err := newLocalUsers(o.LocalUsers, o.SessionKey, o.SessionTTL)
		if err != nil {
			return nil, err
		}
		if len(o.SessionKey) == 0 {
			a.log.Warn("no session key configured: local sessions end when the server restarts")
		}
		a.local = l
	}
	if o.OAuth != nil && o.OAuth.Enabled {
		if o.DevNoAuth {
			return nil, errors.New("dev mode cannot be combined with OAuth")
		}
		if err := requireGitHubGate(o.OAuth); err != nil {
			return nil, err
		}
		cfg := *o.OAuth
		a.issuer = strings.TrimRight(cfg.Issuer, "/")
		a.uiClientID = o.UIClientID
		if a.uiClientID == "" {
			a.uiClientID = "kagent-pwa-ui"
		}
		cfg.Clients = append(append([]mcpconfig.StaticClient(nil), cfg.Clients...), mcpconfig.StaticClient{
			ClientID: a.uiClientID, Name: "kagent-pwa", RedirectURIs: []string{a.issuer + "/ui/callback"},
		})
		var opts []auth.Option
		if store != nil {
			opts = append(opts, auth.WithStorage(store))
			store = nil // the service owns it now, even if it fails to start
		}
		svc, err := auth.NewAuthService(&cfg, opts...)
		if err != nil {
			return nil, fmt.Errorf("start OAuth: %w", err)
		}
		a.oauth = svc
		a.providers, a.issuers = providerTable(&cfg)
	}
	if !a.dev && a.oauth == nil && a.local == nil {
		return nil, errors.New("no sign-in configured: enable auth.oauth, auth.local, or dev mode")
	}
	if a.dev {
		a.log.Warn("AUTHENTICATION DISABLED (dev mode): every request is dev:anonymous")
	}
	return a, nil
}

// requireGitHubGate refuses a GitHub provider that admits every GitHub account.
func requireGitHubGate(cfg *mcpconfig.AuthConfig) error {
	github := map[string]bool{}
	if cfg.GitHub.ClientID != "" || cfg.GitHub.ClientIDFile != "" {
		github[mcpconfig.LegacyGitHubProvider] = true
	}
	for _, p := range cfg.Providers {
		if p.Type == mcpconfig.ProviderTypeGitHub {
			github[p.Name] = true
		}
	}
	gated := map[string]bool{}
	al := cfg.Allowlist
	if len(al.Users)+len(al.Orgs)+len(al.Teams) > 0 {
		gated[mcpconfig.LegacyGitHubProvider] = true
	}
	if cfg.Access != nil {
		for _, r := range cfg.Access.Rules {
			if github[r.Provider] && r.Anyone {
				return fmt.Errorf("auth.oauth: provider %q is GitHub, and \"anyone\" would admit every GitHub account; list users, orgs or teams", r.Provider)
			}
			if len(r.Users)+len(r.Orgs)+len(r.Teams)+len(r.Subjects)+len(r.Emails)+len(r.EmailDomains)+len(r.Groups) > 0 {
				gated[r.Provider] = true
			}
		}
	}
	for name := range github {
		if !gated[name] {
			return fmt.Errorf("auth.oauth: GitHub provider %q has no allowlist (users, orgs or teams); refusing to admit every GitHub account", name)
		}
	}
	return nil
}

func providerTable(cfg *mcpconfig.AuthConfig) ([]ProviderInfo, map[string]string) {
	var out []ProviderInfo
	iss := map[string]string{}
	if cfg.GitHub.ClientID != "" || cfg.GitHub.ClientIDFile != "" {
		out = append(out, ProviderInfo{Name: "github", DisplayName: "GitHub", Type: "github"})
		iss["github"] = "https://github.com"
	}
	for _, p := range cfg.Providers {
		dn := p.DisplayName
		if dn == "" {
			dn = p.Name
		}
		out = append(out, ProviderInfo{Name: p.Name, DisplayName: dn, Type: p.Type})
		switch p.Type {
		case mcpconfig.ProviderTypeGitHub:
			iss[p.Name] = "https://github.com"
			if p.BaseURL != "" {
				iss[p.Name] = strings.TrimRight(p.BaseURL, "/")
			}
		default:
			iss[p.Name] = strings.TrimRight(p.IssuerURL, "/")
		}
	}
	return out, iss
}

// Info describes the sign-in options.
func (a *Authenticator) Info() Info {
	return Info{OAuth: a.oauth != nil, Local: a.local != nil, Disabled: a.dev, Issuer: a.issuer,
		UIClientID: a.uiClientID, Providers: a.providers}
}

// RegisterRoutes adds the OAuth authorization-server endpoints when OAuth is on.
func (a *Authenticator) RegisterRoutes(mux *http.ServeMux) {
	if a.oauth != nil {
		a.oauth.RegisterRoutes(mux)
	}
}

// Close releases the OAuth store.
func (a *Authenticator) Close() error {
	if a.oauth != nil {
		return a.oauth.Close()
	}
	return nil
}

// Middleware admits authenticated requests with their identity.User in the context; otherwise an
// RFC 6750 401.
func (a *Authenticator) Middleware(next http.Handler) http.Handler {
	var viaOAuth http.Handler
	if a.oauth != nil {
		viaOAuth = a.oauth.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, ok := auth.PrincipalFromContext(r.Context())
			if !ok {
				a.unauthorized(w, "unknown user")
				return
			}
			u, err := a.userFrom(p)
			if err != nil {
				a.log.Warn("refusing identity", "principal", p.ID, "err", err)
				a.unauthorized(w, "this account cannot be used here")
				return
			}
			metrics.AuthenticatedRequests.WithLabelValues("oauth").Inc()
			next.ServeHTTP(w, r.WithContext(identity.WithUser(r.Context(), u)))
		}))
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if a.dev {
			u, _ := identity.New(identity.Facts{Provider: identity.ProviderDev, Issuer: a.localIssuer,
				Subject: "anonymous", Username: "dev", DisplayName: "Developer"})
			metrics.AuthenticatedRequests.WithLabelValues("dev").Inc()
			next.ServeHTTP(w, r.WithContext(identity.WithUser(r.Context(), u)))
			return
		}
		tok, hasTok := bearer(r)
		if hasTok && a.local != nil && strings.HasPrefix(tok, localTokenPrefix) {
			if name, ok := a.local.verify(tok); ok {
				u := a.localUser(name)
				metrics.AuthenticatedRequests.WithLabelValues("local").Inc()
				next.ServeHTTP(w, r.WithContext(identity.WithUser(r.Context(), u)))
				return
			}
			a.unauthorized(w, "your session has ended")
			return
		}
		if viaOAuth != nil {
			viaOAuth.ServeHTTP(w, r)
			return
		}
		if !hasTok {
			a.unauthorized(w, "missing Authorization header")
		} else {
			a.unauthorized(w, "invalid access token")
		}
	})
}

func (a *Authenticator) localUser(name string) identity.User {
	u, _ := identity.New(identity.Facts{Provider: identity.ProviderLocal, Issuer: a.localIssuer,
		Subject: name, Username: name})
	return u
}

// Login handles POST /api/v1/login {"username","password"} -> {"access_token","token_type","expires_in"}.
func (a *Authenticator) Login(w http.ResponseWriter, r *http.Request) {
	if a.local == nil {
		problem(w, http.StatusNotFound, "not_enabled", "password sign-in is not enabled")
		return
	}
	var in struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || in.Username == "" || in.Password == "" {
		problem(w, http.StatusBadRequest, "validation_failed", "username and password are required")
		return
	}
	tok, exp, err := a.local.login(in.Username, in.Password)
	switch {
	case errors.Is(err, errThrottled):
		metrics.LoginAttempts.WithLabelValues("throttled").Inc()
		w.Header().Set("Retry-After", "900")
		problem(w, http.StatusTooManyRequests, "throttled", err.Error())
		return
	case err != nil:
		metrics.LoginAttempts.WithLabelValues("failed").Inc()
		a.log.Info("local sign-in failed", "username", in.Username, "remote", r.RemoteAddr)
		problem(w, http.StatusUnauthorized, "bad_credentials", errBadLogin.Error())
		return
	}
	metrics.LoginAttempts.WithLabelValues("ok").Inc()
	a.log.Info("local sign-in", "user", "local:"+strings.ToLower(in.Username))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"access_token": tok, "token_type": "Bearer", "expires_in": int(time.Until(exp).Seconds()),
	})
}

func bearer(r *http.Request) (string, bool) {
	scheme, tok, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "bearer") || strings.TrimSpace(tok) == "" {
		return "", false
	}
	return strings.TrimSpace(tok), true
}

func (a *Authenticator) unauthorized(w http.ResponseWriter, msg string) {
	w.Header().Set("WWW-Authenticate", `Bearer realm="kagent-pwa"`)
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusUnauthorized)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid_token", "error_description": msg})
}

func problem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "about:blank", "title": http.StatusText(status), "status": status, "code": code, "detail": detail,
	})
}

// userFrom turns an OAuth principal into the app's User. The issuer is the provider's own (https://github.com,
// or the OIDC issuer URL), so the identity asserted upstream matches what oauth2-proxy would have sent.
func (a *Authenticator) userFrom(p *auth.Principal) (identity.User, error) {
	iss := a.issuers[p.Provider]
	if iss == "" { // a provider this server does not know: no identity is asserted with an empty issuer
		return identity.User{}, fmt.Errorf("no issuer is configured for provider %q", p.Provider)
	}
	return identity.New(identity.Facts{
		Provider: p.Provider, Issuer: iss, Subject: p.Subject,
		ID:       strings.TrimPrefix(p.ID, p.Provider+":"),
		Username: p.Username, Email: p.Email, EmailVerified: p.EmailVerified, DisplayName: p.Name,
		Groups: p.Groups,
	})
}
