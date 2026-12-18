// Package grpcproxy brokers the browser's gRPC-Web calls under /api to the kagent controller.
//
// Payloads pass through untouched: the browser uses the controller's own generated clients, so there is
// no second API to keep in step. The proxy owns the envelope instead:
//   - only methods in Methods are forwarded;
//   - only known gRPC-Web request headers are forwarded, so a client cannot send its own identity
//     (authorization, x-user-id, x-agent-name, x-share-token, cookies), and no query string;
//   - only the gRPC-Web protobuf content types are taken, so the body the proxy reads is in the one encoding
//     the controller will decode it in;
//   - the signed-in user is asserted by upstream.Asserter (the browser's own token never leaves this server);
//   - an Authorizer may refuse a call (none today; see identity's package doc for the RBAC plan);
//   - bodies are capped, streams are flushed as they arrive, and every call is logged with its user.
package grpcproxy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// MaxBody matches the controller's gRPC message limit, so chat attachments that fit there fit here.
const MaxBody = 16 << 20

// MaxListSessionsBody is the limit for ListSessions, the one request this proxy reads in full before passing it
// on (see allCreators). It carries an agent, a filter and a page token, not an attachment.
const MaxListSessionsBody = 64 << 10

// Authorizer decides whether user may call method. Return an error to refuse (PERMISSION_DENIED).
type Authorizer interface {
	Authorize(ctx context.Context, user identity.User, fullMethod string, m Method) error
}

// AllowAll is today's policy: anyone who signed in may call every allowlisted method.
type AllowAll struct{}

// Authorize always allows.
func (AllowAll) Authorize(context.Context, identity.User, string, Method) error { return nil }

// forwardHeaders are the request headers a gRPC-Web call legitimately carries.
var forwardHeaders = []string{
	"Content-Type", "X-Grpc-Web", "Grpc-Timeout", "X-User-Agent", "Grpc-Accept-Encoding", "Grpc-Encoding",
	"A2a-Version", "A2a-Extensions", // the A2A gateway requires these
}

// Proxy is the /api/{service}/{method} handler. Mount it behind the authenticator's middleware.
type Proxy struct {
	rp     *httputil.ReverseProxy
	assert *upstream.Asserter
	authz  Authorizer
	log    *slog.Logger
}

// New builds a proxy to the controller at target (e.g. http://kagent-controller.kagent:8083).
func New(target string, assert *upstream.Asserter, authz Authorizer, log *slog.Logger) (*Proxy, error) {
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, errors.New("controller.url must be http(s)://host:port")
	}
	if authz == nil {
		authz = AllowAll{}
	}
	p := &Proxy{assert: assert, authz: authz, log: log}
	p.rp = &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(u) // keeps /api/<svc>/<method>; the controller strips /api itself
			pr.Out.URL.RawQuery = "" // a gRPC-Web call has none, and the controller must never be handed one to read
			pr.Out.Host = u.Host
			in := pr.In.Header
			pr.Out.Header = http.Header{}
			for _, k := range forwardHeaders {
				if v := in.Values(k); len(v) > 0 {
					pr.Out.Header[http.CanonicalHeaderKey(k)] = slices.Clone(v)
				}
			}
			user, _ := identity.FromContext(pr.In.Context())
			if err := p.assert.Apply(pr.Out.Header, user); err != nil { // HMAC signing cannot fail in practice
				log.Error("assert identity", "err", err)
			}
		},
		FlushInterval: -1, // server streams (chat) reach the phone as they arrive
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if errors.Is(err, context.Canceled) {
				return // the phone went away (screen off, navigation); nothing to answer
			}
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) { // the body ran past the limit while it was being sent on
				grpcError(w, codeInvalidArgument, "request too large")
				return
			}
			log.Warn("controller unreachable", "path", r.URL.Path, "err", err)
			grpcError(w, codeUnavailable, "the kagent controller could not be reached")
		},
	}
	return p, nil
}

const listSessions = "/kagent.api.v1.SessionService/ListSessions"

// mediaType is the request's content type without its parameters ("; charset=utf-8"), if it is one of the
// gRPC-Web protobuf types: binary or base64 text, with or without the "+proto" the app's client sends. Any
// other encoding ("+json", a codec of the controller's own) is refused: allCreators reads the body as
// protobuf, and the controller must decode it the same way.
func mediaType(header string) (string, bool) {
	mt, _, err := mime.ParseMediaType(header)
	if err != nil {
		return "", false
	}
	switch mt {
	case "application/grpc-web", "application/grpc-web+proto", "application/grpc-web-text", "application/grpc-web-text+proto":
		return mt, true
	}
	return "", false
}

