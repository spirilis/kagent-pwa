package oauthstore

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spirilis/generic-go-mcp/auth"
)

// Store is a PostgreSQL auth.Storage. It is safe for concurrent use by any number of replicas.
type Store struct {
	pool *pgxpool.Pool
	lock string // the sweep's advisory lock key
}

var _ auth.Storage = (*Store)(nil)

// ErrAuthRequestNotFound is GetAuthRequest's miss (generic-go-mcp's BoltDB store returns a plain error there).
var ErrAuthRequestNotFound = errors.New("auth request not found")

// Open migrates the schema (with the owner connection when one is configured), then connects the read/write
// pool and checks that it can reach the tables.
func Open(ctx context.Context, cfg Config) (*Store, error) {
	if cfg.DSN == "" {
		return nil, errors.New("oauth store: no PostgreSQL connection string")
	}
	if !schemaName.MatchString(cfg.Schema) {
		return nil, fmt.Errorf("oauth store: schema %q is not a plain lower-case identifier", cfg.Schema)
	}
	ownerDSN, ownerRole := cfg.OwnerDSN, cfg.OwnerRole
	if ownerDSN == "" {
		ownerDSN, ownerRole = cfg.DSN, cfg.Role
	}
	owner, err := newPool(ctx, ownerDSN, ownerRole, cfg.Schema)
	if err != nil {
		return nil, fmt.Errorf("oauth store (owner): %w", err)
	}
	err = migrate(ctx, owner, cfg.Schema)
	owner.Close()
	if err != nil {
		return nil, fmt.Errorf("oauth store: %w", err)
	}

	pool, err := newPool(ctx, cfg.DSN, cfg.Role, cfg.Schema)
	if err != nil {
		return nil, fmt.Errorf("oauth store: %w", err)
	}
	s := &Store{pool: pool, lock: "kagent-pwa:oauthstore:sweep:" + cfg.Schema}
	if _, err := s.pool.Exec(ctx, "SELECT 1 FROM clients LIMIT 1"); err != nil {
		pool.Close()
		return nil, fmt.Errorf("oauth store: read the clients table: %w", err)
	}
	return s, nil
}

// Close closes the pool.
func (s *Store) Close() error {
	s.pool.Close()
	return nil
}

func hashKey(v string) string {
	sum := sha256.Sum256([]byte(v))
	return hex.EncodeToString(sum[:])
}

// nullTime stores a zero time as NULL ("no expiry").
func nullTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func timeout(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, opTimeout)
}

// getRecord loads one JSON record into out, mapping no rows to notFound.
func (s *Store) getRecord(ctx context.Context, notFound error, out any, query string, args ...any) error {
	ctx, cancel := timeout(ctx)
	defer cancel()
	var raw []byte
	if err := s.pool.QueryRow(ctx, query, args...).Scan(&raw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound
		}
		return err
	}
	return json.Unmarshal(raw, out)
}

func (s *Store) exec(ctx context.Context, query string, args ...any) error {
	ctx, cancel := timeout(ctx)
	defer cancel()
	_, err := s.pool.Exec(ctx, query, args...)
	return err
}

// inTx runs fn in one transaction, under the call's timeout (fn must use the ctx it is given).
func (s *Store) inTx(ctx context.Context, fn func(context.Context, pgx.Tx) error) error {
	ctx, cancel := timeout(ctx)
	defer cancel()
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error { return fn(ctx, tx) })
}

// --- Authorization codes, access and refresh tokens: keyed by hash, value blanked in the record ---

func (s *Store) StoreAuthCode(ctx context.Context, code *auth.AuthorizationCode) error {
	rec := *code
	rec.Code = ""
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO auth_codes (code_hash, client_id, expires_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (code_hash) DO UPDATE SET client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at, record = EXCLUDED.record`,
		hashKey(code.Code), code.ClientID, nullTime(code.ExpiresAt), data)
}

func (s *Store) GetAuthCode(ctx context.Context, code string) (*auth.AuthorizationCode, error) {
	var rec auth.AuthorizationCode
	if err := s.getRecord(ctx, auth.ErrTokenNotFound, &rec, "SELECT record FROM auth_codes WHERE code_hash = $1", hashKey(code)); err != nil {
		return nil, err
	}
	rec.Code = code
	return &rec, nil
}

func (s *Store) DeleteAuthCode(ctx context.Context, code string) error {
	return s.exec(ctx, "DELETE FROM auth_codes WHERE code_hash = $1", hashKey(code))
}

func (s *Store) StoreAccessToken(ctx context.Context, token *auth.AccessToken) error {
	rec := *token
	rec.Token = ""
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO access_tokens (token_hash, client_id, expires_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (token_hash) DO UPDATE SET client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at, record = EXCLUDED.record`,
		hashKey(token.Token), token.ClientID, nullTime(token.ExpiresAt), data)
}

