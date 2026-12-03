package oauthstore

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spirilis/generic-go-mcp/auth"
)

// The tests need a database made by deploy/postgres/setup.sql; `make test-postgres` provides one.
func testConfig(t *testing.T) Config {
	t.Helper()
	dsn := os.Getenv("KAGENT_PWA_TEST_POSTGRES")
	if dsn == "" {
		t.Skip("KAGENT_PWA_TEST_POSTGRES is not set (make test-postgres)")
	}
	return Config{DSN: dsn, Role: "kagent_pwa_readwrite", OwnerDSN: os.Getenv("KAGENT_PWA_TEST_POSTGRES_OWNER"),
		OwnerRole: "kagent_pwa_owner", Schema: "kagent_pwa"}
}

var allTables = []string{"auth_codes", "access_tokens", "refresh_tokens", "clients", "users", "users_by_github",
	"users_by_identity", "sessions", "sessions_by_token", "auth_requests", "pending_consents", "consents"}

// newTestStore opens the store on empty tables.
func newTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(context.Background(), testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	for _, tb := range allTables {
		if _, err := s.pool.Exec(context.Background(), "DELETE FROM "+tb); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

// A database dump holds no usable code or token: tables are keyed by hash and the stored records are blanked.
func TestCodesAndTokensAreStoredHashed(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	exp := time.Now().Add(time.Hour)
	const code, access, refresh = "code-SECRET-1111", "access-SECRET-2222", "refresh-SECRET-3333"
	must(t, s.StoreAuthCode(ctx, &auth.AuthorizationCode{Code: code, ClientID: "c", UserID: "u", ExpiresAt: exp}))
	must(t, s.StoreAccessToken(ctx, &auth.AccessToken{Token: access, ClientID: "c", UserID: "u", ExpiresAt: exp}))
	must(t, s.StoreRefreshToken(ctx, &auth.RefreshToken{Token: refresh, ClientID: "c", UserID: "u", ExpiresAt: exp}))
	must(t, s.StoreSession(ctx, &auth.AuthSession{SessionID: "s1", AccessToken: access}))

	for _, tb := range []string{"auth_codes", "access_tokens", "refresh_tokens", "sessions_by_token"} {
		var dump string
		must(t, s.pool.QueryRow(ctx, "SELECT coalesce(string_agg(x::text, ' '), '') FROM "+tb+" x").Scan(&dump))
		if dump == "" || strings.Contains(dump, "SECRET") {
			t.Errorf("%s holds %q", tb, dump)
		}
	}
	c, err := s.GetAuthCode(ctx, code)
	if err != nil || c.Code != code || c.UserID != "u" {
		t.Errorf("GetAuthCode = %+v, %v", c, err)
	}
	a, err := s.GetAccessToken(ctx, access)
	if err != nil || a.Token != access {
		t.Errorf("GetAccessToken = %+v, %v", a, err)
	}
	r, err := s.GetRefreshToken(ctx, refresh)
	if err != nil || r.Token != refresh {
		t.Errorf("GetRefreshToken = %+v, %v", r, err)
	}
	if ss, err := s.GetSessionByAccessToken(ctx, access); err != nil || ss.SessionID != "s1" {
		t.Errorf("GetSessionByAccessToken = %+v, %v", ss, err)
	}
	if _, err := s.GetAccessToken(ctx, "access-SECRET-other"); err != auth.ErrTokenNotFound {
		t.Errorf("unknown token: %v, want ErrTokenNotFound", err)
	}
}

// Replicas racing a pending consent: exactly one gets it.
func TestTakePendingConsentOnceAcrossConnections(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	must(t, s.StorePendingConsent(ctx, &auth.PendingConsent{ID: "pc", BindingHash: "b", UserID: "u",
		Request: auth.PendingAuthRequest{ClientID: "c"}, ExpiresAt: time.Now().Add(time.Minute)}))
	var won, notFound atomic.Int32
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			pc, err := s.TakePendingConsent(ctx, "pc", "b")
			switch {
			case err == nil && pc != nil:
				won.Add(1)
			case errors.Is(err, auth.ErrConsentNotFound):
				notFound.Add(1)
			default:
				t.Errorf("TakePendingConsent: %v", err)
			}
		})
	}
	wg.Wait()
	if won.Load() != 1 || notFound.Load() != 9 {
		t.Errorf("won %d, not found %d; want 1 and 9", won.Load(), notFound.Load())
	}
}

