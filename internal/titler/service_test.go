package titler

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/structpb"

	"github.com/spirilis/kagent-pwa/internal/controller"
	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/identity"
)

var (
	titlerRef = controller.Ref{Namespace: "kagent", Name: "titler"}
	k8sRef    = controller.Ref{Namespace: "kagent", Name: "k8s-agent"}
)

// fakeKagent is kagent as the titler sees it: sessions belong to their creator (anyone else gets NotFound), and
// a session refuses a send while a turn is open.
type fakeKagent struct {
	mu       sync.Mutex
	seq      int
	sessions map[string]*fakeSession
	calls    atomic.Int32 // every call that reached "the wire"
	gate     chan struct{} // when set, each titler turn waits for a token
	running  atomic.Int32
	peak     atomic.Int32
	reply    func(prompt string) string
	failSend error
}

type fakeSession struct {
	s     *apiv1.Session
	agent controller.Ref
	owner string
	tasks []*a2apb.Task
	busy  bool
}

func newFake() *fakeKagent {
	return &fakeKagent{sessions: map[string]*fakeSession{}, reply: func(string) string { return `Title: "Pods in kagent"` }}
}

func (f *fakeKagent) add(owner string, agent controller.Ref, name string, state apiv1.RuntimeState, tasks ...*a2apb.Task) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	id := fmt.Sprintf("01a25b00-0000-7000-8000-%012d", f.seq)
	f.sessions[id] = &fakeSession{owner: owner, agent: agent, tasks: tasks, s: &apiv1.Session{Id: id, Name: name, State: state,
		Agent: &apiv1.AgentProvenance{Ref: &apiv1.ResourceReference{Namespace: agent.Namespace, Name: agent.Name}}}}
	return id
}

func (f *fakeKagent) name(id string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sessions[id].s.Name
}

func (f *fakeKagent) live(owner string, agent controller.Ref) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for id, s := range f.sessions {
		if s.owner == owner && s.agent == agent {
			out = append(out, id)
		}
	}
	return out
}

// fakeUser is the fake bound to one user.
type fakeUser struct {
	f  *fakeKagent
	id string
}

var notFound = status.Error(codes.NotFound, "Session not found")

func (u fakeUser) mine(id string) (*fakeSession, error) {
	u.f.calls.Add(1)
	s := u.f.sessions[id]
	if s == nil || s.owner != u.id {
		return nil, notFound
	}
	return s, nil
}