func (s *Store) GetAccessToken(ctx context.Context, token string) (*auth.AccessToken, error) {
	var rec auth.AccessToken
	if err := s.getRecord(ctx, auth.ErrTokenNotFound, &rec, "SELECT record FROM access_tokens WHERE token_hash = $1", hashKey(token)); err != nil {
		return nil, err
	}
	rec.Token = token
	return &rec, nil
}

func (s *Store) DeleteAccessToken(ctx context.Context, token string) error {
	return s.exec(ctx, "DELETE FROM access_tokens WHERE token_hash = $1", hashKey(token))
}

func (s *Store) StoreRefreshToken(ctx context.Context, token *auth.RefreshToken) error {
	rec := *token
	rec.Token = ""
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO refresh_tokens (token_hash, client_id, expires_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (token_hash) DO UPDATE SET client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at, record = EXCLUDED.record`,
		hashKey(token.Token), token.ClientID, nullTime(token.ExpiresAt), data)
}

func (s *Store) GetRefreshToken(ctx context.Context, token string) (*auth.RefreshToken, error) {
	var rec auth.RefreshToken
	if err := s.getRecord(ctx, auth.ErrTokenNotFound, &rec, "SELECT record FROM refresh_tokens WHERE token_hash = $1", hashKey(token)); err != nil {
		return nil, err
	}
	rec.Token = token
	return &rec, nil
}

func (s *Store) DeleteRefreshToken(ctx context.Context, token string) error {
	return s.exec(ctx, "DELETE FROM refresh_tokens WHERE token_hash = $1", hashKey(token))
}

// --- Clients ---

func (s *Store) StoreClient(ctx context.Context, client *auth.RegisteredClient) error {
	data, err := json.Marshal(client)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO clients (client_id, is_static, created_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (client_id) DO UPDATE SET is_static = EXCLUDED.is_static, created_at = EXCLUDED.created_at, record = EXCLUDED.record`,
		client.ClientID, client.IsStatic, client.CreatedAt, data)
}

func (s *Store) GetClient(ctx context.Context, clientID string) (*auth.RegisteredClient, error) {
	var rec auth.RegisteredClient
	if err := s.getRecord(ctx, auth.ErrClientNotFound, &rec, "SELECT record FROM clients WHERE client_id = $1", clientID); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) DeleteClient(ctx context.Context, clientID string) error {
	return s.exec(ctx, "DELETE FROM clients WHERE client_id = $1", clientID)
}

func (s *Store) ListClients(ctx context.Context) ([]*auth.RegisteredClient, error) {
	ctx, cancel := timeout(ctx)
	defer cancel()
	rows, err := s.pool.Query(ctx, "SELECT record FROM clients ORDER BY client_id")
	if err != nil {
		return nil, err
	}
	var out []*auth.RegisteredClient
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			rows.Close()
			return nil, err
		}
		var c auth.RegisteredClient
		if err := json.Unmarshal(raw, &c); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, &c)
	}
	return out, rows.Err()
}

// --- Users ---

