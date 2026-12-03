// Command kagent-pwa serves the phone-first kagent UI at /ui/, signs people in, and brokers the UI's
// gRPC-Web calls under /api to the kagent controller as the signed-in user. Metrics are on another port.
//
//	kagent-pwa [--config config.yaml]      serve
//	kagent-pwa hash-password < password    print a bcrypt hash for auth.local.usersFile
package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/spirilis/kagent-pwa/internal/authn"
	"github.com/spirilis/kagent-pwa/internal/config"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/httpapi"
	"github.com/spirilis/kagent-pwa/internal/kube"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/oauthstore"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

var version = "dev" // -ldflags "-X main.version=..."

func main() {
	if len(os.Args) > 1 && os.Args[1] == "hash-password" {
		os.Exit(hashPassword())
	}
	cfgPath := flag.String("config", os.Getenv("KAGENT_PWA_CONFIG"), "YAML config file")
	flag.Parse()
	log := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := serve(*cfgPath, log); err != nil {
		log.Error("kagent-pwa", "err", err)
		os.Exit(1)
	}
}

func hashPassword() int {
	fmt.Fprintln(os.Stderr, "Password (read from stdin):")
	line, err := bufio.NewReader(os.Stdin).ReadString('\n')
	if err != nil && line == "" {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	h, err := authn.HashPassword(strings.TrimRight(line, "\r\n"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	fmt.Println(h)
	return 0
}

func serve(cfgPath string, log *slog.Logger) error {
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return err
	}
	opts := authn.Options{
		UIClientID: cfg.UI.OAuthClientID, SessionTTL: cfg.Auth.Local.SessionTTL,
		LocalIssuer: cfg.Controller.Identity.LocalIssuer, DevNoAuth: cfg.Auth.DevNoAuth, Logger: log,
	}
	if cfg.Auth.OAuth.Enabled {
		opts.OAuth = &cfg.Auth.OAuth
	}
	if f := cfg.Auth.Local.UsersFile; f != "" {
		if opts.LocalUsers, err = authn.LoadLocalUsers(f); err != nil {
			return err
		}
		if k := cfg.Auth.Local.SessionKeyFile; k != "" {
			if opts.SessionKey, err = os.ReadFile(k); err != nil {
				return fmt.Errorf("session key: %w", err)
			}
		}
	}
	if pg := cfg.Auth.OAuthStore.Postgres; pg.DSNFile != "" && opts.OAuth != nil {
		if opts.OAuthStore, err = openOAuthStore(pg); err != nil {
			return err
		}
		log.Info("OAuth store", "backend", "postgres", "schema", pg.Schema, "role", pg.Role)
	}
	auth, err := authn.New(opts)
	if err != nil {
		return err
	}
	defer auth.Close()

	asserter, err := upstream.New(cfg.Controller.Identity.Mode, cfg.Controller.Identity.UserIDClaim)
	if err != nil {
		return err
	}
	asserter.Audience = cfg.Controller.Identity.Audience
	authz := grpcproxy.AllowAll{} // FUTURE: SubjectAccessReview with the user's auth.kagent.dev/User name and groups
	proxy, err := grpcproxy.New(cfg.Controller.URL, asserter, authz, log)
	if err != nil {
		return err
	}
	log.Info("kagent controller", "url", cfg.Controller.URL, "identity", asserter.Mode, "userIdClaim", asserter.UserIDClaim)

	// Typed-in egress credentials are written to Secrets through the Kubernetes API (the controller's
	// EgressPolicy RPCs carry no secret material). Without an API server the feature is off, not fatal.
	var secrets *manualsecret.Store
	if !cfg.Kube.Disabled {
		kc, err := kube.New(kube.Options{URL: cfg.Kube.URL, TokenFile: cfg.Kube.TokenFile, CAFile: cfg.Kube.CAFile})
		if err != nil {
			log.Info("typed-in egress secrets are off", "reason", err)
		} else {
			secrets = &manualsecret.Store{API: kc, Namespace: cfg.Namespace}
		}
	}
	log.Info("namespace", "name", cfg.Namespace, "typedInSecrets", secrets != nil)

	srv := &httpapi.Server{Version: version, Auth: auth, Proxy: proxy, Asserter: asserter,
		Namespace: cfg.Namespace, Secrets: secrets, Authz: authz, Logger: log}
	api := &http.Server{Addr: cfg.Listen, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout: 120 * time.Second, MaxHeaderBytes: 64 << 10}
	met := &http.Server{Addr: cfg.MetricsListen, Handler: metrics.Handler(), ReadHeaderTimeout: 10 * time.Second}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errc := make(chan error, 2)
	for _, s := range []*http.Server{api, met} {
		go func() {
			log.Info("listening", "addr", s.Addr)
			if err := s.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errc <- fmt.Errorf("listen %s: %w", s.Addr, err)
			}
		}()
	}
	select {
	case <-ctx.Done():
	case err = <-errc:
	}
	shut, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = api.Shutdown(shut)
	_ = met.Shutdown(shut)
	return err
}

// openOAuthStore connects the shared PostgreSQL OAuth store and runs its migrations.
func openOAuthStore(pg config.Postgres) (*oauthstore.Store, error) {
	read := func(what, path string) (string, error) {
		if path == "" {
			return "", nil
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return "", fmt.Errorf("OAuth store %s: %w", what, err)
		}
		return strings.TrimSpace(string(b)), nil
	}
	dsn, err := read("connection string", pg.DSNFile)
	if err != nil {
		return nil, err
	}
	ownerDSN, err := read("owner connection string", pg.OwnerDSNFile)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return oauthstore.Open(ctx, oauthstore.Config{DSN: dsn, Role: pg.Role, OwnerDSN: ownerDSN, OwnerRole: pg.OwnerRole, Schema: pg.Schema})
}