func (u fakeUser) ID() string { return u.id }
func (u fakeUser) GetSession(_ context.Context, id string) (*apiv1.Session, error) {
	u.f.mu.Lock()
	defer u.f.mu.Unlock()
	s, err := u.mine(id)
	if err != nil {
		return nil, err
	}
	return s.s, nil
}
func (u fakeUser) ListSessions(_ context.Context, agent controller.Ref) ([]*apiv1.Session, error) {
	u.f.mu.Lock()
	defer u.f.mu.Unlock()
	u.f.calls.Add(1)
	var out []*apiv1.Session
	for _, s := range u.f.sessions {
		if s.owner == u.id && s.agent == agent {
			out = append(out, s.s)
		}
	}
	return out, nil
}
func (u fakeUser) CreateSession(_ context.Context, agent controller.Ref, name, _ string) (*apiv1.Session, error) {
	u.f.calls.Add(1)
	id := u.f.add(u.id, agent, name, apiv1.RuntimeState_RUNTIME_STATE_READY)
	return &apiv1.Session{Id: id, Name: name}, nil
}
func (u fakeUser) DeleteSession(_ context.Context, id string) error {
	u.f.mu.Lock()
	defer u.f.mu.Unlock()
	if _, err := u.mine(id); err != nil {
		return err
	}
	delete(u.f.sessions, id)
	return nil
}
func (u fakeUser) Rename(_ context.Context, id, name string) error {
	u.f.mu.Lock()
	defer u.f.mu.Unlock()
	s, err := u.mine(id)
	if err != nil {
		return err
	}
	s.s.Name = name
	return nil
}
func (u fakeUser) ListTasks(_ context.Context, _ controller.Ref, chat string, _ bool) ([]*a2apb.Task, error) {
	u.f.mu.Lock()
	defer u.f.mu.Unlock()
	s, err := u.mine(chat)
	if err != nil {
		return nil, err
	}
	return append([]*a2apb.Task(nil), s.tasks...), nil
}
func (u fakeUser) Send(ctx context.Context, _ controller.Ref, chat, msgID, text string) (*a2apb.SendMessageResponse, error) {
	u.f.mu.Lock()
	s, err := u.mine(chat)
	if err == nil && s.busy {
		err = status.Error(codes.FailedPrecondition, "turn active")
	}
	if err == nil && u.f.failSend != nil {
		err = u.f.failSend
	}
	if err != nil {
		u.f.mu.Unlock()
		return nil, err
	}
	s.busy = true
	u.f.mu.Unlock()
	if n := u.f.running.Add(1); n > u.f.peak.Load() {
		u.f.peak.Store(n)
	}
	if u.f.gate != nil {
		select {
		case <-u.f.gate:
		case <-ctx.Done():
		}
	}
	u.f.running.Add(-1)
	t := &a2apb.Task{Id: "t-" + msgID, Status: &a2apb.TaskStatus{State: a2apb.TaskState_TASK_STATE_COMPLETED},
		Artifacts: []*a2apb.Artifact{{Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: u.f.reply(text)}}}}}}
	u.f.mu.Lock()
	s.busy = false
	s.tasks = append(s.tasks, t)
	u.f.mu.Unlock()
	return &a2apb.SendMessageResponse{Payload: &a2apb.SendMessageResponse_Task{Task: t}}, nil
}
func (u fakeUser) SendStream(ctx context.Context, agent controller.Ref, chat, msgID, text string, onFrame func(*a2apb.StreamResponse)) (*a2apb.Task, error) {
	resp, err := u.Send(ctx, agent, chat, msgID, text)
	if err != nil {
		return nil, err
	}
	t := resp.GetTask()
	if onFrame != nil {
		onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_StatusUpdate{
			StatusUpdate: &a2apb.TaskStatusUpdateEvent{
				TaskId: t.GetId(), ContextId: chat,
				Status: &a2apb.TaskStatus{State: a2apb.TaskState_TASK_STATE_WORKING},
			},
		}})
		if strings.Contains(text, "<agent-gen>") {
			callData, _ := structpb.NewStruct(map[string]any{
				"id": "call-1", "name": "WebSearch", "args": map[string]any{"query": "example.com"},
			})
			resData, _ := structpb.NewStruct(map[string]any{
				"id": "call-1", "name": "WebSearch", "response": map[string]any{"results": []any{"https://www.example.com"}},
			})
			callMeta, _ := structpb.NewStruct(map[string]any{a2aPartTypeKey: "function_call"})
			resMeta, _ := structpb.NewStruct(map[string]any{a2aPartTypeKey: "function_response"})
			onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_ArtifactUpdate{
				ArtifactUpdate: &a2apb.TaskArtifactUpdateEvent{
					TaskId: t.GetId(), ContextId: chat,
					Artifact: &a2apb.Artifact{
						ArtifactId: "tool-1",
						Parts:      []*a2apb.Part{{Content: &a2apb.Part_Data{Data: structpb.NewStructValue(callData)}, Metadata: callMeta}},
					},
				},
			}})
			onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_ArtifactUpdate{
				ArtifactUpdate: &a2apb.TaskArtifactUpdateEvent{
					TaskId: t.GetId(), ContextId: chat,
					Artifact: &a2apb.Artifact{
						ArtifactId: "tool-2",
						Parts:      []*a2apb.Part{{Content: &a2apb.Part_Data{Data: structpb.NewStructValue(resData)}, Metadata: resMeta}},
					},
				},
			}})
		}
		reply := ReplyText(t)
		if reply != "" {
			mid := len(reply) / 2
			onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_ArtifactUpdate{
				ArtifactUpdate: &a2apb.TaskArtifactUpdateEvent{
					TaskId: t.GetId(), ContextId: chat, Append: false,
					Artifact: &a2apb.Artifact{ArtifactId: "reply-1", Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: reply[:mid]}}}},
				},
			}})
			onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_ArtifactUpdate{
				ArtifactUpdate: &a2apb.TaskArtifactUpdateEvent{
					TaskId: t.GetId(), ContextId: chat, Append: true,
					Artifact: &a2apb.Artifact{ArtifactId: "reply-1", Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: reply[mid:]}}}},
				},
			}})
		}
		onFrame(&a2apb.StreamResponse{Payload: &a2apb.StreamResponse_StatusUpdate{
			StatusUpdate: &a2apb.TaskStatusUpdateEvent{
				TaskId: t.GetId(), ContextId: chat,
				Status: &a2apb.TaskStatus{State: a2apb.TaskState_TASK_STATE_COMPLETED},
			},
		}})
	}
	return t, nil
}
func (u fakeUser) ListToolServers(context.Context) ([]*apiv1.ToolServer, error) {
	return []*apiv1.ToolServer{{
		Ref:       "kagent/grafana-mcp",
		GroupKind: "RemoteMCPServer.api.kagent.dev",
		DiscoveredTools: []*apiv1.DiscoveredTool{
			{Name: "grafana_query", Description: "Run a PromQL query."},
			{Name: "grafana_list_dashboards", Description: "List dashboards."},
		},
	}}, nil
}
func (u fakeUser) ListHarnesses(context.Context, string) ([]*apiv1.Harness, error) {
	return []*apiv1.Harness{{Ref: &apiv1.ResourceReference{Namespace: "kagent", Name: "k8s-agent"}, Runtime: "kagent"}}, nil
}
func (u fakeUser) ListModelConfigs(context.Context) ([]*apiv1.ModelConfig, error) {
	return []*apiv1.ModelConfig{{Ref: &apiv1.ResourceReference{Namespace: "kagent", Name: "default-model-config"}}}, nil
}
func (u fakeUser) ListEgressPolicies(context.Context, string) ([]*apiv1.EgressPolicy, error) {
	return []*apiv1.EgressPolicy{{Ref: &apiv1.ResourceReference{Namespace: "kagent", Name: "internal-tools"}}}, nil
}
func (u fakeUser) ListAgents(context.Context, string) ([]*apiv1.Agent, error) {
	return []*apiv1.Agent{{Ref: &apiv1.ResourceReference{Namespace: "kagent", Name: "existing-bot"}}}, nil
}