func (s *Store) StoreUser(ctx context.Context, user *auth.User) error {
	data, err := json.Marshal(user)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO users (user_id, record) VALUES ($1, $2)
			ON CONFLICT (user_id) DO UPDATE SET record = EXCLUDED.record`, user.ID, data); err != nil {
			return err
		}
		if user.Provider != "" && user.Issuer != "" && user.Subject != "" {
			if _, err := tx.Exec(ctx, `INSERT INTO users_by_identity (provider, issuer, subject, user_id) VALUES ($1, $2, $3, $4)
				ON CONFLICT (provider, issuer, subject) DO UPDATE SET user_id = EXCLUDED.user_id`,
				user.Provider, user.Issuer, user.Subject, user.ID); err != nil {
				return err
			}
		}
		if user.GitHubLogin != "" {
			if _, err := tx.Exec(ctx, `INSERT INTO users_by_github (login, user_id) VALUES ($1, $2)
				ON CONFLICT (login) DO UPDATE SET user_id = EXCLUDED.user_id`, user.GitHubLogin, user.ID); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) GetUser(ctx context.Context, userID string) (*auth.User, error) {
	var rec auth.User
	if err := s.getRecord(ctx, auth.ErrUserNotFound, &rec, "SELECT record FROM users WHERE user_id = $1", userID); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) GetUserByGitHubLogin(ctx context.Context, login string) (*auth.User, error) {
	var rec auth.User
	if err := s.getRecord(ctx, auth.ErrUserNotFound, &rec,
		"SELECT u.record FROM users_by_github g JOIN users u ON u.user_id = g.user_id WHERE g.login = $1", login); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) GetUserByIdentity(ctx context.Context, provider, issuer, subject string) (*auth.User, error) {
	var rec auth.User
	if err := s.getRecord(ctx, auth.ErrUserNotFound, &rec,
		`SELECT u.record FROM users_by_identity i JOIN users u ON u.user_id = i.user_id
		 WHERE i.provider = $1 AND i.issuer = $2 AND i.subject = $3`, provider, issuer, subject); err != nil {
		return nil, err
	}
	return &rec, nil
}

// ForEachUser calls fn for every user, in id order; an error from fn stops the walk and is returned.
func (s *Store) ForEachUser(ctx context.Context, fn func(*auth.User) error) error {
	ctx, cancel := timeout(ctx)
	defer cancel()
	rows, err := s.pool.Query(ctx, "SELECT record FROM users ORDER BY user_id")
	if err != nil {
		return err
	}
	// Read everything first: fn may call back into the store, and the pool may have a single connection.
	var users []*auth.User
	for rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			rows.Close()
			return err
		}
		var u auth.User
		if err := json.Unmarshal(raw, &u); err != nil {
			rows.Close()
			return err
		}
		users = append(users, &u)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, u := range users {
		if err := fn(u); err != nil {
			return err
		}
	}
	return nil
}

// --- Sessions (unused by generic-go-mcp today; kept to the interface) ---

func (s *Store) StoreSession(ctx context.Context, session *auth.AuthSession) error {
	data, err := json.Marshal(session)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `INSERT INTO sessions (session_id, record) VALUES ($1, $2)
			ON CONFLICT (session_id) DO UPDATE SET record = EXCLUDED.record`, session.SessionID, data); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO sessions_by_token (token_hash, session_id) VALUES ($1, $2)
			ON CONFLICT (token_hash) DO UPDATE SET session_id = EXCLUDED.session_id`, hashKey(session.AccessToken), session.SessionID)
		return err
	})
}

func (s *Store) GetSession(ctx context.Context, sessionID string) (*auth.AuthSession, error) {
	var rec auth.AuthSession
	if err := s.getRecord(ctx, auth.ErrSessionNotFound, &rec, "SELECT record FROM sessions WHERE session_id = $1", sessionID); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) GetSessionByAccessToken(ctx context.Context, token string) (*auth.AuthSession, error) {
	var rec auth.AuthSession
	if err := s.getRecord(ctx, auth.ErrSessionNotFound, &rec,
		"SELECT s.record FROM sessions_by_token t JOIN sessions s ON s.session_id = t.session_id WHERE t.token_hash = $1",
		hashKey(token)); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) UpdateSessionLastUsed(ctx context.Context, sessionID string, lastUsed time.Time) error {
	return s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		var raw []byte
		if err := tx.QueryRow(ctx, "SELECT record FROM sessions WHERE session_id = $1 FOR UPDATE", sessionID).Scan(&raw); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return auth.ErrSessionNotFound
			}
			return err
		}
		var rec auth.AuthSession
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		rec.LastUsedAt = lastUsed
		data, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE sessions SET record = $2 WHERE session_id = $1", sessionID, data)
		return err
	})
}

func (s *Store) DeleteSession(ctx context.Context, sessionID string) error {
	return s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		var raw []byte
		err := tx.QueryRow(ctx, "DELETE FROM sessions WHERE session_id = $1 RETURNING record", sessionID).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var rec auth.AuthSession
		if json.Unmarshal(raw, &rec) == nil {
			_, err = tx.Exec(ctx, "DELETE FROM sessions_by_token WHERE token_hash = $1", hashKey(rec.AccessToken))
		}
		return err
	})
}

// --- Pending sign-ins ---