// allCreators reports whether a gRPC-Web ListSessions request asks for every user's chats. mediaType is what
// mediaType returned for it. The body must be exactly one uncompressed message frame; anything else, and a
// body that does not parse, counts as asking: it is refused rather than passed on unread. (No body at all is
// passed on: there is nothing in it to ask with.)
func allCreators(mediaType string, body []byte) bool {
	if strings.HasPrefix(mediaType, "application/grpc-web-text") {
		dec, err := base64.StdEncoding.DecodeString(string(body))
		if err != nil {
			return true
		}
		body = dec
	}
	if len(body) == 0 {
		return false
	}
	if len(body) < 5 || body[0] != 0 { // flag byte: 0x01 compressed, 0x80 trailers; the app sends neither
		return true
	}
	n := binary.BigEndian.Uint32(body[1:5])
	if uint64(n) != uint64(len(body)-5) { // a second frame would be one the check below never saw
		return true
	}
	var req apiv1.ListSessionsRequest
	if err := proto.Unmarshal(body[5:5+n], &req); err != nil {
		return true
	}
	return req.GetAllCreators()
}

// gRPC status codes the proxy itself answers with.
const (
	codeInvalidArgument  = 3
	codePermissionDenied = 7
	codeUnimplemented    = 12
	codeUnavailable      = 14
	codeUnauthenticated  = 16
)

// grpcError answers a gRPC-Web "trailers-only" response: HTTP 200 with the status in the headers, which is
// what connect-web and every gRPC-Web client expect for an error raised before any message.
func grpcError(w http.ResponseWriter, code int, msg string) {
	h := w.Header()
	h.Set("Content-Type", "application/grpc-web+proto")
	h.Set("Grpc-Status", strconv.Itoa(code))
	h.Set("Grpc-Message", url.PathEscape(msg))
	h.Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
}

// ServeHTTP forwards one call.
func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	full := strings.TrimPrefix(r.URL.Path, "/api") // "/kagent.api.v1.AgentService/ListAgents"
	m, ok := Methods[full]
	if !ok {
		metrics.GRPCCalls.WithLabelValues("other", "refused").Inc()
		grpcError(w, codeUnimplemented, "this method is not available through kagent-pwa")
		return
	}
	mt, ok := mediaType(r.Header.Get("Content-Type"))
	if !ok {
		http.Error(w, "gRPC-Web only", http.StatusUnsupportedMediaType)
		return
	}
	r.Header.Set("Content-Type", mt) // what was checked is what is forwarded: one value, no parameters
	user, ok := identity.FromContext(r.Context())
	if !ok { // mounted without the authenticator: refuse rather than call as nobody
		grpcError(w, codeUnauthenticated, "not signed in")
		return
	}
	if err := p.authz.Authorize(r.Context(), user, full, m); err != nil {
		metrics.GRPCCalls.WithLabelValues(full, "denied").Inc()
		p.log.Info("grpc denied", "user", user.Name, "method", full, "err", err)
		grpcError(w, codePermissionDenied, err.Error())
		return
	}
	limit := int64(MaxBody)
	if full == listSessions {
		limit = MaxListSessionsBody
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if full == listSessions {
		// all_creators lists every user's chats, names included, and kagent's default authorizer allows it.
		// Nothing in the app needs it, so no browser may send it.
		body, err := io.ReadAll(r.Body)
		if err != nil {
			grpcError(w, codeInvalidArgument, "request too large")
			return
		}
		if allCreators(mt, body) {
			metrics.GRPCCalls.WithLabelValues(full, "denied").Inc()
			p.log.Info("grpc denied", "user", user.Name, "method", full, "reason", "all_creators")
			grpcError(w, codePermissionDenied, "listing every user's chats is not allowed")
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))
	}
	if m.Streaming {
		// The server's write timeout would cut a long agent turn; the stream ends when the turn does
		// or the phone disconnects.
		_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	}
	start := time.Now()
	rec := &statusWriter{ResponseWriter: w}
	p.rp.ServeHTTP(rec, r)
	status := rec.Header().Get("Grpc-Status") // set only on trailers-only responses; else in the body
	if status == "" {
		status = "stream"
	}
	metrics.GRPCCalls.WithLabelValues(full, status).Inc()
	p.log.Info("grpc", "user", user.Name, "method", full, "http", rec.code, "grpc_status", status,
		"ms", time.Since(start).Milliseconds())
}

type statusWriter struct {
	http.ResponseWriter
	code int
}

func (s *statusWriter) WriteHeader(c int) { s.code = c; s.ResponseWriter.WriteHeader(c) }
func (s *statusWriter) Flush() {
	if f, ok := s.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
func (s *statusWriter) Unwrap() http.ResponseWriter { return s.ResponseWriter }
