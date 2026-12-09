package upstream

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/spirilis/kagent-pwa/internal/identity"
)

func user(t *testing.T, verified bool) identity.User {
	t.Helper()
	u, err := identity.New(identity.Facts{
		Provider: "corp", Issuer: "https://idp.example.com", Subject: "00u1", Username: "eric",
		Email: "eric@example.com", EmailVerified: verified, Groups: []string{"sre"},
	})
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestTrustedProxyMirrorsIdPClaims(t *testing.T) {
	a, err := New(ModeTrustedProxy, "email")
	if err != nil {
		t.Fatal(err)
	}
	a.now = func() time.Time { return time.Unix(1000, 0) }
	h := http.Header{}
	if err := a.Apply(h, user(t, true)); err != nil {
		t.Fatal(err)
	}
	tok, ok := strings.CutPrefix(h.Get("Authorization"), "Bearer ")
	if !ok {
		t.Fatalf("no bearer: %v", h)
	}
	c, err := DecodeClaims(tok)
	if err != nil {
		t.Fatal(err)
	}
	if c["iss"] != "https://idp.example.com" || c["sub"] != "00u1" || c["email"] != "eric@example.com" ||
		c["exp"].(float64) != 1300 || c["kagent.dev/user"] != "corp:00u1" {
		t.Fatalf("claims = %v", c)
	}
	if h.Get("X-User-Id") != "" {
		t.Fatal("trusted-proxy must not send x-user-id")
	}
}

func TestUnverifiedEmailIsNotAsserted(t *testing.T) {
	a, _ := New(ModeTrustedProxy, "email")
	u := user(t, false)
	if _, has := a.Claims(u)["email"]; has {
		t.Fatal("unverified email asserted")
	}
	if a.UserID(u) != "00u1" {
		t.Fatalf("UserID = %q, want the sub fallback", a.UserID(u))
	}
}

func TestInsecureSendsUserID(t *testing.T) {
	a, _ := New(ModeInsecure, "email")
	h := http.Header{}
	if err := a.Apply(h, user(t, true)); err != nil {
		t.Fatal(err)
	}
	if h.Get("X-User-Id") != "eric@example.com" || h.Get("Authorization") != "" {
		t.Fatalf("headers = %v", h)
	}
}

func TestBadMode(t *testing.T) {
	if _, err := New("oauth2-proxy", ""); err == nil {
		t.Fatal("accepted an unknown mode")
	}
}

// The translation map renames listed users for the controller, in insecure mode only.
func TestUserIDMap(t *testing.T) {
	alice := identity.User{Name: "github:alice", Issuer: "https://github.com", Subject: "4242"}
	bob := identity.User{Name: "github:bob", Issuer: "https://github.com", Subject: "77"}
	a, err := New(ModeInsecure, "sub")
	if err != nil {
		t.Fatal(err)
	}
	if err := a.UseUserIDMap(map[string]string{"github:alice": "admin@kagent.dev"}); err != nil {
		t.Fatal(err)
	}
	if id, from := a.UserIDFrom(alice); id != "admin@kagent.dev" || from != "map" {
		t.Errorf("alice: UserIDFrom = %q, %q", id, from)
	}
	h := http.Header{}
	if err := a.Apply(h, alice); err != nil || h.Get("X-User-Id") != "admin@kagent.dev" {
		t.Errorf("alice: X-User-Id = %q, %v", h.Get("X-User-Id"), err)
	}
	if id, from := a.UserIDFrom(bob); id != "77" || from != "sub" {
		t.Errorf("bob (not mapped): UserIDFrom = %q, %q", id, from)
	}
	if err := a.UseUserIDMap(map[string]string{"github:alice": ""}); err == nil {
		t.Error("an empty id was accepted")
	}
	tp, _ := New(ModeTrustedProxy, "sub")
	if err := tp.UseUserIDMap(map[string]string{"github:alice": "admin@kagent.dev"}); err == nil {
		t.Error("trusted-proxy mode accepted a user id map")
	}
	if err := tp.UseUserIDMap(nil); err != nil || tp.UserID(alice) != "4242" {
		t.Errorf("no map: %v, UserID %q", err, tp.UserID(alice))
	}
}
