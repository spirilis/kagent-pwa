// Package metrics keeps the server's Prometheus metrics on a private registry, served on their own
// listener (never on the API port, the Service or the Ingress: the endpoint is unauthenticated).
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
)

func init() {
	Registry.MustRegister(HTTPRequests, HTTPDuration, HTTPInFlight, AuthenticatedRequests, GRPCCalls, LoginAttempts, EgressSecretWrites,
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