// One replica sweeps at a time: while another holds the sweep lock, Sweep removes nothing.
func TestSweepTakesTurns(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	now := time.Now()
	must(t, s.StoreAccessToken(ctx, &auth.AccessToken{Token: "old", ClientID: "c", ExpiresAt: now.Add(-time.Minute)}))

	tx, err := s.pool.Begin(ctx)
	must(t, err)
	must(t, tx.QueryRow(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text", s.lock).Scan(new(string)))
	n, err := s.Sweep(ctx, now, 24*time.Hour)
	if err != nil || n != 0 {
		t.Errorf("Sweep while locked = %d, %v; want 0, nil", n, err)
	}
	must(t, tx.Rollback(ctx))
	if n, err = s.Sweep(ctx, now, 24*time.Hour); err != nil || n != 1 {
		t.Errorf("Sweep = %d, %v; want 1, nil", n, err)
	}
}

// Replicas starting together migrate once; the read/write login cannot change the schema.
func TestMigrationsRaceAndPrivileges(t *testing.T) {
	cfg := testConfig(t)
	if cfg.OwnerDSN == "" {
		t.Skip("KAGENT_PWA_TEST_POSTGRES_OWNER is not set")
	}
	ctx := context.Background()
	owner, err := newPool(ctx, cfg.OwnerDSN, cfg.OwnerRole, cfg.Schema)
	must(t, err)
	defer owner.Close()
	_, err = owner.Exec(ctx, "DROP TABLE IF EXISTS schema_migrations, "+strings.Join(allTables, ", "))
	must(t, err)

	errs := make(chan error, 4)
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			s, err := Open(ctx, cfg)
			if err == nil {
				s.Close()
			}
			errs <- err
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		must(t, err)
	}
	var applied int
	must(t, owner.QueryRow(ctx, "SELECT count(*) FROM schema_migrations").Scan(&applied))
	if want, _ := migrations(); applied != len(want) {
		t.Errorf("%d migrations recorded, want %d", applied, len(want))
	}

	s := newTestStore(t)
	if _, err := s.pool.Exec(ctx, "CREATE TABLE intruder (x int)"); err == nil {
		t.Error("the read/write login created a table")
	}
	// Without an owner connection the read/write login has to migrate, which it cannot do on a fresh schema.
	_, err = owner.Exec(ctx, "DROP TABLE schema_migrations, "+strings.Join(allTables, ", "))
	must(t, err)
	rw := cfg
	rw.OwnerDSN = ""
	if s, err := Open(ctx, rw); err == nil {
		s.Close()
		t.Error("the read/write login migrated a fresh schema")
	}
	s2, err := Open(ctx, cfg) // put the tables back for the next test
	must(t, err)
	s2.Close()
}

// Connection errors never show the connection string's password.
func TestErrorsHideThePassword(t *testing.T) {
	cfg := testConfig(t)
	cfg.DSN = strings.Replace(cfg.DSN, "readwrite-test", "Wrong-Pass-9876", 1)
	cfg.OwnerDSN = ""
	_, err := Open(context.Background(), cfg)
	if err == nil {
		t.Fatal("Open succeeded with a wrong password")
	}
	if strings.Contains(err.Error(), "Wrong-Pass-9876") {
		t.Errorf("error shows the password: %v", err)
	}
	_, err = Open(context.Background(), Config{DSN: "postgres://u:Parse-Pass-1@[bad", Schema: "kagent_pwa"})
	if err == nil || strings.Contains(err.Error(), "Parse-Pass-1") {
		t.Errorf("parse error = %v", err)
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
