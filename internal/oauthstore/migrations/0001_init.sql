-- kagent-pwa's shared OAuth store (generic-go-mcp's auth.Storage). Every table keeps the record as JSON (the Go
-- struct's own encoding) plus the columns that queries need. Codes and tokens are keyed by the SHA-256 of their
-- value, and the value itself is blanked in the stored JSON, so a dump holds nothing usable. expires_at is NULL
-- for a record without an expiry.

CREATE TABLE auth_codes (
    code_hash  text PRIMARY KEY,
    client_id  text NOT NULL,
    expires_at timestamptz,
    record     jsonb NOT NULL
);

CREATE TABLE access_tokens (
    token_hash text PRIMARY KEY,
    client_id  text NOT NULL,
    expires_at timestamptz,
    record     jsonb NOT NULL
);

CREATE TABLE refresh_tokens (
    token_hash text PRIMARY KEY,
    client_id  text NOT NULL,
    expires_at timestamptz,
    record     jsonb NOT NULL
);

CREATE TABLE clients (
    client_id  text PRIMARY KEY,
    is_static  boolean NOT NULL,
    created_at timestamptz NOT NULL,
    record     jsonb NOT NULL
);

CREATE TABLE users (
    user_id text PRIMARY KEY,
    record  jsonb NOT NULL
);

-- Last writer wins, as in generic-go-mcp's BoltDB store: nothing is UNIQUE on users.
CREATE TABLE users_by_github (
    login   text PRIMARY KEY,
    user_id text NOT NULL
);

CREATE TABLE users_by_identity (
    provider text NOT NULL,
    issuer   text NOT NULL,
    subject  text NOT NULL,
    user_id  text NOT NULL,
    PRIMARY KEY (provider, issuer, subject)
);

CREATE TABLE sessions (
    session_id text PRIMARY KEY,
    record     jsonb NOT NULL
);

CREATE TABLE sessions_by_token (
    token_hash text PRIMARY KEY,
    session_id text NOT NULL
);

CREATE TABLE auth_requests (
    id         text PRIMARY KEY,
    client_id  text NOT NULL,
    expires_at timestamptz,
    record     jsonb NOT NULL
);

CREATE TABLE pending_consents (
    id         text PRIMARY KEY,
    client_id  text NOT NULL,
    expires_at timestamptz,
    record     jsonb NOT NULL
);

CREATE TABLE consents (
    user_id   text NOT NULL,
    client_id text NOT NULL,
    PRIMARY KEY (user_id, client_id)
);

CREATE INDEX auth_codes_expires_at ON auth_codes (expires_at);
CREATE INDEX access_tokens_expires_at ON access_tokens (expires_at);
CREATE INDEX refresh_tokens_expires_at ON refresh_tokens (expires_at);
CREATE INDEX auth_requests_expires_at ON auth_requests (expires_at);
CREATE INDEX pending_consents_expires_at ON pending_consents (expires_at);
CREATE INDEX consents_client_id ON consents (client_id);