func user(name string) identity.User { return identity.User{Name: "local:" + name, Issuer: "kagent-pwa", Subject: name} }

func newService(t *testing.T, f *fakeKagent, opt Options) *Service {
	t.Helper()
	opt.Agent = titlerRef
	s := New(opt, func(u identity.User) (Controller, error) {
		if u.Subject == "" {
			return nil, controller.ErrNoUser
		}
		return fakeUser{f, u.Subject}, nil
	})
	s.SetLeader(true)
	t.Cleanup(s.Close)
	return s
}

func answered(q string) *a2apb.Task { return turn(q, "an answer") }

// wait polls until cond holds.
func wait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatalf("timed out waiting: %s", what)
}

func TestRequestTitlesAChat(t *testing.T) {
	f := newFake()
	s := newService(t, f, Options{})
	chat := f.add("alice", k8sRef, "", apiv1.RuntimeState_RUNTIME_STATE_SUSPENDED, answered("How are the pods?"))
	r, err := s.Request(context.Background(), user("alice"), chat)
	if err != nil || r.State != StateQueued {
		t.Fatalf("first request = %+v, %v", r, err)
	}
	wait(t, "title", func() bool { return s.Status(user("alice"), []string{chat})[chat].State == StateDone })
	if got := f.name(chat); got != "Pods in kagent" {
		t.Errorf("name = %q", got)
	}
	// The latest turn is titled and the name still the server's: no work.
	if r, err := s.Request(context.Background(), user("alice"), chat); err != nil || r.State != StateCurrent || r.Name != "Pods in kagent" {
		t.Errorf("second request = %+v, %v", r, err)
	}
	// Cleared by hand: titled again.
	_ = fakeUser{f, "alice"}.Rename(context.Background(), chat, "")
	if r, _ := s.Request(context.Background(), user("alice"), chat); r.State != StateQueued {
		t.Errorf("after clearing = %+v", r)
	}
}