func (s *Store) StoreAuthRequest(ctx context.Context, req *auth.PendingAuthRequest) error {
	data, err := json.Marshal(req)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO auth_requests (id, client_id, expires_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (id) DO UPDATE SET client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at, record = EXCLUDED.record`,
		req.ID, req.ClientID, nullTime(req.ExpiresAt), data)
}

func (s *Store) GetAuthRequest(ctx context.Context, id string) (*auth.PendingAuthRequest, error) {
	var rec auth.PendingAuthRequest
	if err := s.getRecord(ctx, ErrAuthRequestNotFound, &rec, "SELECT record FROM auth_requests WHERE id = $1", id); err != nil {
		return nil, err
	}
	return &rec, nil
}

func (s *Store) DeleteAuthRequest(ctx context.Context, id string) error {
	return s.exec(ctx, "DELETE FROM auth_requests WHERE id = $1", id)
}

// --- Consent ---

func (s *Store) StorePendingConsent(ctx context.Context, pc *auth.PendingConsent) error {
	data, err := json.Marshal(pc)
	if err != nil {
		return err
	}
	return s.exec(ctx, `INSERT INTO pending_consents (id, client_id, expires_at, record) VALUES ($1, $2, $3, $4)
		ON CONFLICT (id) DO UPDATE SET client_id = EXCLUDED.client_id, expires_at = EXCLUDED.expires_at, record = EXCLUDED.record`,
		pc.ID, pc.Request.ClientID, nullTime(pc.ExpiresAt), data)
}

// TakePendingConsent returns the pending consent once. In order: a missing id is ErrConsentNotFound; an expired
// one is deleted and ErrConsentExpired; a binding from another browser is ErrConsentBindingMismatch and the
// record stays; otherwise it is deleted and returned.
func (s *Store) TakePendingConsent(ctx context.Context, id, bindingHash string) (*auth.PendingConsent, error) {
	if id == "" {
		return nil, auth.ErrConsentNotFound
	}
	var out *auth.PendingConsent
	expired := false
	err := s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		var raw []byte
		if err := tx.QueryRow(ctx, "SELECT record FROM pending_consents WHERE id = $1 FOR UPDATE", id).Scan(&raw); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return auth.ErrConsentNotFound
			}
			return err
		}
		var rec auth.PendingConsent
		if err := json.Unmarshal(raw, &rec); err != nil {
			return err
		}
		if time.Now().After(rec.ExpiresAt) {
			expired = true
			_, err := tx.Exec(ctx, "DELETE FROM pending_consents WHERE id = $1", id)
			return err
		}
		if subtle.ConstantTimeCompare([]byte(rec.BindingHash), []byte(bindingHash)) != 1 {
			return auth.ErrConsentBindingMismatch // rolls back: the record stays for the right browser
		}
		if _, err := tx.Exec(ctx, "DELETE FROM pending_consents WHERE id = $1", id); err != nil {
			return err
		}
		out = &rec
		return nil
	})
	if err != nil {
		return nil, err
	}
	if expired {
		return nil, auth.ErrConsentExpired
	}
	return out, nil
}

func (s *Store) StoreConsent(ctx context.Context, userID, clientID string) error {
	return s.exec(ctx, "INSERT INTO consents (user_id, client_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", userID, clientID)
}

func (s *Store) HasConsent(ctx context.Context, userID, clientID string) (bool, error) {
	ctx, cancel := timeout(ctx)
	defer cancel()
	var ok bool
	err := s.pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM consents WHERE user_id = $1 AND client_id = $2)", userID, clientID).Scan(&ok)
	return ok, err
}

// --- Sweeping ---

// sweepTables hold records with an expiry and a client.
var sweepTables = []string{"auth_requests", "pending_consents", "auth_codes", "access_tokens", "refresh_tokens"}

// Sweep removes expired records, then dynamically registered clients older than unusedClientAge that nothing
// refers to (no live record, no remembered consent), and returns how many it removed. It matches generic-go-mcp's
// BoltDB sweep. One replica sweeps at a time: the others find the lock taken and return 0.
func (s *Store) Sweep(ctx context.Context, now time.Time, unusedClientAge time.Duration) (int, error) {
	removed := 0
	err := s.inTx(ctx, func(ctx context.Context, tx pgx.Tx) error {
		var got bool
		if err := tx.QueryRow(ctx, "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))", s.lock).Scan(&got); err != nil {
			return err
		}
		if !got {
			return nil
		}
		for _, t := range sweepTables {
			tag, err := tx.Exec(ctx, "DELETE FROM "+t+" WHERE expires_at < $1", now)
			if err != nil {
				return err
			}
			removed += int(tag.RowsAffected())
		}
		tag, err := tx.Exec(ctx, `DELETE FROM clients c WHERE NOT c.is_static AND c.created_at < $1
			AND NOT EXISTS (SELECT 1 FROM auth_requests r WHERE r.client_id = c.client_id)
			AND NOT EXISTS (SELECT 1 FROM pending_consents r WHERE r.client_id = c.client_id)
			AND NOT EXISTS (SELECT 1 FROM auth_codes r WHERE r.client_id = c.client_id)
			AND NOT EXISTS (SELECT 1 FROM access_tokens r WHERE r.client_id = c.client_id)
			AND NOT EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.client_id = c.client_id)
			AND NOT EXISTS (SELECT 1 FROM consents r WHERE r.client_id = c.client_id)`, now.Add(-unusedClientAge))
		if err != nil {
			return err
		}
		removed += int(tag.RowsAffected())
		return nil
	})
	if err != nil {
		return 0, err
	}
	return removed, nil
}
