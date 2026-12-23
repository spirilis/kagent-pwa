// Package titler names chats. The browser asks (Request) when it sees a chat that needs a title; the server
// queues the work, runs it once, and answers status polls (Status).
//
// Each user has their own titler chat on the titler agent, and every call is made as that user (kagent keeps
// sessions, turns and names per owner). A titler chat takes one turn at a time, so each user has one in-memory
// FIFO worked by one goroutine; a global semaphore caps the turns running at once, and a user may have at most
// MaxQueuedPerUser requests queued or running. Nothing is persisted: a restart drops the queues and the browser
// asks again.
//
// Separation between users: jobs and the title cache are keyed by (owner, chat), and Request checks the chat
// as its owner (GetSession) before looking at either, so another user's chat looks exactly like a missing one.
package titler

import (
	"container/list"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/spirilis/kagent-pwa/internal/controller"
	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/metrics"
)

// ChatName is the name of every titler chat. Cleanup deletes only sessions on the titler agent with this name.
const ChatName = "Chat titles"

// Answers to Request.
var (
	ErrNotFound     = errors.New("titler: no such chat") // missing, or another user's
	ErrNotTitleable = errors.New("titler: the titler's own chats are not titled")
	ErrTooMany      = errors.New("titler: too many requests queued")
	ErrUnavailable  = errors.New("titler: the controller is unavailable")
	ErrNotLeader    = errors.New("titler: this replica is not titling")
	ErrNoUser       = controller.ErrNoUser
)

// Job states.
const (
	StateQueued   = "queued"
	StateRunning  = "running"
	StateDone     = "done"
	StateFailed   = "failed"
	StateNone     = "none"
	StateUnderway = "underway" // Request only: a job for the chat is already queued or running
	StateCurrent  = "current"  // Request only: the chat's latest turn already has the server's title
)

// Controller is what the titler needs from kagent, bound to one user (*controller.User).
type Controller interface {
	ID() string
	GetSession(ctx context.Context, id string) (*apiv1.Session, error)
	ListSessions(ctx context.Context, agent controller.Ref) ([]*apiv1.Session, error)
	CreateSession(ctx context.Context, agent controller.Ref, name, requestID string) (*apiv1.Session, error)
	DeleteSession(ctx context.Context, id string) error
	Rename(ctx context.Context, id, name string) error
	ListTasks(ctx context.Context, agent controller.Ref, chat string, history bool) ([]*a2apb.Task, error)
	Send(ctx context.Context, agent controller.Ref, chat, messageID, text string) (*a2apb.SendMessageResponse, error)
	SendStream(ctx context.Context, agent controller.Ref, chat, messageID, text string, onFrame func(*a2apb.StreamResponse)) (*a2apb.Task, error)
	ListToolServers(ctx context.Context) ([]*apiv1.ToolServer, error)
	ListHarnesses(ctx context.Context, namespace string) ([]*apiv1.Harness, error)
	ListModelConfigs(ctx context.Context) ([]*apiv1.ModelConfig, error)
	ListEgressPolicies(ctx context.Context, namespace string) ([]*apiv1.EgressPolicy, error)
	ListAgents(ctx context.Context, namespace string) ([]*apiv1.Agent, error)
}

// Binder binds the controller to a user.
type Binder func(identity.User) (Controller, error)

// Options configure the service. Zero values take the defaults in internal/config.
type Options struct {
	Agent               controller.Ref
	MaxConcurrent       int
	MaxQueuedPerUser    int
	RotateAfter         int
	KeepRetired         int
	GCInterval          time.Duration
	CredentialProviders []string
	ManualSecrets       bool
	MaxGenChatChars     int
	Logger              *slog.Logger
}

const (
	turnTimeout = 3 * time.Minute
	callTimeout = 20 * time.Second
	keepDone    = 10 * time.Minute // finished jobs answer status polls this long
	forgetUser  = 24 * time.Hour   // a user's identity is kept for cleanup this long after their last request
	titledCap   = 5000
)

type key struct{ owner, chat string }

type job struct {
	key
	agent    controller.Ref // the chat's agent
	state    string
	name     string
	code     string // why it failed, as a code (never kagent's message, which can carry ids)
	finished time.Time
}

type userState struct {
	user       identity.User
	queue      []*job
	working    bool
	genWorking bool
	lastSeen   time.Time
	chat       string // the current titler chat, once known
	turns      int    // its turns so far
	genChat    string // the current agent generator chat, once known
	genTurns   int    // its turns so far
	genChars   int    // approximate prompt+reply chars in genChat
	cleaned    bool   // cleanup has run once for this user since this replica took the lead
}