func TestUnderwayAndTooMany(t *testing.T) {
	f := newFake()
	f.gate = make(chan struct{})
	s := newService(t, f, Options{MaxQueuedPerUser: 2})
	a := f.add("alice", k8sRef, "", 0, answered("a"))
	b := f.add("alice", k8sRef, "", 0, answered("b"))
	c := f.add("alice", k8sRef, "", 0, answered("c"))
	for _, chat := range []string{a, b} {
		if r, err := s.Request(context.Background(), user("alice"), chat); err != nil || r.State != StateQueued {
			t.Fatalf("queue %s: %+v %v", chat, r, err)
		}
	}
	if r, _ := s.Request(context.Background(), user("alice"), a); r.State != StateUnderway {
		t.Errorf("same chat again = %+v, want underway", r)
	}
	if _, err := s.Request(context.Background(), user("alice"), c); !errors.Is(err, ErrTooMany) {
		t.Errorf("third chat = %v, want ErrTooMany", err)
	}
	close(f.gate)
	wait(t, "both done", func() bool {
		st := s.Status(user("alice"), []string{a, b})
		return st[a].State == StateDone && st[b].State == StateDone
	})
	if r, err := s.Request(context.Background(), user("alice"), c); err != nil || r.State != StateQueued {
		t.Errorf("after the queue drained = %+v %v", r, err)
	}
}

// Separation: another user's chat is a missing chat, whatever the server knows about it.
func TestOtherUsersChatsAreInvisible(t *testing.T) {
	f := newFake()
	f.gate = make(chan struct{})
	s := newService(t, f, Options{MaxQueuedPerUser: 1})
	mine := f.add("alice", k8sRef, "", 0, answered("alice's question"))
	if _, err := s.Request(context.Background(), user("alice"), mine); err != nil {
		t.Fatal(err)
	}
	// Bob, also at his own cap, asks about Alice's chat (queued for her): not found, not underway or too many.
	bobs := f.add("bob", k8sRef, "", 0, answered("bob's question"))
	if _, err := s.Request(context.Background(), user("bob"), bobs); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Request(context.Background(), user("bob"), mine); !errors.Is(err, ErrNotFound) || r.State != "" {
		t.Errorf("bob on alice's chat = %+v %v, want ErrNotFound", r, err)
	}
	if st := s.Status(user("bob"), []string{mine})[mine]; st.State != StateNone || st.Name != "" {
		t.Errorf("bob's status of alice's chat = %+v", st)
	}
	close(f.gate)
	wait(t, "alice done", func() bool { return s.Status(user("alice"), []string{mine})[mine].State == StateDone })
	if st := s.Status(user("bob"), []string{mine})[mine]; st.State != StateNone || st.Name != "" {
		t.Errorf("bob's status of alice's titled chat = %+v", st)
	}
	if r, err := s.Request(context.Background(), user("bob"), mine); !errors.Is(err, ErrNotFound) || r.Name != "" {
		t.Errorf("bob on alice's titled chat = %+v %v", r, err)
	}
}

func TestNoUserNeverReachesTheController(t *testing.T) {
	f := newFake()
	s := newService(t, f, Options{})
	if _, err := s.Request(context.Background(), identity.User{}, "x"); !errors.Is(err, ErrNoUser) {
		t.Errorf("err = %v", err)
	}
	if n := f.calls.Load(); n != 0 {
		t.Errorf("%d calls reached the controller", n)
	}
}

func TestTheTitlersOwnChatsAreNotTitled(t *testing.T) {
	f := newFake()
	s := newService(t, f, Options{})
	own := f.add("alice", titlerRef, ChatName, 0)
	if _, err := s.Request(context.Background(), user("alice"), own); !errors.Is(err, ErrNotTitleable) {
		t.Errorf("err = %v", err)
	}
}

