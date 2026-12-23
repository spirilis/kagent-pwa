package httpapi

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"google.golang.org/protobuf/proto"

	"github.com/spirilis/kagent-pwa/internal/authn"
	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/titler"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// fakeTitler answers by chat id and records who asked.
type fakeTitler struct {
	mu    sync.Mutex
	users []string
}

func (f *fakeTitler) Request(_ context.Context, u identity.User, chat string) (titler.Result, error) {
	f.mu.Lock()
	f.users = append(f.users, u.Name)
	f.mu.Unlock()
	switch chat {
	case "queued":
		return titler.Result{State: titler.StateQueued}, nil
	case "underway":
		return titler.Result{State: titler.StateUnderway}, nil
	case "current":
		return titler.Result{State: titler.StateCurrent, Name: "Pods"}, nil
	case "many":
		return titler.Result{}, titler.ErrTooMany
	case "titler":
		return titler.Result{}, titler.ErrNotTitleable
	case "down":
		return titler.Result{}, titler.ErrUnavailable
	}
	return titler.Result{}, titler.ErrNotFound
}

func (f *fakeTitler) Status(u identity.User, chats []string) map[string]titler.Stat {
	out := map[string]titler.Stat{}
	for _, c := range chats {
		out[c] = titler.Stat{State: titler.StateNone}
	}
	return out
}

func (f *fakeTitler) Stats() titler.Stats { return titler.Stats{Leader: true, Agent: "kagent/titler"} }

func (f *fakeTitler) GenerateAgent(_ context.Context, u identity.User, req titler.GenerateRequest) (titler.GenerateResult, error) {
	f.mu.Lock()
	f.users = append(f.users, u.Name)
	f.mu.Unlock()
	switch req.Prompt {
	case "busy":
		return titler.GenerateResult{}, titler.ErrGenBusy
	case "bad":
		return titler.GenerateResult{}, titler.ErrBadGenReply
	case "timeout":
		return titler.GenerateResult{}, context.DeadlineExceeded
	case "down":
		return titler.GenerateResult{}, titler.ErrUnavailable
	}
	return titler.GenerateResult{Draft: titler.AgentDraft{Name: "gen-bot", Summary: "Generated"}}, nil
}

func (f *fakeTitler) GenerateAgentStream(ctx context.Context, u identity.User, req titler.GenerateRequest, onEvent func(titler.GenEvent)) (titler.GenerateResult, error) {
	if req.Prompt == "busy" {
		f.mu.Lock()
		f.users = append(f.users, u.Name)
		f.mu.Unlock()
		return titler.GenerateResult{}, titler.ErrGenBusy
	}
	if onEvent != nil {
		onEvent(titler.GenEvent{Type: "prompt", Text: req.Prompt})
		onEvent(titler.GenEvent{Type: "status", Phase: "working"})
		onEvent(titler.GenEvent{Type: "tool_call", ID: "c1", Name: "WebSearch", Args: map[string]any{"query": "test"}})
		onEvent(titler.GenEvent{Type: "tool_result", ID: "c1", Name: "WebSearch", Response: map[string]any{"ok": true}})
	}
	return f.GenerateAgent(ctx, u, req)
}

type leaderAt struct {
	self bool
	ip   string
}

func (l leaderAt) Leader() (bool, string) { return l.self, l.ip }

// replicas builds a leader and a follower that share sign-in (one authenticator, as replicas share
// local.sessionKey), the follower pointed at the leader's address.
func replicas(t *testing.T) (follower http.Handler, leader *fakeTitler, followerTitler *fakeTitler, tok string, leaderInfo *leaderAt) {
	t.Helper()
	hash, _ := authn.HashPassword(pw)
	auth, err := authn.New(authn.Options{LocalUsers: map[string][]byte{"alice": []byte(hash)}, LocalIssuer: "kagent-pwa-test"})
	if err != nil {
		t.Fatal(err)
	}
	as, _ := upstream.New(upstream.ModeTrustedProxy, "sub")
	proxy, _ := grpcproxy.New("http://127.0.0.1:1", as, nil, slog.New(slog.DiscardHandler))
	leader, followerTitler = &fakeTitler{}, &fakeTitler{}
	ls := httptest.NewServer((&Server{Version: "t", Auth: auth, Proxy: proxy, Asserter: as, Titler: leader}).Handler())
	t.Cleanup(ls.Close)
	u, _ := url.Parse(ls.URL)
	host, port, _ := net.SplitHostPort(u.Host)
	leaderInfo = &leaderAt{self: false, ip: host}
	f := &Server{Version: "t", Auth: auth, Proxy: proxy, Asserter: as, Titler: followerTitler, TitleLeader: leaderInfo, ForwardPort: port}
	follower = f.Handler()
	tok, code := login(t, follower, "alice", pw)
	if code != 200 {
		t.Fatalf("login %d", code)
	}
	return follower, leader, followerTitler, tok, leaderInfo
}