// Result answers Request.
type Result struct {
	State string // queued, underway or current
	Name  string // current only
}

// Stat is one chat's state for Status.
type Stat struct {
	State string `json:"state"`
	Name  string `json:"name,omitempty"`
	Error string `json:"error,omitempty"`
}

// GenStats is the AI agent generator slice of Stats.
type GenStats struct {
	Running int            `json:"running"`
	Totals  map[string]int `json:"totals"`
	Chats   map[string]int `json:"chats"`
}

// Stats is what GET /api/v1/titler/stats shows: counts only.
type Stats struct {
	Leader      bool           `json:"leader"`
	Agent       string         `json:"agent"`
	Queued      int            `json:"queued"`
	Running     int            `json:"running"`
	Users       int            `json:"users"`
	Totals      map[string]int `json:"totals"`
	TitlerChats map[string]int `json:"titlerChats"`
	Generator   GenStats       `json:"generator"`
	GC          GCStats        `json:"gc"`
}

// GCStats is the last cleanup.
type GCStats struct {
	LastRun   *time.Time `json:"lastRun,omitempty"`
	LastError string     `json:"lastError,omitempty"`
}

// Service titles chats.
type Service struct {
	opt  Options
	bind Binder
	log  *slog.Logger
	sem  chan struct{}
	ctx  context.Context
	stop context.CancelFunc

	mu         sync.Mutex
	leader     bool
	users      map[string]*userState
	jobs       map[key]*job
	titled     map[key]*list.Element // LRU of the title the server set and the turn it was set for
	lru        *list.List
	running    int
	genRunning int
	totals     map[string]int
	chats      map[string]int // rotated, deleted
	genTotals  map[string]int
	genChats   map[string]int // rotated, deleted
	gc         GCStats
}

type titledEntry struct {
	key
	task, name string
}

// New makes the service; it titles nothing until SetLeader(true).
func New(opt Options, bind Binder) *Service {
	if opt.MaxConcurrent < 1 {
		opt.MaxConcurrent = 10
	}
	if opt.MaxQueuedPerUser < 1 {
		opt.MaxQueuedPerUser = 5
	}
	if opt.RotateAfter < 1 {
		opt.RotateAfter = 10
	}
	if opt.GCInterval <= 0 {
		opt.GCInterval = 10 * time.Minute
	}
	if opt.MaxGenChatChars < 1 {
		opt.MaxGenChatChars = defaultMaxGenChatChars
	}
	log := opt.Logger
	if log == nil {
		log = slog.Default()
	}
	ctx, stop := context.WithCancel(context.Background())
	return &Service{
		opt: opt, bind: bind, log: log, sem: make(chan struct{}, opt.MaxConcurrent), ctx: ctx, stop: stop,
		users: map[string]*userState{}, jobs: map[key]*job{}, titled: map[key]*list.Element{}, lru: list.New(),
		totals: map[string]int{}, chats: map[string]int{},
		genTotals: map[string]int{}, genChats: map[string]int{},
	}
}

// Agent is the titler agent.
func (s *Service) Agent() controller.Ref { return s.opt.Agent }

// Close stops the workers and the cleanup loop.
func (s *Service) Close() { s.stop() }

// Leader reports whether this replica titles.
func (s *Service) Leader() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.leader
}

// SetLeader turns titling on or off. Losing the lead drops the queues (the new leader gets the requests again
// from the browsers); turns already running finish.
func (s *Service) SetLeader(on bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.leader == on {
		return
	}
	s.leader = on
	if on {
		metrics.Leader.Set(1)
		return
	}
	metrics.Leader.Set(0)
	for _, u := range s.users {
		for _, j := range u.queue {
			s.finishLocked(j, StateFailed, "", "leader_changed")
			metrics.TitlerJobs.WithLabelValues("dropped").Inc()
		}
		u.queue = nil
	}
	s.publishQueuesLocked()
}

