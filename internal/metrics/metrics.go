// Package metrics keeps the server's Prometheus metrics on a private registry, served on their own
// listener, never on the API port and so never through the Ingress or Gateway: the endpoint is
// unauthenticated. (The chart puts the listener on the Service only when that is a ClusterIP.)
// Label values stay bounded: routes are mux patterns ("GET /api/v1/notes/{id}" -> "/api/v1/notes/{id}"),
// never raw paths, and every /ui/ request is one route, "/ui/".
package metrics

import (
	"net/http"
	"strconv"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

const namespace = "kagent_pwa" // rename with the app: <app>_http_requests_total, ...

// Registry holds the app's metrics plus the Go runtime and process collectors.
var Registry = prometheus.NewRegistry()

var (
	HTTPRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "http", Name: "requests_total",
		Help: "HTTP requests answered, by method, route pattern and status code.",
	}, []string{"method", "route", "code"})
	HTTPDuration = prometheus.NewHistogramVec(prometheus.HistogramOpts{
		Namespace: namespace, Subsystem: "http", Name: "request_duration_seconds",
		Help:    "Time to answer an HTTP request, by method and route pattern.",
		Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30},
	}, []string{"method", "route"})
	HTTPInFlight = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace, Subsystem: "http", Name: "requests_in_flight",
		Help: "HTTP requests being answered now.",
	})
	AuthenticatedRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "auth", Name: "authenticated_requests_total",
		Help: "Requests admitted by authentication, by mode (local, oauth, dev).",
	}, []string{"mode"})
	GRPCCalls = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "grpc", Name: "calls_total",
		Help: "gRPC-Web calls brokered to the kagent controller, by allowlisted method and outcome " +
			"(a gRPC status code, \"stream\" when the status travels in the body, refused or denied).",
	}, []string{"method", "status"})
	EgressSecretWrites = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "egress_secrets", Name: "writes_total",
		Help: "Writes of typed-in egress credentials to their Secret, by result.",
	}, []string{"result"})
	LoginAttempts = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "auth", Name: "local_logins_total",
		Help: "Username and password sign-ins, by result (ok, failed, throttled).",
	}, []string{"result"})

	// Chat titles (internal/titler). Only the leader replica works titles; the others forward requests.
	TitlerRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "titler", Name: "requests_total",
		Help: "Requests to title a chat, by answer (queued, underway, current, too_many, not_found, " +
			"not_titleable, forwarded, no_leader, unavailable).",
	}, []string{"result"})
	TitlerJobs = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "titler", Name: "jobs_total",
		Help: "Title jobs finished, by outcome (titled, unchanged, failed, dropped).",
	}, []string{"outcome"})
	TitlerJobDuration = prometheus.NewHistogram(prometheus.HistogramOpts{
		Namespace: namespace, Subsystem: "titler", Name: "job_duration_seconds",
		Help:    "Time a title job ran (not counting its wait in the queue).",
		Buckets: []float64{.5, 1, 2, 3, 5, 8, 13, 20, 30, 60, 120, 180},
	})
	TitlerRunning = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace, Subsystem: "titler", Name: "running",
		Help: "Titler turns running now, all users together (at most titler.maxConcurrent).",
	})
	TitlerQueueDepth = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Namespace: namespace, Subsystem: "titler", Name: "queue_depth",
		Help: "Title requests waiting in a user's queue, by the user's kagent user id. A user's series goes " +
			"away when their queue is empty.",
	}, []string{"user"})
	TitlerQueued = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace, Subsystem: "titler", Name: "queued",
		Help: "Title requests waiting, all users together.",
	})
	TitlerChatsRotated = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "titler", Name: "chats_rotated_total",
		Help: "Titler chats retired after titler.rotateAfter turns (a new one took over).",
	})
	TitlerChatsDeleted = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "titler", Name: "chats_deleted_total",
		Help: "Old or failed titler chats deleted by cleanup.",
	})
	TitlerGCRuns = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "titler", Name: "gc_runs_total",
		Help: "Titler chat cleanups of one user, by result (ok, error).",
	}, []string{"result"})
	Leader = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace, Name: "leader",
		Help: "1 while this replica holds the titler Lease (and works chat titles and agent generation), else 0.",
	})

	// AI agent generator (internal/titler). Shares the titler Lease and maxConcurrent pool.
	AgentGenRequests = prometheus.NewCounterVec(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "agent_gen", Name: "requests_total",
		Help: "Requests to generate or refine an agent draft, by result (ok, busy, bad_reply, failed, " +
			"forwarded, no_leader, unavailable, no_user, timeout).",
	}, []string{"result"})
	AgentGenDuration = prometheus.NewHistogram(prometheus.HistogramOpts{
		Namespace: namespace, Subsystem: "agent_gen", Name: "duration_seconds",
		Help:    "Time an agent generation turn ran.",
		Buckets: []float64{.5, 1, 2, 3, 5, 8, 13, 20, 30, 60, 120, 180},
	})
	AgentGenRunning = prometheus.NewGauge(prometheus.GaugeOpts{
		Namespace: namespace, Subsystem: "agent_gen", Name: "running",
		Help: "Agent generation turns running now, all users together (shares titler.maxConcurrent).",
	})
	AgentGenChatsRotated = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "agent_gen", Name: "chats_rotated_total",
		Help: "Agent generator chats retired after titler.rotateAfter turns or context size limit.",
	})
	AgentGenChatsDeleted = prometheus.NewCounter(prometheus.CounterOpts{
		Namespace: namespace, Subsystem: "agent_gen", Name: "chats_deleted_total",
		Help: "Old or failed agent generator chats deleted by cleanup.",
	})
)

func init() {
	Registry.MustRegister(HTTPRequests, HTTPDuration, HTTPInFlight, AuthenticatedRequests, GRPCCalls, LoginAttempts, EgressSecretWrites,
		TitlerRequests, TitlerJobs, TitlerJobDuration, TitlerRunning, TitlerQueueDepth, TitlerQueued,
		TitlerChatsRotated, TitlerChatsDeleted, TitlerGCRuns, Leader,
		AgentGenRequests, AgentGenDuration, AgentGenRunning, AgentGenChatsRotated, AgentGenChatsDeleted,
		collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
}

// Handler serves /metrics for the metrics listener.
func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", promhttp.HandlerFor(Registry, promhttp.HandlerOpts{Registry: Registry}))
	return mux
}

type recorder struct {
	http.ResponseWriter
	code int
}

func (r *recorder) WriteHeader(code int) { r.code = code; r.ResponseWriter.WriteHeader(code) }

// Flush keeps streaming responses (SSE from the MCP endpoint) working through the middleware.
func (r *recorder) Flush() {
	if f, ok := r.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// Instrument wraps the whole mux. route reads the pattern the mux matched (r.Pattern is set on the request
// the handler sees, so the mux must run inside; see httpapi.New).
func Instrument(next http.Handler, route func(*http.Request) string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		HTTPInFlight.Inc()
		defer HTTPInFlight.Dec()
		start := time.Now()
		rec := &recorder{ResponseWriter: w, code: http.StatusOK}
		next.ServeHTTP(rec, r)
		rt, method := route(r), r.Method
		switch method { // clients must not be able to invent label values
		case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions:
		default:
			method = "OTHER"
		}
		HTTPRequests.WithLabelValues(method, rt, strconv.Itoa(rec.code)).Inc()
		HTTPDuration.WithLabelValues(method, rt).Observe(time.Since(start).Seconds())
	})
}
