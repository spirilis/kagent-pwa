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
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/spirilis/kagent-pwa/internal/authn"
	"github.com/spirilis/kagent-pwa/internal/config"
	"github.com/spirilis/kagent-pwa/internal/controller"
	"github.com/spirilis/kagent-pwa/internal/grpcproxy"
	"github.com/spirilis/kagent-pwa/internal/httpapi"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/kube"
	"github.com/spirilis/kagent-pwa/internal/leader"
	"github.com/spirilis/kagent-pwa/internal/manualsecret"
	"github.com/spirilis/kagent-pwa/internal/metrics"
	"github.com/spirilis/kagent-pwa/internal/titler"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

var version = "dev" // -ldflags "-X main.version=..."

func main() {
	if len(os.Args) > 1 && os.Args[1] == "hash-password" {
		os.Exit(hashPassword())
	}
	cfgPath := flag.String("config", os.Getenv("KAGENT_PWA_CONFIG"), "YAML config file")
	flag.Parse()
	if flag.NArg() > 0 {
		// Flags stop at the first plain argument, so `kagent-pwa serve --config x` would start with no config.
		fmt.Fprintf(os.Stderr, "kagent-pwa: unexpected argument %q\nusage: kagent-pwa [--config config.yaml] | kagent-pwa hash-password\n", flag.Arg(0))
		os.Exit(2)
	}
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
		if st := cfg.Auth.OAuth.Storage; st.Type == "file" {
			log.Info("OAuth store", "type", "file", "dir", st.Dir)
		} else {
			log.Info("OAuth store", "type", "bolt", "dbPath", st.DBPath)
		}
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
	if err := asserter.UseUserIDMap(cfg.Controller.Identity.UserIDMap); err != nil {
		return err
	}
	authz := grpcproxy.AllowAll{} // FUTURE: SubjectAccessReview with the user's auth.kagent.dev/User name and groups
	proxy, err := grpcproxy.New(cfg.Controller.URL, asserter, authz, log)
	if err != nil {
		return err
	}
	log.Info("kagent controller", "url", cfg.Controller.URL, "identity", asserter.Mode, "userIdClaim", asserter.UserIDClaim, "mappedUsers", len(asserter.UserIDMap))

	// Typed-in egress credentials are written to Secrets through the Kubernetes API (the controller's
	// EgressPolicy RPCs carry no secret material). Without an API server the feature is off, not fatal.
	var secrets *manualsecret.Store
	var kc *kube.Client
	if !cfg.Kube.Disabled {
		var kerr error
		if kc, kerr = kube.New(kube.Options{URL: cfg.Kube.URL, TokenFile: cfg.Kube.TokenFile, CAFile: cfg.Kube.CAFile}); kerr != nil {
			log.Info("typed-in egress secrets and the titling lease are off", "reason", kerr)
			kc = nil
		} else {
			secrets = &manualsecret.Store{API: kc, Namespace: cfg.Namespace}
		}
	}
	log.Info("namespace", "name", cfg.Namespace, "typedInSecrets", secrets != nil)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	srv := &httpapi.Server{Version: version, Auth: auth, Proxy: proxy, Asserter: asserter,
		Namespace: cfg.Namespace, CredentialProviders: cfg.CredentialProviders, TitlerAgent: cfg.Titler.Agent, Secrets: secrets, Authz: authz, Logger: log}
	// The server's own calls to the controller: creating agents, and titling.
	cc, ccErr := controller.New(cfg.Controller.URL, asserter)
	if ccErr != nil {
		if cfg.Titler.Agent != "" {
			return fmt.Errorf("titler: %w", ccErr)
		}
		log.Warn("creating agents is off", "reason", ccErr)
	} else {
		defer cc.Close()
		srv.Agents = func(u identity.User) (httpapi.AgentController, error) {
			c, err := cc.As(u)
			if err != nil {
				return nil, err
			}
			return c, nil
		}
	}
	var background []<-chan struct{} // what must finish before exit (the lease release)
	if cfg.Titler.Agent != "" {
		done, err := startTitler(ctx, cfg, cc, kc, srv, log)
		if err != nil {
			return err
		}
		background = append(background, done...)
	}
	api := &http.Server{Addr: cfg.Listen, Handler: srv.Handler(), ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout: 120 * time.Second, MaxHeaderBytes: 64 << 10}
	met := &http.Server{Addr: cfg.MetricsListen, Handler: metrics.Handler(), ReadHeaderTimeout: 10 * time.Second}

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
		stop()
	}
	shut, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = api.Shutdown(shut)
	_ = met.Shutdown(shut)
	for _, d := range background {
		select {
		case <-d:
		case <-shut.Done():
		}
	}
	return err
}

// startTitler runs server-side chat titling: the service, and the Lease that picks the one replica doing it.
// The returned channels close once the background work has stopped (the lease released) after ctx ends.
func startTitler(ctx context.Context, cfg *config.Config, cc *controller.Client, kc *kube.Client, srv *httpapi.Server, log *slog.Logger) ([]<-chan struct{}, error) {
	t := cfg.Titler
	svc := titler.New(titler.Options{
		Agent:               controller.Ref{Namespace: cfg.Namespace, Name: t.Agent},
		MaxConcurrent:       t.MaxConcurrent,
		MaxQueuedPerUser:    t.MaxQueuedPerUser,
		RotateAfter:         t.RotateAfter,
		KeepRetired:         t.KeepRetired,
		GCInterval:          t.GCInterval,
		CredentialProviders: cfg.CredentialProviders,
		ManualSecrets:       srv.Secrets != nil,
		Logger:              log,
	}, func(u identity.User) (titler.Controller, error) { return cc.As(u) })
	_, port, _ := net.SplitHostPort(cfg.Listen)
	srv.Titler, srv.ForwardPort = svc, port
	srv.TitlerPollMs, srv.TitlerMaxOutstanding = t.PollIntervalMs, t.MaxQueuedPerUser

	svcDone := make(chan struct{})
	// Close with Run: the lease is released when ctx ends, so a turn left running here would overlap the next
	// leader's until this process exits.
	go func() { defer close(svcDone); defer svc.Close(); svc.Run(ctx) }()
	done := []<-chan struct{}{svcDone}
	switch {
	case kc == nil:
		log.Info("titler: no Kubernetes API, this replica titles", "agent", t.Agent)
		svc.SetLeader(true)
	case cfg.Pod.Name == "":
		log.Info("titler: no pod name (KAGENT_PWA_POD_NAME), this replica titles without a lease", "agent", t.Agent)
		svc.SetLeader(true)
	default:
		el := &leader.Elector{API: kc, Namespace: cfg.Namespace, Name: t.LeaseName,
			Identity: cfg.Pod.Name, IP: cfg.Pod.IP, OnChange: svc.SetLeader, Logger: log}
		srv.TitleLeader = el
		elDone := make(chan struct{})
		go func() { defer close(elDone); el.Run(ctx) }()
		done = append(done, elDone)
		log.Info("titler: electing the titling replica", "lease", t.LeaseName, "pod", cfg.Pod.Name, "agent", t.Agent)
	}
	return done, nil
}