// Request asks for chat to be titled for user. The chat is checked as its owner before anything else, so a chat
// that is not theirs is ErrNotFound whatever the server knows about it.
func (s *Service) Request(ctx context.Context, user identity.User, chat string) (Result, error) {
	if !s.Leader() {
		return Result{}, ErrNotLeader
	}
	c, err := s.bind(user)
	if err != nil {
		return Result{}, err
	}
	cctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	sess, err := c.GetSession(cctx, chat)
	if err != nil {
		return Result{}, callErr(err)
	}
	ref := controller.Ref{Namespace: sess.GetAgent().GetRef().GetNamespace(), Name: sess.GetAgent().GetRef().GetName()}
	if ref == s.opt.Agent {
		return Result{}, ErrNotTitleable
	}
	k := key{c.ID(), sess.GetId()}

	s.mu.Lock()
	if j := s.jobs[k]; j != nil && (j.state == StateQueued || j.state == StateRunning) {
		s.mu.Unlock()
		return Result{State: StateUnderway}, nil
	}
	t := s.titledLocked(k)
	s.mu.Unlock()

	// Already titled by the server for its latest turn, and the name is still that title (not cleared or typed
	// over): nothing to do. The latest turn comes from the store, which does not wake the chat's runtime.
	if t != nil && sess.GetName() != "" && sess.GetName() == t.name {
		tasks, err := c.ListTasks(cctx, ref, k.chat, false)
		if err != nil {
			return Result{}, callErr(err)
		}
		if len(tasks) > 0 && tasks[len(tasks)-1].GetId() == t.task {
			return Result{State: StateCurrent, Name: t.name}, nil
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.leader {
		return Result{}, ErrNotLeader
	}
	if j := s.jobs[k]; j != nil && (j.state == StateQueued || j.state == StateRunning) {
		return Result{State: StateUnderway}, nil // another request got here meanwhile
	}
	u := s.users[k.owner]
	if u == nil {
		u = &userState{}
		s.users[k.owner] = u
	}
	u.user, u.lastSeen = user, time.Now()
	if s.outstandingLocked(k.owner) >= s.opt.MaxQueuedPerUser {
		return Result{}, ErrTooMany
	}
	j := &job{key: k, agent: ref, state: StateQueued}
	s.jobs[k] = j
	u.queue = append(u.queue, j)
	s.publishQueuesLocked()
	if !u.working {
		u.working = true
		go s.work(k.owner)
	}
	return Result{State: StateQueued}, nil
}

// Status is the state of each of chats' jobs for user: only jobs keyed by that user's own id; anything else,
// another user's chat included, is none.
func (s *Service) Status(user identity.User, chats []string) map[string]Stat {
	out := make(map[string]Stat, len(chats))
	ownerID := ""
	if c, err := s.bind(user); err == nil {
		ownerID = c.ID()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.expireLocked()
	for _, chat := range chats {
		j := s.jobs[key{ownerID, chat}]
		if j == nil || ownerID == "" {
			out[chat] = Stat{State: StateNone}
			continue
		}
		out[chat] = Stat{State: j.state, Name: j.name, Error: j.code}
	}
	return out
}

// Stats are counts for the stats route.
func (s *Service) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := Stats{
		Leader: s.leader, Agent: s.opt.Agent.Tenant(), Running: s.running, Users: len(s.users),
		Totals: map[string]int{}, TitlerChats: map[string]int{},
		Generator: GenStats{Running: s.genRunning, Totals: map[string]int{}, Chats: map[string]int{}},
		GC:        s.gc,
	}
	for _, u := range s.users {
		st.Queued += len(u.queue)
		if u.chat != "" {
			st.TitlerChats["current"]++
		}
		if u.genChat != "" {
			st.Generator.Chats["current"]++
		}
	}
	for k, v := range s.totals {
		st.Totals[k] = v
	}
	for k, v := range s.chats {
		st.TitlerChats[k] = v
	}
	for k, v := range s.genTotals {
		st.Generator.Totals[k] = v
	}
	for k, v := range s.genChats {
		st.Generator.Chats[k] = v
	}
	return st
}

// Run is the cleanup loop: every GCInterval while leader, each known user's titler chats are cleaned up, and
// users idle for a day are forgotten. It returns when ctx ends or Close is called.
func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(s.opt.GCInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.ctx.Done():
			return
		case <-t.C:
		}
		if !s.Leader() {
			continue
		}
		s.mu.Lock()
		s.expireLocked()
		var todo []identity.User
		for id, u := range s.users {
			switch {
			case !u.working && !u.genWorking && len(u.queue) == 0 && time.Since(u.lastSeen) > forgetUser:
				delete(s.users, id)
			case !u.working && !u.genWorking:
				todo = append(todo, u.user)
			}
		}
		s.mu.Unlock()
		for _, u := range todo {
			if c, err := s.bind(u); err == nil {
				s.cleanup(c)
			}
		}
	}
}