func TestTitleAnswers(t *testing.T) {
	h, _ := newServerWith(t, upstream.ModeTrustedProxy, Server{Titler: &fakeTitler{}, TitlerAgent: "chat-titler", TitlerPollMs: 2000, TitlerMaxOutstanding: 5})
	tok, _ := login(t, h, "alice", pw)
	for chat, want := range map[string]int{
		"queued": 202, "underway": 409, "current": 200, "many": 429, "titler": 422, "down": 503, "someone-elses": 404,
		"bad%20id": 404,
	} {
		rec := do(h, "POST", "/api/v1/chats/"+chat+"/title", tok, nil, "")
		if rec.Code != want {
			t.Errorf("%s: %d, want %d (%s)", chat, rec.Code, want, rec.Body.String())
		}
		if (want == 429 || want == 503) && rec.Header().Get("Retry-After") == "" {
			t.Errorf("%s: no Retry-After", chat)
		}
		if want == 404 && strings.Contains(rec.Body.String(), "underway") {
			t.Errorf("%s: a 404 that says more than not found: %s", chat, rec.Body.String())
		}
	}
	if rec := do(h, "POST", "/api/v1/chats/queued/title", "", nil, ""); rec.Code != 401 {
		t.Errorf("signed out: %d", rec.Code)
	}
	rec := do(h, "GET", "/api/v1/titles?chat=a&chat=b", tok, nil, "")
	var st map[string]titler.Stat
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil || rec.Code != 200 || st["a"].State != "none" || len(st) != 2 {
		t.Errorf("status: %d %s", rec.Code, rec.Body.String())
	}
	if rec := do(h, "GET", "/api/v1/titles", tok, nil, ""); rec.Code != 400 {
		t.Errorf("status without chats: %d", rec.Code)
	}
	if rec := do(h, "GET", "/api/v1/titles?chat="+strings.Repeat("&chat=x", 21), tok, nil, ""); rec.Code != 400 {
		t.Errorf("status with 22 chats: %d", rec.Code)
	}
	if rec := do(h, "GET", "/api/v1/titler/stats", tok, nil, ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"agent":"kagent/titler"`) {
		t.Errorf("stats: %d %s", rec.Code, rec.Body.String())
	}
	var info struct {
		Titler map[string]int `json:"titler"`
	}
	_ = json.Unmarshal(do(h, "GET", "/api/v1/info", "", nil, "").Body.Bytes(), &info)
	if info.Titler["pollMs"] != 2000 || info.Titler["maxOutstanding"] != 5 {
		t.Errorf("info.titler = %v", info.Titler)
	}
}

func TestTitlingOff(t *testing.T) {
	h, _ := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	if rec := do(h, "POST", "/api/v1/chats/queued/title", tok, nil, ""); rec.Code != 503 {
		t.Errorf("titling off: %d", rec.Code)
	}
	if rec := do(h, "POST", "/api/v1/agents/generate", tok, nil, `{"prompt":"make a bot"}`); rec.Code != 503 {
		t.Errorf("generator off: %d", rec.Code)
	}
}

func TestGenerateAgentRouteAndForwarding(t *testing.T) {
	h, _ := newServerWith(t, upstream.ModeTrustedProxy, Server{Titler: &fakeTitler{}, TitlerAgent: "chat-titler"})
	tok, _ := login(t, h, "alice", pw)
	if rec := do(h, "POST", "/api/v1/agents/generate", "", nil, `{"prompt":"bot"}`); rec.Code != 401 {
		t.Errorf("signed out = %d", rec.Code)
	}
	for prompt, want := range map[string]int{
		"make a bot": 200, "busy": 409, "bad": 502, "timeout": 504, "down": 503, "": 400,
	} {
		b, _ := json.Marshal(map[string]string{"prompt": prompt})
		rec := do(h, "POST", "/api/v1/agents/generate", tok, nil, string(b))
		if rec.Code != want {
			t.Errorf("prompt %q: %d, want %d (%s)", prompt, rec.Code, want, rec.Body.String())
		}
	}
	if rec := do(h, "POST", "/api/v1/agents/generate", tok, nil, `{"prompt":"ok","extra":1}`); rec.Code != 400 {
		t.Errorf("unknown field = %d", rec.Code)
	}
	// Forwarding from follower to leader.
	fh, leader, mine, ftok, info := replicas(t)
	rec := do(fh, "POST", "/api/v1/agents/generate", ftok, nil, `{"prompt":"make a bot"}`)
	if rec.Code != 200 || len(leader.users) != 1 || leader.users[0] != "local:alice" || len(mine.users) != 0 {
		t.Errorf("forwarded gen: %d, leader=%v, follower=%v (%s)", rec.Code, leader.users, mine.users, rec.Body.String())
	}
	info.ip = ""
	if rec := do(fh, "POST", "/api/v1/agents/generate", ftok, nil, `{"prompt":"make a bot"}`); rec.Code != 503 {
		t.Errorf("no leader gen = %d", rec.Code)
	}
}

func TestGenerateAgentSSEAndFollowerProxy(t *testing.T) {
	h, _ := newServerWith(t, upstream.ModeTrustedProxy, Server{Titler: &fakeTitler{}, TitlerAgent: "chat-titler"})
	tok, _ := login(t, h, "alice", pw)
	sseHdr := map[string]string{"Accept": "text/event-stream"}

	// Direct SSE success.
	rec := do(h, "POST", "/api/v1/agents/generate", tok, sseHdr, `{"prompt":"make a bot"}`)
	if rec.Code != 200 || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("SSE direct = %d ct=%q body=%s", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	body := rec.Body.String()
	for _, want := range []string{`"type":"prompt"`, `"type":"tool_call"`, `"WebSearch"`, `"type":"result"`, `"gen-bot"`} {
		if !strings.Contains(body, want) {
			t.Errorf("SSE body missing %q: %s", want, body)
		}
	}

	// Pre-flight busy returns 409 JSON problem even with Accept: text/event-stream.
	recBusy := do(h, "POST", "/api/v1/agents/generate", tok, sseHdr, `{"prompt":"busy"}`)
	if recBusy.Code != 409 || !strings.HasPrefix(recBusy.Header().Get("Content-Type"), "application/problem+json") {
		t.Errorf("SSE busy = %d ct=%q body=%s", recBusy.Code, recBusy.Header().Get("Content-Type"), recBusy.Body.String())
	}

	// Error after stream starts emits an error event.
	recBad := do(h, "POST", "/api/v1/agents/generate", tok, sseHdr, `{"prompt":"bad"}`)
	if recBad.Code != 200 || !strings.Contains(recBad.Body.String(), `"type":"error"`) || !strings.Contains(recBad.Body.String(), `"code":"bad_reply"`) {
		t.Errorf("SSE mid-stream error = %d body=%s", recBad.Code, recBad.Body.String())
	}

	// Forwarded SSE through follower replica.
	fh, leader, mine, ftok, _ := replicas(t)
	recFwd := do(fh, "POST", "/api/v1/agents/generate", ftok, sseHdr, `{"prompt":"make a bot"}`)
	if recFwd.Code != 200 || !strings.HasPrefix(recFwd.Header().Get("Content-Type"), "text/event-stream") {
		t.Fatalf("SSE forwarded = %d ct=%q body=%s", recFwd.Code, recFwd.Header().Get("Content-Type"), recFwd.Body.String())
	}
	if !strings.Contains(recFwd.Body.String(), `"type":"result"`) || len(leader.users) != 1 || len(mine.users) != 0 {
		t.Errorf("SSE forwarded body=%s leader=%v follower=%v", recFwd.Body.String(), leader.users, mine.users)
	}
}

func TestFollowerForwardsToTheLeader(t *testing.T) {
	h, leader, mine, tok, info := replicas(t)
	rec := do(h, "POST", "/api/v1/chats/queued/title", tok, nil, "")
	if rec.Code != 202 {
		t.Fatalf("forwarded request: %d %s", rec.Code, rec.Body.String())
	}
	if len(leader.users) != 1 || leader.users[0] != "local:alice" || len(mine.users) != 0 {
		t.Errorf("the leader saw %v, the follower %v: the leader must authenticate the same user itself", leader.users, mine.users)
	}
	// Signed out: refused by the follower, never forwarded (no token goes anywhere).
	if rec := do(h, "POST", "/api/v1/chats/queued/title", "", nil, ""); rec.Code != 401 || len(leader.users) != 1 {
		t.Errorf("signed out: %d, leader calls %d", rec.Code, len(leader.users))
	}
	// Already forwarded once: not again.
	if rec := do(h, "POST", "/api/v1/chats/queued/title", tok, map[string]string{forwardedHeader: "1"}, ""); rec.Code != 503 {
		t.Errorf("second hop: %d", rec.Code)
	}
	// No known leader: 503 with Retry-After.
	info.ip = ""
	if rec := do(h, "POST", "/api/v1/chats/queued/title", tok, nil, ""); rec.Code != 503 || rec.Header().Get("Retry-After") == "" {
		t.Errorf("no leader: %d %v", rec.Code, rec.Header())
	}
}

// requests_total counts title requests. A follower counts the ones it forwards, not the status polls it
// forwards for every open browser every couple of seconds.
func TestFollowerCountsTitleRequestsNotPolls(t *testing.T) {
	h, _, _, tok, info := replicas(t)
	forwarded := func() float64 { return testutil.ToFloat64(metrics.TitlerRequests.WithLabelValues("forwarded")) }
	noLeader := func() float64 { return testutil.ToFloat64(metrics.TitlerRequests.WithLabelValues("no_leader")) }
	f0 := forwarded()
	if rec := do(h, "GET", "/api/v1/titles?chat=queued", tok, nil, ""); rec.Code != 200 {
		t.Fatalf("forwarded poll: %d %s", rec.Code, rec.Body.String())
	}
	if got := forwarded() - f0; got != 0 {
		t.Errorf("a forwarded status poll added %v to forwarded", got)
	}
	do(h, "POST", "/api/v1/chats/queued/title", tok, nil, "")
	if got := forwarded() - f0; got != 1 {
		t.Errorf("a forwarded title request added %v to forwarded, want 1", got)
	}
	info.ip = ""
	n0 := noLeader()
	do(h, "GET", "/api/v1/titles?chat=queued", tok, nil, "")
	if got := noLeader() - n0; got != 0 {
		t.Errorf("a status poll with no leader added %v to no_leader", got)
	}
	do(h, "POST", "/api/v1/chats/queued/title", tok, nil, "")
	if got := noLeader() - n0; got != 1 {
		t.Errorf("a title request with no leader added %v to no_leader, want 1", got)
	}
}

func grpcWebFrame(m proto.Message) string {
	b, _ := proto.Marshal(m)
	frame := make([]byte, 5, 5+len(b))
	binary.BigEndian.PutUint32(frame[1:], uint32(len(b)))
	return string(append(frame, b...))
}

func TestProxyRefusesAllCreators(t *testing.T) {
	h, fc := newServer(t, upstream.ModeTrustedProxy)
	tok, _ := login(t, h, "alice", pw)
	hdr := map[string]string{"Content-Type": "application/grpc-web+proto"}
	path := "/api/kagent.api.v1.SessionService/ListSessions"
	rec := do(h, "POST", path, tok, hdr, grpcWebFrame(&apiv1.ListSessionsRequest{AllCreators: true}))
	if rec.Header().Get("Grpc-Status") != "7" || fc.last != nil {
		t.Errorf("all_creators: grpc-status %q, forwarded %v", rec.Header().Get("Grpc-Status"), fc.last != nil)
	}
	mine := grpcWebFrame(&apiv1.ListSessionsRequest{Agent: &apiv1.ResourceReference{Namespace: "kagent", Name: "k8s"}})
	rec = do(h, "POST", path, tok, hdr, mine)
	if rec.Header().Get("Grpc-Status") != "0" || fc.last == nil || string(fc.body) != mine {
		t.Errorf("own chats: grpc-status %q, body forwarded intact %v", rec.Header().Get("Grpc-Status"), string(fc.body) == mine)
	}
}