// One turn at a time per user (a titler chat refuses a second); different users run in parallel up to the cap.
func TestConcurrency(t *testing.T) {
	f := newFake()
	f.gate = make(chan struct{})
	s := newService(t, f, Options{MaxConcurrent: 2})
	var chats []struct{ who, id string }
	for _, who := range []string{"alice", "bob", "carol"} {
		for i := range 2 {
			chats = append(chats, struct{ who, id string }{who, f.add(who, k8sRef, "", 0, answered(fmt.Sprint(who, i)))})
		}
	}
	for _, c := range chats {
		if _, err := s.Request(context.Background(), user(c.who), c.id); err != nil {
			t.Fatal(err)
		}
	}
	wait(t, "two running", func() bool { return f.running.Load() == 2 })
	time.Sleep(20 * time.Millisecond)
	if f.running.Load() != 2 || s.Stats().Running != 2 {
		t.Errorf("running = %d (stats %d), want the cap of 2", f.running.Load(), s.Stats().Running)
	}
	close(f.gate)
	wait(t, "all done", func() bool {
		for _, c := range chats {
			if s.Status(user(c.who), []string{c.id})[c.id].State != StateDone {
				return false
			}
		}
		return true
	})
	if f.peak.Load() > 2 {
		t.Errorf("peak %d turns at once, cap 2", f.peak.Load())
	}
	// Each user has exactly one titler chat (their turns never overlapped: a busy chat would have failed one).
	for _, who := range []string{"alice", "bob", "carol"} {
		if n := len(f.live(who, titlerRef)); n != 1 {
			t.Errorf("%s has %d titler chats", who, n)
		}
	}
	if st := s.Stats(); st.Totals["titled"] != 6 {
		t.Errorf("stats = %+v", st)
	}
}

func TestRotationAndCleanup(t *testing.T) {
	f := newFake()
	s := newService(t, f, Options{RotateAfter: 2, KeepRetired: 1})
	// Leftovers: an old titler chat, a failed one, and a session on the titler agent with another name.
	old := f.add("alice", titlerRef, ChatName, 0)
	failed := f.add("alice", titlerRef, ChatName, apiv1.RuntimeState_RUNTIME_STATE_FAILED)
	other := f.add("alice", titlerRef, "something else", 0)
	n := 0
	f.reply = func(string) string { n++; return fmt.Sprintf("Title %d", n) }
	title := func() {
		t.Helper()
		c := f.add("alice", k8sRef, "", 0, answered(fmt.Sprint("q", n)))
		if _, err := s.Request(context.Background(), user("alice"), c); err != nil {
			t.Fatal(err)
		}
		wait(t, "titled", func() bool { return s.Status(user("alice"), []string{c})[c].State == StateDone })
	}
	title() // uses "old" (the newest usable one), and the first cleanup removes the failed chat
	if names := f.live("alice", titlerRef); len(names) != 2 { // old (current) and "other"; the failed one is gone
		t.Errorf("after the first title: %d sessions on the titler agent", len(names))
	}
	if f.sessions[failed] != nil {
		t.Error("the failed titler chat is still there")
	}
	title()  // old reaches 2 turns
	title()  // rotation: a new chat; old is the one retired one kept
	title()  // new chat: 2 turns
	title()  // rotation again: old goes, the second is kept
	if f.sessions[old] != nil {
		t.Error("the oldest titler chat survived two rotations")
	}
	if f.sessions[other] == nil {
		t.Error("cleanup deleted a session not named " + ChatName)
	}
	var titlers int
	for _, id := range f.live("alice", titlerRef) {
		if f.sessions[id].s.Name == ChatName {
			titlers++
		}
	}
	if titlers != 2 {
		t.Errorf("%d titler chats, want current + 1 retired", titlers)
	}
	if st := s.Stats(); st.TitlerChats["rotated"] != 2 || st.TitlerChats["deleted"] < 2 {
		t.Errorf("stats = %+v", st.TitlerChats)
	}
}