// work runs owner's queue until it is empty.
func (s *Service) work(owner string) {
	for {
		s.mu.Lock()
		u := s.users[owner]
		if u == nil || len(u.queue) == 0 || !s.leader {
			if u != nil {
				u.working = false
			}
			s.mu.Unlock()
			return
		}
		j := u.queue[0]
		u.queue = u.queue[1:]
		user := u.user
		s.publishQueuesLocked()
		s.mu.Unlock()

		select {
		case s.sem <- struct{}{}:
		case <-s.ctx.Done():
			return
		}
		s.mu.Lock()
		if !s.leader {
			// The lead went while this job waited for a slot. It had left the queue already, so SetLeader did
			// not drop it; running it now would title beside the new leader.
			s.finishLocked(j, StateFailed, "", "leader_changed")
			metrics.TitlerJobs.WithLabelValues("dropped").Inc()
			s.mu.Unlock()
			<-s.sem
			continue // the top of the loop ends this worker
		}
		j.state = StateRunning
		s.running++
		metrics.TitlerRunning.Set(float64(s.running))
		s.mu.Unlock()

		start := time.Now()
		state, name, code, outcome := s.run(user, j)
		metrics.TitlerJobDuration.Observe(time.Since(start).Seconds())
		metrics.TitlerJobs.WithLabelValues(outcome).Inc()
		<-s.sem

		s.mu.Lock()
		s.running--
		metrics.TitlerRunning.Set(float64(s.running))
		s.finishLocked(j, state, name, code)
		s.totals[outcome]++
		s.mu.Unlock()
	}
}

// run titles one chat, as its owner. Returns the job's final state, the name, a failure code and the outcome
// for metrics.
func (s *Service) run(user identity.User, j *job) (state, name, code, outcome string) {
	c, err := s.bind(user)
	if err != nil {
		return StateFailed, "", "no_user", "failed"
	}
	ctx, cancel := context.WithTimeout(s.ctx, turnTimeout)
	defer cancel()
	sess, err := c.GetSession(ctx, j.chat)
	if err != nil {
		return StateFailed, "", code4(err), "failed"
	}
	current := sess.GetName()
	tasks, err := c.ListTasks(ctx, j.agent, j.chat, true)
	if err != nil {
		return StateFailed, "", code4(err), "failed"
	}
	latest := ""
	if len(tasks) > 0 {
		latest = tasks[len(tasks)-1].GetId()
	}
	prompt, ok := Prompt(Transcript(tasks))
	if !ok {
		return StateDone, current, "", "unchanged" // the agent has not answered yet: nothing to title
	}
	reply, err := s.ask(ctx, c, prompt)
	if err != nil {
		s.log.Warn("titler turn", "err", err)
		return StateFailed, "", "titler_failed", "failed"
	}
	name = CleanTitle(reply)
	if name == "" {
		return StateFailed, "", "empty_title", "failed"
	}
	if name != current {
		if err := c.Rename(ctx, j.chat, name); err != nil {
			return StateFailed, "", code4(err), "failed"
		}
		outcome = "titled"
	} else {
		outcome = "unchanged"
	}
	s.mu.Lock()
	s.rememberLocked(j.key, latest, name)
	s.mu.Unlock()
	return StateDone, name, "", outcome
}

// ask runs one turn in the user's titler chat and returns the reply's text.
func (s *Service) ask(ctx context.Context, c Controller, prompt string) (string, error) {
	chat, err := s.titlerChat(ctx, c)
	if err != nil {
		return "", err
	}
	resp, err := c.Send(ctx, s.opt.Agent, chat, newID(), prompt)
	s.mu.Lock()
	if u := s.users[c.ID()]; u != nil && u.chat == chat {
		if err != nil {
			u.chat = "" // gone, failed or busy elsewhere: look again next time
		} else {
			u.turns++
		}
	}
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	if t := resp.GetTask(); t != nil {
		switch t.GetStatus().GetState() {
		case a2apb.TaskState_TASK_STATE_COMPLETED:
			return ReplyText(t), nil
		default:
			return "", fmt.Errorf("the titler's turn ended %s", t.GetStatus().GetState())
		}
	}
	if m := resp.GetMessage(); m != nil {
		return partsText(m.GetParts()), nil
	}
	return "", errors.New("the titler sent no reply")
}

