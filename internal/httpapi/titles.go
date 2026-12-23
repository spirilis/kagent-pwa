package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/titler"
)

// Titler is the title and agent generator service (*titler.Service).
type Titler interface {
	Request(ctx context.Context, user identity.User, chat string) (titler.Result, error)
	Status(user identity.User, chats []string) map[string]titler.Stat
	Stats() titler.Stats
	GenerateAgent(ctx context.Context, user identity.User, req titler.GenerateRequest) (titler.GenerateResult, error)
	GenerateAgentStream(ctx context.Context, user identity.User, req titler.GenerateRequest, onEvent func(titler.GenEvent)) (titler.GenerateResult, error)
}

// LeaderInfo says which replica works titles (*leader.Elector). nil: this one.
type LeaderInfo interface {
	Leader() (self bool, ip string)
}

// forwardedHeader marks a title request a non-leader passed on, so it is never passed on again.
const forwardedHeader = "X-Kagent-Pwa-Forwarded"

// maxStatusChats bounds GET /api/v1/titles.
const maxStatusChats = 20

var chatID = regexp.MustCompile(`^[0-9A-Za-z-]{1,64}$`)

// titleRoute wraps a title handler: titling off is 503; on a replica that does not lead, the request goes to the
// leader as it came (its own Authorization header; the leader authenticates it again), once.
func titleRoute(h func(*Server, http.ResponseWriter, *http.Request)) func(*Server, http.ResponseWriter, *http.Request) {
	return leaderRoute(false, h)
}

func genRoute(h func(*Server, http.ResponseWriter, *http.Request)) func(*Server, http.ResponseWriter, *http.Request) {
	return leaderRoute(true, h)
}

func leaderRoute(forGen bool, h func(*Server, http.ResponseWriter, *http.Request)) func(*Server, http.ResponseWriter, *http.Request) {
	return func(s *Server, w http.ResponseWriter, r *http.Request) {
		if s.Titler == nil {
			if forGen {
				problem(w, http.StatusServiceUnavailable, "generator_off", "agent generation is not configured (requires titler.agent)")
			} else {
				problem(w, http.StatusServiceUnavailable, "titling_off", "chat titling is not configured")
			}
			return
		}
		if s.TitleLeader != nil {
			if self, ip := s.TitleLeader.Leader(); !self {
				s.forwardToLeader(w, r, ip, forGen)
				return
			}
		}
		h(s, w, r)
	}
}

func (s *Server) forwardToLeader(w http.ResponseWriter, r *http.Request, ip string, forGen bool) {
	// The counter is of action requests (the POST), here as on the leader: the status poll every browser runs
	// every couple of seconds is not one.
	count := func(result string) {
		if r.Method != http.MethodPost {
			return
		}
		if forGen {
			metrics.AgentGenRequests.WithLabelValues(result).Inc()
		} else {
			metrics.TitlerRequests.WithLabelValues(result).Inc()
		}
	}
	if ip == "" || r.Header.Get(forwardedHeader) != "" || s.ForwardPort == "" {
		count("no_leader")
		w.Header().Set("Retry-After", "2")
		problem(w, http.StatusServiceUnavailable, "no_leader", "no replica is titling chats right now")
		return
	}
	count("forwarded")
	target := &url.URL{Scheme: "http", Host: net.JoinHostPort(ip, s.ForwardPort)}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = target.Host
			pr.Out.Header.Set(forwardedHeader, "1")
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			s.log().Warn("forward helper request", "err", err, "generator", forGen)
			w.Header().Set("Retry-After", "2")
			problem(w, http.StatusServiceUnavailable, "no_leader", "the titling replica could not be reached")
		},
	}
	if forGen {
		rp.FlushInterval = -1
	}
	rp.ServeHTTP(w, r)
}

const maxGenPromptRunes = 8000

