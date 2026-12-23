// Package httpapi is the HTTP surface on one port:
//   - /api/v1/{info,login,whoami}: the app's own small JSON API (one route table);
//   - /api/<pkg>.<Service>/<Method>: gRPC-Web brokered to the kagent controller (grpcproxy) as the
//     signed-in user;
//   - the OAuth authorization-server endpoints (/authorize, /token, ...) when OAuth is on;
//   - the web UI at /ui/, and /healthz.
package httpapi

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"

	"github.com/spirilis/kagent-pwa/internal/authn"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/upstream"
	"github.com/spirilis/kagent-pwa/web"
)

// Route is one JSON API route. Every one is listed in Routes; the gRPC-Web proxy, /ui/, the OAuth
// endpoints and /healthz are mounted outside the table on purpose.
type Route struct {
	Method, Pattern string
	Public          bool // no token needed
	Handler         func(s *Server, w http.ResponseWriter, r *http.Request)
}

// Routes is the JSON API route table.
var Routes = []Route{
	{Method: "GET", Pattern: "/api/v1/info", Public: true, Handler: (*Server).info},
	{Method: "POST", Pattern: "/api/v1/login", Public: true, Handler: (*Server).login},
	{Method: "GET", Pattern: "/api/v1/whoami", Handler: (*Server).whoami},
	{Method: "GET", Pattern: "/api/v1/egress-secrets/{policy}", Handler: (*Server).getEgressSecret},
	{Method: "PUT", Pattern: "/api/v1/egress-secrets/{policy}", Handler: (*Server).putEgressSecret},
	{Method: "GET", Pattern: "/api/v1/credential-providers", Handler: (*Server).credentialProviders},
	{Method: "POST", Pattern: "/api/v1/agents", Handler: (*Server).createAgent},
	// Chat titles and AI agent generation: worked by one replica (the titler Lease); the others forward these to it.
	{Method: "POST", Pattern: "/api/v1/agents/generate", Handler: genRoute((*Server).generateAgent)},
	{Method: "POST", Pattern: "/api/v1/chats/{id}/title", Handler: titleRoute((*Server).requestTitle)},
	{Method: "GET", Pattern: "/api/v1/titles", Handler: titleRoute((*Server).titleStatus)},
	{Method: "GET", Pattern: "/api/v1/titler/stats", Handler: titleRoute((*Server).titlerStats)},
}

// Server holds the dependencies handlers need.
type Server struct {
	Version  string
	Auth     *authn.Authenticator
	Proxy    http.Handler       // the gRPC-Web proxy to the controller
	Asserter *upstream.Asserter // shows the user how the controller will see them
	// Namespace is the one namespace the UI works in.
	Namespace string
	// CredentialProviders are the provider names the egress form offers (none: the user types one).
	CredentialProviders []string
	// TitlerAgent is the agent in Namespace that writes chat titles; empty turns titling off.
	TitlerAgent string
	// Titler works title requests (nil: titling off). TitleLeader says whether this replica does (nil: it
	// does); ForwardPort is the API port a non-leader forwards title requests to on the leader's pod IP.
	Titler      Titler
	TitleLeader LeaderInfo
	ForwardPort string
	// TitlerPollMs and TitlerMaxOutstanding tell the browser how often to poll and how many requests to keep
	// open (titler.pollIntervalMs, titler.maxQueuedPerUser).
	TitlerPollMs, TitlerMaxOutstanding int
	// Secrets writes typed-in egress credentials; nil when there is no Kubernetes API.
	Secrets *manualsecret.Store
	// Agents binds the controller to a user, for creating agents; nil when the server cannot call it itself.
	Agents func(identity.User) (AgentController, error)
	// Authz is the RBAC hook (allow-all today), shared with the gRPC-Web proxy.
	Authz  grpcproxy.Authorizer
	Logger *slog.Logger
}

func (s *Server) log() *slog.Logger {
	if s.Logger != nil {
		return s.Logger
	}
	return slog.Default()
}