// titlerChat is the user's current titler chat: the one in hand, else the newest live one named ChatName; a new
// one once it holds RotateAfter turns (the old one is retired and cleanup runs).
func (s *Service) titlerChat(ctx context.Context, c Controller) (string, error) {
	owner := c.ID()
	s.mu.Lock()
	u := s.users[owner]
	chat, turns := u.chat, u.turns
	s.mu.Unlock()
	if chat == "" {
		sessions, err := c.ListSessions(ctx, s.opt.Agent)
		if err != nil {
			return "", err
		}
		if cur := plan(sessions, ChatName, s.opt.KeepRetired).current; cur != "" {
			tasks, err := c.ListTasks(ctx, s.opt.Agent, cur, false)
			if err != nil {
				return "", err
			}
			chat, turns = cur, len(tasks)
		}
	}
	rotated, first := false, false
	if chat == "" || turns >= s.opt.RotateAfter {
		sess, err := c.CreateSession(ctx, s.opt.Agent, ChatName, newID())
		if err != nil {
			return "", err
		}
		rotated = chat != ""
		chat, turns = sess.GetId(), 0
	}
	s.mu.Lock()
	u.chat, u.turns = chat, turns
	if rotated {
		s.chats["rotated"]++
		metrics.TitlerChatsRotated.Inc()
	}
	first, u.cleaned = !u.cleaned, true
	s.mu.Unlock()
	if rotated || first { // first: leftovers from before (the browser-era titler kept its own)
		s.cleanup(c)
	}
	return chat, nil
}

// GenerateAgent drafts or refines an Agent setup (with EgressPolicy and RemoteMCPServers) using the user's
// separate "Agent generator" chat on the titler agent, sharing MaxConcurrent and GC/rotation with titling.
func (s *Service) GenerateAgent(ctx context.Context, user identity.User, req GenerateRequest) (GenerateResult, error) {
	return s.GenerateAgentStream(ctx, user, req, nil)
}

// GenerateAgentStream is GenerateAgent with live progress events emitted to onEvent (when non-nil).
// Pre-flight checks (leader, user binding, per-user busy) return before any event is emitted so HTTP
// handlers can still return proper JSON problem status codes.
func (s *Service) GenerateAgentStream(ctx context.Context, user identity.User, req GenerateRequest, onEvent func(GenEvent)) (GenerateResult, error) {
	if !s.Leader() {
		return GenerateResult{}, ErrNotLeader
	}
	c, err := s.bind(user)
	if err != nil {
		return GenerateResult{}, err
	}
	owner := c.ID()
	s.mu.Lock()
	if !s.leader {
		s.mu.Unlock()
		return GenerateResult{}, ErrNotLeader
	}
	u := s.users[owner]
	if u == nil {
		u = &userState{}
		s.users[owner] = u
	}
	u.user, u.lastSeen = user, time.Now()
	if u.genWorking {
		s.mu.Unlock()
		return GenerateResult{}, ErrGenBusy
	}
	u.genWorking = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		u.genWorking = false
		s.mu.Unlock()
	}()

	emit := func(ev GenEvent) {
		if onEvent != nil {
			onEvent(ev)
		}
	}

	select {
	case s.sem <- struct{}{}:
	default:
		emit(GenEvent{Type: "status", Phase: "queued", Message: "Waiting for a free slot…"})
		select {
		case s.sem <- struct{}{}:
		case <-ctx.Done():
			return GenerateResult{}, ctx.Err()
		case <-s.ctx.Done():
			return GenerateResult{}, ErrNotLeader
		}
	}
	s.mu.Lock()
	if !s.leader {
		s.mu.Unlock()
		<-s.sem
		return GenerateResult{}, ErrNotLeader
	}
	s.genRunning++
	metrics.AgentGenRunning.Set(float64(s.genRunning))
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.genRunning--
		metrics.AgentGenRunning.Set(float64(s.genRunning))
		s.mu.Unlock()
		<-s.sem
	}()

	start := time.Now()
	tctx, cancel := context.WithTimeout(ctx, turnTimeout)
	defer cancel()
	stopCancel := context.AfterFunc(s.ctx, cancel)
	defer stopCancel()

	res, err := s.runGen(tctx, c, req, emit)
	metrics.AgentGenDuration.Observe(time.Since(start).Seconds())
	s.mu.Lock()
	if err != nil {
		s.genTotals["failed"]++
	} else {
		s.genTotals["ok"]++
	}
	s.mu.Unlock()
	return res, err
}

