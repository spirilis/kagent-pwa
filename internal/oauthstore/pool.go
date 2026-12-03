// Package oauthstore keeps generic-go-mcp's OAuth state (clients, pending sign-ins, consents, users, codes and
// tokens) in PostgreSQL, so several kagent-pwa replicas share one sign-in. It implements auth.Storage plus the
// optional Sweep and ForEachUser contracts.
//
// The connection follows kagent's own pattern (go/core/pkg/postgres): every connection assumes a role after
// login and uses the configured schema as its search_path; errors never include the connection string; TLS
// files are re-read before each new connection. deploy/postgres/setup.sql creates the roles and the schema.
package oauthstore

import (
	"context"
	"errors"
	"fmt"
	"net"
	"regexp"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Config says where the store lives.
type Config struct {
	// DSN is the read/write login's connection string; Role is the role it assumes (it may be empty when the
	// login itself has the privileges).
	DSN  string
	Role string
	// OwnerDSN and OwnerRole run the migrations. Without OwnerDSN, the read/write connection migrates (for a
	// setup where one login owns the schema).
	OwnerDSN  string
	OwnerRole string
	// Schema holds the tables. It must exist (setup.sql creates it); the store never creates it.
	Schema string
}

const (
	dialTimeout = 10 * time.Second
	// opTimeout bounds every store call: generic-go-mcp passes context.Background().
	opTimeout = 5 * time.Second
)

var (
	errInvalidURL = errors.New("invalid PostgreSQL connection string")
	schemaName    = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
)

// poolConfig parses dsn into a pool configuration that assumes role (when set) and searches schema.
// Errors never include dsn, which can carry a password.
func poolConfig(dsn, role, schema string) (*pgxpool.Config, error) {
	cfg, err := parse(dsn)
	if err != nil {
		return nil, err
	}
	if cfg.ConnConfig.ConnectTimeout == 0 {
		cfg.ConnConfig.DialFunc = (&net.Dialer{Timeout: dialTimeout}).DialContext
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	cfg.ConnConfig.RuntimeParams["application_name"] = "kagent-pwa"
	if usesTLS(cfg.ConnConfig) {
		// pgx reads TLS files once at parse time; reparse before each new connection so a rotated CA or client
		// certificate takes effect without a restart.
		cfg.BeforeConnect = func(_ context.Context, cc *pgx.ConnConfig) error {
			fresh, err := parse(dsn)
			if err != nil {
				return err
			}
			c := fresh.ConnConfig.Config.Copy()
			cc.TLSConfig = c.TLSConfig
			cc.Fallbacks = c.Fallbacks
			return nil
		}
	}
	if role != "" {
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			if _, err := conn.Exec(ctx, "SELECT set_config('role', $1, false)", role); err != nil {
				return fmt.Errorf("assuming PostgreSQL role %q: %w", role, err)
			}
			return nil
		}
	}
	return cfg, nil
}

func parse(dsn string) (*pgxpool.Config, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		// pgx parse errors keep the input, so wrapping err could disclose the password.
		return nil, fmt.Errorf("parse the PostgreSQL connection string: %w", errInvalidURL)
	}
	return cfg, nil
}

func usesTLS(cc *pgx.ConnConfig) bool {
	return cc.TLSConfig != nil || slices.ContainsFunc(cc.Fallbacks, func(f *pgconn.FallbackConfig) bool {
		return f.TLSConfig != nil
	})
}

func newPool(ctx context.Context, dsn, role, schema string) (*pgxpool.Pool, error) {
	cfg, err := poolConfig(dsn, role, schema)
	if err != nil {
		return nil, err
	}
	return pgxpool.NewWithConfig(ctx, cfg)
}
