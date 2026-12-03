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