func (s *Service) runGen(ctx context.Context, c Controller, req GenerateRequest, emit func(GenEvent)) (GenerateResult, error) {
	emit(GenEvent{Type: "prompt", Text: cut(strings.TrimSpace(req.Prompt), maxPromptChars)})
	emit(GenEvent{Type: "status", Phase: "inventory", Message: "Reading cluster inventory…"})
	inv, err := s.loadInventory(ctx, c)
	if err != nil {
		return GenerateResult{}, err
	}
	prompt := BuildAgentGenPrompt(req, inv)
	reply, err := s.askGen(ctx, c, prompt, emit)
	if err != nil {
		s.log.Warn("agent generator turn", "err", err)
		return GenerateResult{}, err
	}
	draft, warnings, err := ParseAgentDraft(reply, inv)
	if err != nil {
		return GenerateResult{}, err
	}
	return GenerateResult{Draft: *draft, Warnings: warnings}, nil
}

func (s *Service) loadInventory(ctx context.Context, c Controller) (Inventory, error) {
	ns := s.opt.Agent.Namespace
	inv := Inventory{
		Namespace:           ns,
		CredentialProviders: s.opt.CredentialProviders,
		ManualSecrets:       s.opt.ManualSecrets,
	}
	harnesses, err := c.ListHarnesses(ctx, ns)
	if err != nil {
		return inv, err
	}
	for _, h := range harnesses {
		if h.GetRef().GetNamespace() == ns && h.GetRef().GetName() != "" {
			inv.Harnesses = append(inv.Harnesses, HarnessInfo{Name: h.GetRef().GetName(), Runtime: h.GetRuntime()})
		}
	}
	models, err := c.ListModelConfigs(ctx)
	if err != nil {
		return inv, err
	}
	for _, m := range models {
		if m.GetRef().GetNamespace() == ns && m.GetRef().GetName() != "" {
			inv.ModelConfigs = append(inv.ModelConfigs, m.GetRef().GetName())
		}
	}
	servers, err := c.ListToolServers(ctx)
	if err != nil {
		return inv, err
	}
	prefix := ns + "/"
	for _, ts := range servers {
		if !strings.HasPrefix(ts.GetRef(), prefix) {
			continue
		}
		if !strings.HasPrefix(ts.GetGroupKind(), "RemoteMCPServer") {
			continue
		}
		info := ToolServerInfo{Name: strings.TrimPrefix(ts.GetRef(), prefix)}
		for _, t := range ts.GetDiscoveredTools() {
			info.Tools = append(info.Tools, ToolInfo{Name: t.GetName(), Description: t.GetDescription()})
		}
		inv.ToolServers = append(inv.ToolServers, info)
	}
	policies, err := c.ListEgressPolicies(ctx, ns)
	if err != nil {
		return inv, err
	}
	for _, p := range policies {
		if p.GetRef().GetNamespace() != ns || p.GetRef().GetName() == "" {
			continue
		}
		pi := EgressPolicyInfo{Name: p.GetRef().GetName()}
		if spec, ok := p.GetResource().GetValue().AsMap()["spec"].(map[string]any); ok {
			if dests, ok := spec["destinations"].([]any); ok {
				for _, d := range dests {
					if dm, ok := d.(map[string]any); ok {
						if o, ok := dm["origin"].(string); ok && o != "" {
							pi.Origins = append(pi.Origins, o)
						}
					}
				}
			}
		}
		inv.EgressPolicies = append(inv.EgressPolicies, pi)
	}
	agents, err := c.ListAgents(ctx, ns)
	if err != nil {
		return inv, err
	}
	for _, a := range agents {
		if a.GetRef().GetNamespace() == ns && a.GetRef().GetName() != "" {
			inv.Agents = append(inv.Agents, a.GetRef().GetName())
		}
	}
	slices.SortFunc(inv.Harnesses, func(a, b HarnessInfo) int { return compare(a.Name, b.Name) })
	slices.Sort(inv.ModelConfigs)
	slices.SortFunc(inv.ToolServers, func(a, b ToolServerInfo) int { return compare(a.Name, b.Name) })
	slices.SortFunc(inv.EgressPolicies, func(a, b EgressPolicyInfo) int { return compare(a.Name, b.Name) })
	slices.Sort(inv.Agents)
	return inv, nil
}