func TestFailedTurnAndLosingTheLead(t *testing.T) {
	f := newFake()
	f.failSend = status.Error(codes.Unavailable, "session 01a25b49 of admin@kagent.dev is gone")
	s := newService(t, f, Options{})
	c := f.add("alice", k8sRef, "", 0, answered("q"))
	_, _ = s.Request(context.Background(), user("alice"), c)
	wait(t, "failed", func() bool { return s.Status(user("alice"), []string{c})[c].State == StateFailed })
	if st := s.Status(user("alice"), []string{c})[c]; st.Error != "titler_failed" || strings.Contains(st.Error, "admin") {
		t.Errorf("failure = %+v (a code, never kagent's text)", st)
	}
	s.SetLeader(false)
	if _, err := s.Request(context.Background(), user("alice"), c); !errors.Is(err, ErrNotLeader) {
		t.Errorf("not leader: %v", err)
	}
}

// The lead goes while a job waits for a free slot. The job has left its queue by then, so dropping the queues
// does not reach it; it must not run when the slot frees (the new leader titles from then on).
func TestLeadLostWhileAJobWaitsForASlot(t *testing.T) {
	f := newFake()
	f.gate = make(chan struct{})
	s := newService(t, f, Options{MaxConcurrent: 1})
	a := f.add("alice", k8sRef, "", 0, answered("a"))
	b := f.add("bob", k8sRef, "", 0, answered("b"))
	if _, err := s.Request(context.Background(), user("alice"), a); err != nil {
		t.Fatal(err)
	}
	wait(t, "alice's turn holds the only slot", func() bool { return f.running.Load() == 1 })
	if _, err := s.Request(context.Background(), user("bob"), b); err != nil {
		t.Fatal(err)
	}
	wait(t, "bob's job has left the queue and waits for the slot", func() bool { return s.Stats().Queued == 0 })

	s.SetLeader(false)
	close(f.gate) // alice's turn ends and frees the slot
	wait(t, "bob's job is dropped", func() bool { return s.Status(user("bob"), []string{b})[b].State == StateFailed })
	if st := s.Status(user("bob"), []string{b})[b]; st.Error != "leader_changed" {
		t.Errorf("bob's job = %+v, want leader_changed", st)
	}
	if f.name(b) != "" || len(f.live("bob", titlerRef)) != 0 {
		t.Errorf("bob's chat was titled after the lead was lost: name %q, titler chats %d", f.name(b), len(f.live("bob", titlerRef)))
	}

	// Neither the slot nor bob's worker is left held: with the lead back, his next request runs.
	wait(t, "nothing running", func() bool { return s.Stats().Running == 0 })
	s.SetLeader(true)
	c := f.add("bob", k8sRef, "", 0, answered("c"))
	if _, err := s.Request(context.Background(), user("bob"), c); err != nil {
		t.Fatal(err)
	}
	wait(t, "bob's next chat is titled", func() bool { return s.Status(user("bob"), []string{c})[c].State == StateDone })
}

func TestPlan(t *testing.T) {
	ss := func(specs ...string) []*apiv1.Session {
		var out []*apiv1.Session
		for i, sp := range specs {
			st := apiv1.RuntimeState_RUNTIME_STATE_READY
			name := ChatName
			switch sp {
			case "failed":
				st = apiv1.RuntimeState_RUNTIME_STATE_FAILED
			case "deleting":
				st = apiv1.RuntimeState_RUNTIME_STATE_DELETING
			case "other":
				name = "notes"
			}
			out = append(out, &apiv1.Session{Id: fmt.Sprintf("id-%d", i), Name: name, State: st})
		}
		return out
	}
	p := plan(ss("ok", "ok", "failed", "ok", "other", "deleting"), ChatName, 1)
	if p.current != "id-3" || strings.Join(p.remove, ",") != "id-2,id-0" {
		t.Errorf("plan = %+v", p)
	}
	if p := plan(nil, ChatName, 1); p.current != "" || len(p.remove) != 0 {
		t.Errorf("empty plan = %+v", p)
	}
}