// Handler builds the whole mux, instrumented.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	for _, rt := range Routes {
		h := http.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { rt.Handler(s, w, r) }))
		if !rt.Public {
			h = s.Auth.Middleware(h)
		}
		mux.Handle(rt.Method+" "+rt.Pattern, h)
	}
	// gRPC-Web: "/api/kagent.api.v1.AgentService/ListAgents". The service segment always has a dot, so
	// it never collides with /api/v1/...; the proxy refuses anything not on its allowlist.
	mux.Handle("POST /api/{service}/{method}", s.Auth.Middleware(s.Proxy))
	s.Auth.RegisterRoutes(mux) // OAuth authorization-server endpoints, when enabled
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": s.Version})
	})
	// Public: the assets load before sign-in, and the app signs in itself.
	mux.Handle("GET /ui/", http.StripPrefix("/ui", web.Handler()))
	mux.Handle("GET /ui", http.RedirectHandler("/ui/", http.StatusMovedPermanently))
	mux.Handle("GET /{$}", http.HandlerFunc(redirectBrowsers))
	mux.Handle("/api/", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		problem(w, http.StatusNotFound, "not_found", "no such API route")
	}))
	return securityHeaders(metrics.Instrument(mux, routeLabel))
}

// securityHeaders go on every response (the UI handler adds its CSP).
func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		next.ServeHTTP(w, r)
	})
}

// redirectBrowsers sends a browser opening the bare host to the UI; API clients get a pointer instead.
func redirectBrowsers(w http.ResponseWriter, r *http.Request) {
	if strings.Contains(r.Header.Get("Accept"), "text/html") {
		http.Redirect(w, r, "/ui/", http.StatusFound)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"ui": "/ui/", "api": "/api/v1/info", "health": "/healthz"})
}

// routeLabel is the matched mux pattern without its method ("/api/v1/notes"), "/ui/" for the whole UI,
// and "unmatched" for 404s, so label values stay bounded.
func routeLabel(r *http.Request) string {
	p := r.Pattern
	if p == "" {
		return "unmatched"
	}
	if _, rest, ok := strings.Cut(p, " "); ok {
		p = rest
	}
	return p
}

func (s *Server) info(w http.ResponseWriter, _ *http.Request) {
	out := map[string]any{
		"service": "kagent-pwa", "version": s.Version, "auth": s.Auth.Info(),
		"namespace": s.Namespace, "manualSecrets": s.Secrets != nil, "titlerAgent": s.TitlerAgent,
	}
	if s.TitlerAgent != "" && s.Titler != nil {
		out["titler"] = map[string]int{"pollMs": s.TitlerPollMs, "maxOutstanding": s.TitlerMaxOutstanding}
	}
	writeJSON(w, http.StatusOK, out)
}

// credentialProviders lists the provider names the egress form offers. It is not part of info, which anyone can
// read without signing in: the names say which secret systems are in use.
func (s *Server) credentialProviders(w http.ResponseWriter, _ *http.Request) {
	names := s.CredentialProviders
	if names == nil {
		names = []string{}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"names": names})
}

func (s *Server) login(w http.ResponseWriter, r *http.Request) { s.Auth.Login(w, r) }

// whoami returns the auth.kagent.dev/User, plus how the controller will know them (controllerUserId), so
// the Me page can show both.
func (s *Server) whoami(w http.ResponseWriter, r *http.Request) {
	u, _ := identity.FromContext(r.Context())
	out := map[string]any{"user": u}
	if s.Asserter != nil {
		id, from := s.Asserter.UserIDFrom(u)
		out["controller"] = map[string]string{
			"mode": s.Asserter.Mode, "userIdClaim": s.Asserter.UserIDClaim, "userId": id, "userIdFrom": from,
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func writeJSON(w http.ResponseWriter, code int, v any) { writeTyped(w, code, "application/json", v) }

func writeTyped(w http.ResponseWriter, code int, contentType string, v any) {
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

// problem writes an RFC 9457 problem+json error with a stable machine-readable code.
// maxJSONBody is the most a JSON request may hold. The bodies are decoded into maps and strings, which take many
// times their size in memory (a 16 MiB body of small values: over 600 MB), and the largest honest one is a
// policy's typed-in values: manualsecret.MaxKeys of manualsecret.MaxValueBytes each, 1 MiB.
const maxJSONBody = 2 << 20

func problem(w http.ResponseWriter, status int, code, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type": "about:blank", "title": http.StatusText(status), "status": status, "code": code, "detail": detail,
	})
}