func (s *Service) askGen(ctx context.Context, c Controller, prompt string, emit func(GenEvent)) (string, error) {
	chat, err := s.genChat(ctx, c)
	if err != nil {
		return "", err
	}
	emit(GenEvent{Type: "session", Chat: chat, Phase: "session", Message: "Starting generator turn…"})
	var msgReply string
	task, err := c.SendStream(ctx, s.opt.Agent, chat, newID(), prompt, func(resp *a2apb.StreamResponse) {
		if m := resp.GetMessage(); m != nil {
			if t := partsText(m.GetParts()); t != "" {
				msgReply = t
				emit(GenEvent{Type: "text", ArtifactID: "msg", Text: t, Append: false})
			}
		}
		for _, ev := range eventsFromA2AFrame(resp) {
			emit(ev)
		}
	})
	var reply string
	if err == nil {
		if task != nil {
			switch task.GetStatus().GetState() {
			case a2apb.TaskState_TASK_STATE_COMPLETED:
				reply = ReplyText(task)
			default:
				err = fmt.Errorf("the generator's turn ended %s", task.GetStatus().GetState())
			}
		} else if msgReply != "" {
			reply = msgReply
		} else {
			err = errors.New("the generator sent no reply")
		}
	}
	s.mu.Lock()
	if u := s.users[c.ID()]; u != nil && u.genChat == chat {
		if err != nil {
			u.genChat, u.genTurns, u.genChars = "", 0, 0
		} else {
			u.genTurns++
			u.genChars += runeLen(prompt) + runeLen(reply)
		}
	}
	s.mu.Unlock()
	if err != nil {
		return "", err
	}
	return reply, nil
}

func (s *Service) genChat(ctx context.Context, c Controller) (string, error) {
	owner := c.ID()
	s.mu.Lock()
	u := s.users[owner]
	chat, turns, chars := u.genChat, u.genTurns, u.genChars
	s.mu.Unlock()
	if chat == "" {
		sessions, err := c.ListSessions(ctx, s.opt.Agent)
		if err != nil {
			return "", err
		}
		if cur := plan(sessions, GenChatName, s.opt.KeepRetired).current; cur != "" {
			tasks, err := c.ListTasks(ctx, s.opt.Agent, cur, false)
			if err != nil {
				return "", err
			}
			chat, turns = cur, len(tasks)
			chars = turns * resumeCharsPerTurn
		}
	}
	rotated, first := false, false
	if chat == "" || turns >= s.opt.RotateAfter || chars >= s.opt.MaxGenChatChars {
		sess, err := c.CreateSession(ctx, s.opt.Agent, GenChatName, newID())
		if err != nil {
			return "", err
		}
		rotated = chat != ""
		chat, turns, chars = sess.GetId(), 0, 0
	}
	s.mu.Lock()
	u.genChat, u.genTurns, u.genChars = chat, turns, chars
	if rotated {
		s.genChats["rotated"]++
		metrics.AgentGenChatsRotated.Inc()
	}
	first, u.cleaned = !u.cleaned, true
	s.mu.Unlock()
	if rotated || first {
		s.cleanup(c)
	}
	return chat, nil
}

// cleanup deletes the user's titler and generator chats beyond each current one and KeepRetired retired ones,
// and failed ones. Only sessions on the titler agent named ChatName or GenChatName are ever considered.
func (s *Service) cleanup(c Controller) {
	ctx, cancel := context.WithTimeout(s.ctx, time.Minute)
	defer cancel()
	sessions, err := c.ListSessions(ctx, s.opt.Agent)
	now := time.Now()
	if err != nil {
		metrics.TitlerGCRuns.WithLabelValues("error").Inc()
		s.mu.Lock()
		s.gc = GCStats{LastRun: &now, LastError: code4(err)}
		s.mu.Unlock()
		return
	}
	pTitle := plan(sessions, ChatName, s.opt.KeepRetired)
	pGen := plan(sessions, GenChatName, s.opt.KeepRetired)
	s.mu.Lock()
	if u := s.users[c.ID()]; u != nil {
		if u.chat != "" && slices.Contains(pTitle.remove, u.chat) {
			pTitle.remove = slices.DeleteFunc(pTitle.remove, func(id string) bool { return id == u.chat })
		}
		if u.genChat != "" && slices.Contains(pGen.remove, u.genChat) {
			pGen.remove = slices.DeleteFunc(pGen.remove, func(id string) bool { return id == u.genChat })
		}
	}
	s.mu.Unlock()
	delTitle, delGen, lastErr := 0, 0, ""
	for _, id := range pTitle.remove {
		if err := c.DeleteSession(ctx, id); err != nil {
			lastErr = code4(err)
			continue
		}
		delTitle++
	}
	for _, id := range pGen.remove {
		if err := c.DeleteSession(ctx, id); err != nil {
			lastErr = code4(err)
			continue
		}
		delGen++
	}
	metrics.TitlerChatsDeleted.Add(float64(delTitle))
	metrics.AgentGenChatsDeleted.Add(float64(delGen))
	result := "ok"
	if lastErr != "" {
		result = "error"
	}
	metrics.TitlerGCRuns.WithLabelValues(result).Inc()
	s.mu.Lock()
	s.chats["deleted"] += delTitle
	s.genChats["deleted"] += delGen
	s.gc = GCStats{LastRun: &now, LastError: lastErr}
	s.mu.Unlock()
}

