// Package web embeds the browser UI, a Vite + React app built from this directory into dist/app.
// Build it (npm ci && npm run build) before `go build`; without a build, the UI serves a page that says so.
package web

import (
	"embed"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
)

// dist/.gitkeep is committed so this pattern always matches, even before the first UI build.
//
//go:embed all:dist
var dist embed.FS

// The UI only talks to its own origin; nothing is loaded from elsewhere and it is never framed.
const contentSecurityPolicy = "default-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"

// Go's built-in table lacks the web app manifest type; without it the manifest would be sniffed as text.
func init() {
	_ = mime.AddExtensionType(".webmanifest", "application/manifest+json")
}

// Handler serves the embedded UI. Mount it with its URL prefix stripped.
func Handler() http.Handler {
	app, err := fs.Sub(dist, "dist/app")
	if err != nil {
		panic(err) // a constant, valid path
	}
	return NewHandler(app)
}

// NewHandler serves a built UI from app. Files are served as-is, with long-lived caching for Vite's
// content-hashed assets/. Any other path gets index.html, so client-side routes survive a reload.
func NewHandler(app fs.FS) http.Handler {
	index, err := fs.ReadFile(app, "index.html")
	if err != nil {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, "The web UI is not built into this binary. Run `npm ci && npm run build` in web/, then rebuild.",
				http.StatusServiceUnavailable)
		})
	}
	files := http.FileServerFS(app)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", contentSecurityPolicy)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")

		name := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
		isAsset := strings.HasPrefix(name, "assets/")
		if info, err := fs.Stat(app, name); err == nil && !info.IsDir() {
			if isAsset {
				h.Set("Cache-Control", "public, max-age=31536000, immutable")
			}
			files.ServeHTTP(w, r)
			return
		}
		if isAsset {
			http.NotFound(w, r)
			return
		}
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Cache-Control", "no-cache")
		w.Write(index)
	})
}