// generateAgent is POST /api/v1/agents/generate.
func (s *Server) generateAgent(w http.ResponseWriter, r *http.Request) {
	u, _ := identity.FromContext(r.Context())
	if err := s.authorize(r.Context(), u, "agents", "create"); err != nil {
		problem(w, http.StatusForbidden, "forbidden", err.Error())
		return
	}
	var in titler.GenerateRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxJSONBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			problem(w, http.StatusRequestEntityTooLarge, "too_large", "the request is too large")
			return
		}
		problem(w, http.StatusBadRequest, "bad_request", "body must be {prompt, draft?}")
		return
	}
	in.Prompt = strings.TrimSpace(in.Prompt)
	if in.Prompt == "" {
		problem(w, http.StatusBadRequest, "invalid", "describe what the agent should do")
		return
	}
	if utf8.RuneCountInString(in.Prompt) > maxGenPromptRunes {
		problem(w, http.StatusBadRequest, "invalid", "the prompt must be at most 8000 characters")
		return
	}
	wantsSSE := strings.Contains(r.Header.Get("Accept"), "text/event-stream")
	if !wantsSSE {
		res, err := s.Titler.GenerateAgent(r.Context(), u, in)
		if err == nil {
			metrics.AgentGenRequests.WithLabelValues("ok").Inc()
			writeJSON(w, http.StatusOK, res)
			return
		}
		statusCode, code, detail, label, retryAfter := mapGenError(err)
		metrics.AgentGenRequests.WithLabelValues(label).Inc()
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		problem(w, statusCode, code, detail)
		return
	}

	flusher, _ := w.(http.Flusher)
	var sseMu sync.Mutex
	sseStarted := false
	stopped := false
	done := make(chan struct{})
	startSSELocked := func() {
		if sseStarted {
			return
		}
		sseStarted = true
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		if flusher != nil {
			flusher.Flush()
		}
		go func() {
			t := time.NewTicker(15 * time.Second)
			defer t.Stop()
			for {
				select {
				case <-done:
					return
				case <-t.C:
					sseMu.Lock()
					if !stopped {
						_, _ = w.Write([]byte(": keepalive\n\n"))
						if flusher != nil {
							flusher.Flush()
						}
					}
					sseMu.Unlock()
				}
			}
		}()
	}
	writeEvent := func(ev titler.GenEvent) {
		b, merr := json.Marshal(ev)
		if merr != nil {
			return
		}
		sseMu.Lock()
		defer sseMu.Unlock()
		if stopped {
			return
		}
		startSSELocked()
		_, _ = w.Write([]byte("data: "))
		_, _ = w.Write(b)
		_, _ = w.Write([]byte("\n\n"))
		if flusher != nil {
			flusher.Flush()
		}
	}

	res, err := s.Titler.GenerateAgentStream(r.Context(), u, in, writeEvent)
	sseMu.Lock()
	started := sseStarted
	stopped = true
	sseMu.Unlock()
	close(done)

	if err == nil {
		metrics.AgentGenRequests.WithLabelValues("ok").Inc()
		b, merr := json.Marshal(titler.GenEvent{Type: "result", Result: &res})
		if merr == nil {
			if !started {
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("X-Accel-Buffering", "no")
				w.WriteHeader(http.StatusOK)
			}
			_, _ = w.Write([]byte("data: "))
			_, _ = w.Write(b)
			_, _ = w.Write([]byte("\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
		return
	}

	statusCode, code, detail, label, retryAfter := mapGenError(err)
	metrics.AgentGenRequests.WithLabelValues(label).Inc()
	if !started {
		if retryAfter != "" {
			w.Header().Set("Retry-After", retryAfter)
		}
		problem(w, statusCode, code, detail)
		return
	}
	if r.Context().Err() == nil {
		b, merr := json.Marshal(titler.GenEvent{Type: "error", Code: code, Detail: detail})
		if merr == nil {
			_, _ = w.Write([]byte("data: "))
			_, _ = w.Write(b)
			_, _ = w.Write([]byte("\n\n"))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}
}

func mapGenError(err error) (statusCode int, code, detail, label, retryAfter string) {
	switch {
	case errors.Is(err, titler.ErrGenBusy):
		return http.StatusConflict, "busy", "an agent generation request is already running for you", "busy", "5"
	case errors.Is(err, titler.ErrBadGenReply):
		return http.StatusBadGateway, "bad_reply", "the generator did not return a valid agent draft; try again", "bad_reply", ""
	case errors.Is(err, titler.ErrNoUser):
		return http.StatusForbidden, "no_user_id", "the controller cannot tell who you are", "no_user", ""
	case errors.Is(err, titler.ErrNotLeader):
		return http.StatusServiceUnavailable, "no_leader", "this replica is not running the agent generator", "no_leader", "2"
	case errors.Is(err, context.DeadlineExceeded):
		return http.StatusGatewayTimeout, "timeout", "the agent generator took too long to reply", "timeout", ""
	default:
		return http.StatusServiceUnavailable, "unavailable", "the kagent controller could not be reached", "unavailable", "5"
	}
}

// requestTitle is POST /api/v1/chats/{id}/title.
func (s *Server) requestTitle(w http.ResponseWriter, r *http.Request) {
	u, _ := identity.FromContext(r.Context())
	chat := r.PathValue("id")
	if !chatID.MatchString(chat) {
		problem(w, http.StatusNotFound, "not_found", "no such chat")
		return
	}
	res, err := s.Titler.Request(r.Context(), u, chat)
	result := res.State
	switch {
	case err == nil:
	case errors.Is(err, titler.ErrNotFound):
		result = "not_found"
		problem(w, http.StatusNotFound, "not_found", "no such chat")
	case errors.Is(err, titler.ErrNotTitleable):
		result = "not_titleable"
		problem(w, http.StatusUnprocessableEntity, "not_titleable", "the titler's own chats are not titled")
	case errors.Is(err, titler.ErrTooMany):
		result = "too_many"
		w.Header().Set("Retry-After", "5")
		problem(w, http.StatusTooManyRequests, "too_many", "you have the most title requests queued already")
	case errors.Is(err, titler.ErrNoUser):
		result = "no_user"
		problem(w, http.StatusForbidden, "no_user_id", "the controller cannot tell who you are")
	case errors.Is(err, titler.ErrNotLeader):
		result = "no_leader"
		w.Header().Set("Retry-After", "2")
		problem(w, http.StatusServiceUnavailable, "no_leader", "this replica is not titling chats")
	default:
		result = "unavailable"
		w.Header().Set("Retry-After", "5")
		problem(w, http.StatusServiceUnavailable, "unavailable", "the kagent controller could not be reached")
	}
	metrics.TitlerRequests.WithLabelValues(result).Inc()
	if err != nil {
		return
	}
	switch res.State {
	case titler.StateQueued:
		w.Header().Set("Location", "/api/v1/titles?chat="+url.QueryEscape(chat))
		writeJSON(w, http.StatusAccepted, map[string]string{"state": res.State})
	case titler.StateUnderway:
		w.Header().Set("Location", "/api/v1/titles?chat="+url.QueryEscape(chat))
		writeTyped(w, http.StatusConflict, "application/problem+json", map[string]any{
			"type": "about:blank", "title": http.StatusText(http.StatusConflict), "status": http.StatusConflict,
			"code": "underway", "state": res.State, "detail": "this chat is already being titled",
		})
	default:
		writeJSON(w, http.StatusOK, map[string]string{"state": res.State, "name": res.Name})
	}
}

// titleStatus is GET /api/v1/titles?chat=<id>&chat=<id>: the caller's own requests only.
func (s *Server) titleStatus(w http.ResponseWriter, r *http.Request) {
	u, _ := identity.FromContext(r.Context())
	chats := r.URL.Query()["chat"]
	if len(chats) == 0 || len(chats) > maxStatusChats {
		problem(w, http.StatusBadRequest, "bad_request", "give 1-"+strconv.Itoa(maxStatusChats)+" chat ids")
		return
	}
	for _, c := range chats {
		if !chatID.MatchString(c) {
			problem(w, http.StatusBadRequest, "bad_request", "not a chat id")
			return
		}
	}
	writeJSON(w, http.StatusOK, s.Titler.Status(u, chats))
}

// titlerStats is GET /api/v1/titler/stats: counts only.
func (s *Server) titlerStats(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.Titler.Stats())
}
