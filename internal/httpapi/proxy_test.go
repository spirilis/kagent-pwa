package httpapi

import (
	"encoding/base64"
	"strings"
	"testing"

	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// The controller gets the path, the checked content type and the body: no query string, and one content type
// without parameters.
func TestProxyForwardsNoQueryAndTheCheckedContentType(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	rec := do(h, "POST", "/api/kagent.api.v1.AgentService/ListAgents?user_id=mallory&x=1", tok,
		map[string]string{"Content-Type": "application/grpc-web+proto; charset=utf-8"}, "")
	if rec.Header().Get("Grpc-Status") != "0" || fc.last == nil {
		t.Fatalf("a content type with a parameter was not forwarded: %d %s", rec.Code, rec.Body.String())
	}
	if q := fc.last.URL.RawQuery; q != "" {
		t.Errorf("the query went upstream: %q", q)
	}
	if ct := fc.last.Header.Values("Content-Type"); len(ct) != 1 || ct[0] != "application/grpc-web+proto" {
		t.Errorf("content type upstream = %q, want the bare checked one", ct)
	}
}

func TestProxyTakesOnlyGRPCWebProtobuf(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	for ct, want := range map[string]int{
		"application/grpc-web":                      200,
		"application/grpc-web+proto":                200,
		"application/grpc-web-text":                 200,
		"application/grpc-web-text+proto":           200,
		"application/grpc-web+proto;charset=utf-8":  200,
		"Application/GRPC-Web+Proto":                200,
		"application/grpc-web+json":                 415, // the body would not be the protobuf the proxy reads
		"application/grpc-web-text+json":            415,
		"application/grpc-web+proto-but-not-really": 415,
		"application/grpc-webx":                     415,
		"application/grpc":                          415,
		"application/json":                          415,
		"":                                          415,
	} {
		fc.mu.Lock()
		fc.last = nil
		fc.mu.Unlock()
		rec := do(h, "POST", "/api/kagent.api.v1.AgentService/ListAgents", tok, map[string]string{"Content-Type": ct}, "")
		if rec.Code != want || (fc.last != nil) != (want == 200) {
			t.Errorf("%q: %d, forwarded %v; want %d", ct, rec.Code, fc.last != nil, want)
		}
	}
}

// all_creators is read from the body, so the body must be exactly the one message the controller will read:
// a second frame, a trailers or compressed frame, or stray bytes are refused unread.
func TestProxyReadsAllOfAListSessionsBody(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	mine := grpcWebFrame(&apiv1.ListSessionsRequest{Agent: &apiv1.ResourceReference{Namespace: "kagent", Name: "k8s"}})
	all := grpcWebFrame(&apiv1.ListSessionsRequest{AllCreators: true})
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	const bin, text = "application/grpc-web+proto", "application/grpc-web-text+proto"
	for _, c := range []struct {
		name, ct, body string
		denied         bool
	}{
		{"one frame", bin, mine, false},
		{"no body", bin, "", false},
		{"a second frame asking for everyone", bin, mine + all, true},
		{"bytes after the frame", bin, mine + "\x00", true},
		{"a frame shorter than it says", bin, mine[:len(mine)-1], true},
		{"a trailers frame", bin, "\x80" + mine[1:], true},
		{"a compressed frame", bin, "\x01" + mine[1:], true},
		{"less than a frame header", bin, "\x00\x00", true},
		{"text, one frame", text, b64(mine), false},
		{"text, a second frame asking for everyone", text, b64(mine + all), true},
		{"text that is not base64", text, "!!!", true},
		{"base64 sent as binary", bin, b64(all), true},
	} {
		fc.mu.Lock()
		fc.last = nil
		fc.mu.Unlock()
		rec := do(h, "POST", "/api/kagent.api.v1.SessionService/ListSessions", tok, map[string]string{"Content-Type": c.ct}, c.body)
		status, forwarded := rec.Header().Get("Grpc-Status"), fc.last != nil
		if c.denied && (status != "7" || forwarded) {
			t.Errorf("%s: grpc-status %q, forwarded %v; want refused", c.name, status, forwarded)
		}
		if !c.denied && (status != "0" || !forwarded || string(fc.body) != c.body) {
			t.Errorf("%s: grpc-status %q, forwarded %v, body intact %v; want passed on", c.name, status, forwarded, string(fc.body) == c.body)
		}
	}
}

// Update chat calls UpgradeSession, which goes through; RevertSession, which the UI does not offer, stays refused
// before it reaches the controller.
func TestProxyAllowsUpgradeSessionNotRevertSession(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	for method, allowed := range map[string]bool{"UpgradeSession": true, "RevertSession": false} {
		fc.mu.Lock()
		fc.last = nil
		fc.mu.Unlock()
		rec := do(h, "POST", "/api/kagent.api.v1.SessionService/"+method, tok,
			map[string]string{"Content-Type": "application/grpc-web+proto"}, "")
		forwarded := fc.last != nil
		if allowed && (rec.Header().Get("Grpc-Status") != "0" || !forwarded) {
			t.Errorf("%s: grpc-status %q, forwarded %v; want it forwarded", method, rec.Header().Get("Grpc-Status"), forwarded)
		}
		if !allowed && (rec.Header().Get("Grpc-Status") != "12" || forwarded) { // 12: Unimplemented
			t.Errorf("%s: grpc-status %q, forwarded %v; want refused", method, rec.Header().Get("Grpc-Status"), forwarded)
		}
	}
}

// A body over the limit is the caller's mistake (INVALID_ARGUMENT, "request too large"), not an outage: the
// page would otherwise say the controller could not be reached. ListSessions, the one call whose body is read
// here in full, gets a limit of its own size rather than an attachment's.
func TestProxyRefusesAnOversizedBody(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	hdr := map[string]string{"Content-Type": "application/grpc-web+proto"}
	// One ListSessions frame of exactly n bytes: the agent name takes up the room.
	sessions := func(n int) string {
		for pad := n; ; pad-- {
			if f := grpcWebFrame(&apiv1.ListSessionsRequest{Agent: &apiv1.ResourceReference{Name: strings.Repeat("a", pad)}}); len(f) <= n {
				if len(f) != n {
					t.Fatalf("no ListSessions frame of %d bytes", n)
				}
				return f
			}
		}
	}
	for _, c := range []struct {
		name, path, body string
		fits             bool
	}{
		{"a call at the limit", "/api/kagent.api.v1.AgentService/UpdateAgent", strings.Repeat("a", grpcproxy.MaxBody), true},
		{"a call over the limit", "/api/kagent.api.v1.AgentService/UpdateAgent", strings.Repeat("a", grpcproxy.MaxBody+1), false},
		{"ListSessions at its limit", "/api/kagent.api.v1.SessionService/ListSessions", sessions(grpcproxy.MaxListSessionsBody), true},
		{"ListSessions over its limit", "/api/kagent.api.v1.SessionService/ListSessions", sessions(grpcproxy.MaxListSessionsBody + 1), false},
	} {
		fc.mu.Lock()
		fc.last, fc.body = nil, nil
		fc.mu.Unlock()
		rec := do(h, "POST", c.path, tok, hdr, c.body)
		fc.mu.Lock()
		whole := string(fc.body) == c.body
		fc.mu.Unlock()
		status := rec.Header().Get("Grpc-Status")
		if c.fits && (status != "0" || !whole) {
			t.Errorf("%s: grpc-status %q, body intact upstream %v; want passed on", c.name, status, whole)
		}
		if !c.fits && (status != "3" || whole || rec.Header().Get("Grpc-Message") != "request%20too%20large") {
			t.Errorf("%s: grpc-status %q %q, whole body upstream %v; want INVALID_ARGUMENT, too large", c.name, status, rec.Header().Get("Grpc-Message"), whole)
		}
	}
}
