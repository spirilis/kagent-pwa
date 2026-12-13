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
}

// Binder binds the controller to a user.
type Binder func(identity.User) (Controller, error)

// Options configure the service. Zero values take the defaults in internal/config.
type Options struct {
	Agent            controller.Ref
	MaxConcurrent    int
	MaxQueuedPerUser int
	RotateAfter      int
	KeepRetired      int
	GCInterval       time.Duration
	Logger           *slog.Logger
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
	user     identity.User
	queue    []*job
	working  bool
	lastSeen time.Time
	chat     string // the current titler chat, once known
	turns    int    // its turns so far
	cleaned  bool   // cleanup has run once for this user since this replica took the lead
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

// Stats is what GET /api/v1/titler/stats shows: counts only.
type Stats struct {
	Leader      bool           `json:"leader"`
	Agent       string         `json:"agent"`
	Queued      int            `json:"queued"`
	Running     int            `json:"running"`
	Users       int            `json:"users"`
	Totals      map[string]int `json:"totals"`
	TitlerChats map[string]int `json:"titlerChats"`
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

	mu      sync.Mutex
	leader  bool
	users   map[string]*userState
	jobs    map[key]*job
	titled  map[key]*list.Element // LRU of the title the server set and the turn it was set for
	lru     *list.List
	running int
	totals  map[string]int
	chats   map[string]int // rotated, deleted
	gc      GCStats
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
	log := opt.Logger
	if log == nil {
		log = slog.Default()
	}
	ctx, stop := context.WithCancel(context.Background())
	return &Service{
		opt: opt, bind: bind, log: log, sem: make(chan struct{}, opt.MaxConcurrent), ctx: ctx, stop: stop,
		users: map[string]*userState{}, jobs: map[key]*job{}, titled: map[key]*list.Element{}, lru: list.New(),
		totals: map[string]int{}, chats: map[string]int{},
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
	st := Stats{Leader: s.leader, Agent: s.opt.Agent.Tenant(), Running: s.running, Users: len(s.users),
		Totals: map[string]int{}, TitlerChats: map[string]int{}, GC: s.gc}
	for _, u := range s.users {
		st.Queued += len(u.queue)
		if u.chat != "" {
			st.TitlerChats["current"]++
		}
	}
	for k, v := range s.totals {
		st.Totals[k] = v
	}
	for k, v := range s.chats {
		st.TitlerChats[k] = v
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
			case !u.working && len(u.queue) == 0 && time.Since(u.lastSeen) > forgetUser:
				delete(s.users, id)
			case !u.working:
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
		if cur := plan(sessions, s.opt.KeepRetired).current; cur != "" {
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

// cleanup deletes the user's titler chats beyond the current one and KeepRetired retired ones, and failed ones.
// Only sessions on the titler agent named ChatName are ever considered.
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
	p := plan(sessions, s.opt.KeepRetired)
	s.mu.Lock()
	if u := s.users[c.ID()]; u != nil && u.chat != "" && slices.Contains(p.remove, u.chat) {
		p.remove = slices.DeleteFunc(p.remove, func(id string) bool { return id == u.chat }) // never the one in use
	}
	s.mu.Unlock()
	deleted, lastErr := 0, ""
	for _, id := range p.remove {
		if err := c.DeleteSession(ctx, id); err != nil {
			lastErr = code4(err)
			continue
		}
		deleted++
	}
	metrics.TitlerChatsDeleted.Add(float64(deleted))
	result := "ok"
	if lastErr != "" {
		result = "error"
	}
	metrics.TitlerGCRuns.WithLabelValues(result).Inc()
	s.mu.Lock()
	s.chats["deleted"] += deleted
	s.gc = GCStats{LastRun: &now, LastError: lastErr}
	s.mu.Unlock()
}

type gcPlan struct {
	current string
	remove  []string
}

// plan picks, among a user's titler chats (sessions on the titler agent named ChatName, not being deleted), the
// newest usable one as current and keeps the next keepRetired usable ones; older and failed ones go. Session
// ids are UUIDv7, so they sort by creation.
func plan(sessions []*apiv1.Session, keepRetired int) gcPlan {
	var mine []*apiv1.Session
	for _, s := range sessions {
		st := s.GetState()
		if s.GetName() == ChatName && st != apiv1.RuntimeState_RUNTIME_STATE_DELETING && st != apiv1.RuntimeState_RUNTIME_STATE_DELETED {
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
