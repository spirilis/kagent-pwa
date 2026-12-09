// Package upstream names the signed-in user to the kagent controller the way the controller's
// configured auth mode expects (config server.auth.mode in kagent's Helm values):
//
//   - trusted-proxy: one "Authorization: Bearer <JWT>". The controller reads the claims without checking
//     the signature (it trusts the proxy in front of it, as it trusts oauth2-proxy) and takes the user
//     from server.auth.userIdClaim. Its principal is then (iss, that claim). The token carries the same
//     claims an oauth2-proxy ID token would (iss = the IdP's issuer, sub, email, ...), so a user's chats and
//     schedules are the same ones they see in kagent's own UI behind oauth2-proxy and the same IdP.
//   - insecure: "x-user-id: <the same value>".
//
// The JWT is forwarded by the controller to agents (and to MCP servers and models with tokenPassthrough),
// so it is short-lived and minimal. It is HMAC-signed with a key that never leaves this process, so it is
// honest about being unverifiable: nothing downstream can mistake it for the IdP's own token.
package upstream

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/spirilis/kagent-pwa/internal/identity"
)

// Modes.
const (
	ModeTrustedProxy = "trusted-proxy"
	ModeInsecure     = "insecure"
)

// Asserter sets the identity headers on a request to the controller.
type Asserter struct {
	Mode        string
	UserIDClaim string        // must equal the controller's server.auth.userIdClaim; default "sub"
	TTL         time.Duration // JWT lifetime; default 5m
	Audience    string        // optional aud claim
	// UserIDMap, insecure mode only: the X-User-Id for a signed-in user, by identity.User.Name (see UseUserIDMap).
	UserIDMap map[string]string
	key       []byte
	now       func() time.Time
}

// New validates the mode and makes a fresh signing key.
func New(mode, userIDClaim string) (*Asserter, error) {
	if mode != ModeTrustedProxy && mode != ModeInsecure {
		return nil, fmt.Errorf("controller.identity.mode must be %q or %q, not %q", ModeTrustedProxy, ModeInsecure, mode)
	}
	if userIDClaim == "" {
		userIDClaim = "sub"
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	return &Asserter{Mode: mode, UserIDClaim: userIDClaim, TTL: 5 * time.Minute, key: key, now: time.Now}, nil
}

// Claims are what the controller (and everything it forwards to) sees about the user. email is present
// only when the provider verified it: with userIdClaim=email an unverified address would let a user pick
// someone else's identity.
func (a *Asserter) Claims(u identity.User) map[string]any {
	now := a.now()
	c := map[string]any{
		"iss": u.Issuer, "sub": u.Subject,
		"iat": now.Unix(), "exp": now.Add(a.TTL).Unix(),
		// Not an IdP claim: the app's own subject, for whoever later wants RBAC by it.
		"kagent.dev/user": u.Name,
	}
	if u.Email != "" && u.EmailVerified {
		c["email"], c["email_verified"] = u.Email, true
	}
	if u.Username != "" {
		c["preferred_username"] = u.Username
	}
	if u.DisplayName != "" {
		c["name"] = u.DisplayName
	}
	if len(u.ProviderGroups) > 0 {
		c["groups"] = u.ProviderGroups
	}
	if a.Audience != "" {
		c["aud"] = a.Audience
	}
	return c
}

// UseUserIDMap translates users to controller user ids: each key is a signed-in user's name
// ("github:alice", "corp:00u1", "local:bob") and its value the X-User-Id sent for them; users not in the map keep
// their own id. Chats and schedules are per user in kagent, so this lines a user up with what a kagent UI that
// sends no X-User-Id filed under the controller's fallback (admin@kagent.dev), or under another id. Insecure
// mode only: a trusted-proxy JWT keeps the real identity.
func (a *Asserter) UseUserIDMap(m map[string]string) error {
	if len(m) == 0 {
		return nil
	}
	if a.Mode != ModeInsecure {
		return fmt.Errorf("controller.identity.userIdMap needs mode %q (the mode is %q)", ModeInsecure, a.Mode)
	}
	for k, v := range m {
		if k == "" || v == "" {
			return fmt.Errorf("controller.identity.userIdMap: empty user or id in %q: %q", k, v)
		}
	}
	a.UserIDMap = m
	return nil
}

// UserID is the value the controller will key the user by: the userIdClaim, falling back to sub (the
// controller's own fallback).
func (a *Asserter) UserID(u identity.User) string {
	v, _ := a.UserIDFrom(u)
	return v
}

// UserIDFrom is UserID plus the claim it came from: userIdClaim, or sub when the user has no such claim
// (a local user has no email, an unverified email is never asserted).
func (a *Asserter) UserIDFrom(u identity.User) (value, claim string) {
	if v, ok := a.UserIDMap[u.Name]; ok {
		return v, "map"
	}
	if v, ok := a.Claims(u)[a.UserIDClaim].(string); ok && v != "" {
		return v, a.UserIDClaim
	}
	return u.Subject, "sub"
}

// Apply sets the identity headers on h. Callers strip any client-supplied identity headers first.
func (a *Asserter) Apply(h http.Header, u identity.User) error {
	k, v, err := a.Header(u)
	if err != nil {
		return err
	}
	h.Set(k, v)
	return nil
}

// Header is the one identity header for u (name and value): X-User-Id in insecure mode, else Authorization with
// a fresh JWT. The server's own gRPC calls send it as metadata.
func (a *Asserter) Header(u identity.User) (string, string, error) {
	if a.Mode == ModeInsecure {
		return "X-User-Id", a.UserID(u), nil
	}
	tok, err := a.token(u)
	if err != nil {
		return "", "", err
	}
	return "Authorization", "Bearer " + tok, nil
}

func (a *Asserter) token(u identity.User) (string, error) {
	enc := base64.RawURLEncoding
	header, _ := json.Marshal(map[string]string{"alg": "HS256", "typ": "JWT", "kid": "kagent-pwa"})
	body, err := json.Marshal(a.Claims(u))
	if err != nil {
		return "", err
	}
	signing := enc.EncodeToString(header) + "." + enc.EncodeToString(body)
	mac := hmac.New(sha256.New, a.key)
	mac.Write([]byte(signing))
	return signing + "." + enc.EncodeToString(mac.Sum(nil)), nil
}

// DecodeClaims reads a JWT's claims without verifying it (tests and diagnostics only).
func DecodeClaims(tok string) (map[string]any, error) {
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return nil, fmt.Errorf("not a JWT")
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var c map[string]any
	return c, json.Unmarshal(raw, &c)
}