type gcPlan struct {
	current string
	remove  []string
}

// plan picks, among a user's managed chats named chatName (sessions on the titler agent, not being deleted),
// the newest usable one as current and keeps the next keepRetired usable ones; older and failed ones go.
// Session ids are UUIDv7, so they sort by creation.
func plan(sessions []*apiv1.Session, chatName string, keepRetired int) gcPlan {
	var mine []*apiv1.Session
	for _, s := range sessions {
		st := s.GetState()
		if s.GetName() == chatName && st != apiv1.RuntimeState_RUNTIME_STATE_DELETING && st != apiv1.RuntimeState_RUNTIME_STATE_DELETED {
			mine = append(mine, s)
		}
	}
	slices.SortFunc(mine, func(a, b *apiv1.Session) int { return -compare(a.GetId(), b.GetId()) })
	var p gcPlan
	kept := 0
	for _, s := range mine {
		if s.GetState() != apiv1.RuntimeState_RUNTIME_STATE_FAILED && kept < 1+keepRetired {
			if kept == 0 {
				p.current = s.GetId()
			}
			kept++
			continue
		}
		p.remove = append(p.remove, s.GetId())
	}
	return p
}

func compare(a, b string) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

// outstandingLocked counts owner's queued and running jobs.
func (s *Service) outstandingLocked(owner string) int {
	n := 0
	for k, j := range s.jobs {
		if k.owner == owner && (j.state == StateQueued || j.state == StateRunning) {
			n++
		}
	}
	return n
}

func (s *Service) finishLocked(j *job, state, name, code string) {
	j.state, j.name, j.code, j.finished = state, name, code, time.Now()
}

// expireLocked forgets finished jobs older than keepDone.
func (s *Service) expireLocked() {
	for k, j := range s.jobs {
		if (j.state == StateDone || j.state == StateFailed) && time.Since(j.finished) > keepDone {
			delete(s.jobs, k)
		}
	}
}

// publishQueuesLocked sets the queue gauges: one series per user with a non-empty queue.
func (s *Service) publishQueuesLocked() {
	total := 0
	for id, u := range s.users {
		if n := len(u.queue); n > 0 {
			metrics.TitlerQueueDepth.WithLabelValues(id).Set(float64(n))
			total += n
		} else {
			metrics.TitlerQueueDepth.DeleteLabelValues(id)
		}
	}
	metrics.TitlerQueued.Set(float64(total))
}

func (s *Service) titledLocked(k key) *titledEntry {
	if e := s.titled[k]; e != nil {
		s.lru.MoveToFront(e)
		return e.Value.(*titledEntry)
	}
	return nil
}

func (s *Service) rememberLocked(k key, task, name string) {
	if e := s.titled[k]; e != nil {
		e.Value = &titledEntry{k, task, name}
		s.lru.MoveToFront(e)
		return
	}
	s.titled[k] = s.lru.PushFront(&titledEntry{k, task, name})
	for s.lru.Len() > titledCap {
		old := s.lru.Back()
		s.lru.Remove(old)
		delete(s.titled, old.Value.(*titledEntry).key)
	}
}

// callErr maps a controller error on the request path.
func callErr(err error) error {
	if errors.Is(err, controller.ErrNoUser) {
		return ErrNoUser
	}
	switch status.Code(err) {
	case codes.NotFound, codes.PermissionDenied, codes.InvalidArgument:
		return ErrNotFound
	}
	return ErrUnavailable
}

// code4 is a failure code for a controller error: never its message, which can carry session or user ids.
func code4(err error) string {
	switch status.Code(err) {
	case codes.NotFound, codes.PermissionDenied:
		return "not_found"
	case codes.FailedPrecondition:
		return "titler_busy"
	case codes.DeadlineExceeded:
		return "timeout"
	case codes.Unavailable:
		return "controller_unavailable"
	}
	return "controller_error"
}

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
