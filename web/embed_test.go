package web

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func TestHandlerServesBuiltUI(t *testing.T) {
	h := NewHandler(fstest.MapFS{
		"index.html":           {Data: []byte("<div id=root></div>")},
		"favicon.svg":          {Data: []byte("<svg/>")},
		"manifest.webmanifest": {Data: []byte(`{"name":"kagent-pwa"}`)},
		"assets/app-1a.js":     {Data: []byte("console.log(1)")},
	})

	tests := []struct {
		path, wantBody, wantCache string
		wantStatus                int
	}{
		{"/", "<div id=root>", "no-cache", http.StatusOK},
		{"/notes/some/deep/route", "<div id=root>", "no-cache", http.StatusOK}, // client-side route
		{"/assets", "<div id=root>", "no-cache", http.StatusOK},                // directory
		{"/favicon.svg", "<svg/>", "", http.StatusOK},
		{"/assets/app-1a.js", "console.log(1)", "public, max-age=31536000, immutable", http.StatusOK},
		{"/assets/stale-9z.js", "404", "", http.StatusNotFound},
	}
	for _, tt := range tests {
		rec := get(h, tt.path)
		if rec.Code != tt.wantStatus || !strings.Contains(rec.Body.String(), tt.wantBody) {
			t.Errorf("GET %s = %d %q, want %d containing %q", tt.path, rec.Code, rec.Body.String(), tt.wantStatus, tt.wantBody)
		}
		if got := rec.Header().Get("Cache-Control"); got != tt.wantCache {
			t.Errorf("GET %s Cache-Control = %q, want %q", tt.path, got, tt.wantCache)
		}
		if rec.Header().Get("Content-Security-Policy") == "" {
			t.Errorf("GET %s missing Content-Security-Policy", tt.path)
		}
	}
	if ct := get(h, "/manifest.webmanifest").Header().Get("Content-Type"); ct != "application/manifest+json" {
		t.Errorf("manifest Content-Type = %q, want application/manifest+json", ct)
	}
	if ct := get(h, "/").Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Errorf("index Content-Type = %q, want text/html", ct)
	}
}

func TestHandlerWithoutBuild(t *testing.T) {
	rec := get(NewHandler(fstest.MapFS{}), "/")
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "npm run build") {
		t.Errorf("GET / = %d %q, want 503 with build instructions", rec.Code, rec.Body.String())
	}
}
