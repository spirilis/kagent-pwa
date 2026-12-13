package authn

import (
	"testing"

	"github.com/spirilis/generic-go-mcp/auth"

	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// An OAuth principal, mapped to a User and asserted upstream, carries the claims oauth2-proxy would have sent
// for the same person: the IdP's issuer and subject, and the email only when the IdP verified it. That is what
// lines a user's chats and schedules up with kagent's own UI.
func TestPrincipalsAssertTheIdPIdentity(t *testing.T) {
	a := &Authenticator{issuers: map[string]string{"github": "https://github.com", "corp": "https://sso.example.com/realms/corp"}}
	cases := []struct {
		name      string
		p         auth.Principal
		claim     string // controller userIdClaim
		wantName  string
		wantIss   string
		wantEmail any
		wantUser  string
	}{
		{
			name:  "github, verified email, keyed by email",
			p:     auth.Principal{ID: "github:octocat", Provider: "github", Subject: "583231", Username: "octocat", Email: "octo@example.com", EmailVerified: true, Groups: []string{"acme", "acme/platform"}},
			claim: "email", wantName: "github:octocat", wantIss: "https://github.com", wantEmail: "octo@example.com", wantUser: "octo@example.com",
		},
		{
			name:  "oidc, unverified email falls back to sub",
			p:     auth.Principal{ID: "corp:9f1c", Provider: "corp", Subject: "9f1c", Username: "eve", Email: "eve@example.com"},
			claim: "email", wantName: "corp:9f1c", wantIss: "https://sso.example.com/realms/corp", wantEmail: nil, wantUser: "9f1c",
		},
		{
			name:  "oidc keyed by sub",
			p:     auth.Principal{ID: "corp:9f1c", Provider: "corp", Subject: "9f1c", Email: "eve@example.com", EmailVerified: true},
			claim: "sub", wantName: "corp:9f1c", wantIss: "https://sso.example.com/realms/corp", wantEmail: "eve@example.com", wantUser: "9f1c",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			u, err := a.userFrom(&c.p)
			if err != nil {
				t.Fatal(err)
			}
			if u.Name != c.wantName {
				t.Errorf("Name = %q, want %q", u.Name, c.wantName)
			}
			as, err := upstream.New(upstream.ModeTrustedProxy, c.claim)
			if err != nil {
				t.Fatal(err)
			}
			claims := as.Claims(u)
			if claims["iss"] != c.wantIss || claims["sub"] != c.p.Subject || claims["email"] != c.wantEmail {
				t.Errorf("claims = %v", claims)
			}
			if got := as.UserID(u); got != c.wantUser {
				t.Errorf("UserID = %q, want %q", got, c.wantUser)
			}
		})
	}
}

// A principal from a provider this server has no issuer for (one removed from the config, say) gets no
// identity: nothing is asserted upstream with an empty issuer.
func TestPrincipalOfAnUnknownProviderIsRefused(t *testing.T) {
	a := &Authenticator{issuers: map[string]string{"github": "https://github.com"}}
	if u, err := a.userFrom(&auth.Principal{ID: "gone:1", Provider: "gone", Subject: "1", Username: "x"}); err == nil {
		t.Errorf("a user came back for an unknown provider: %+v", u)
	}
}

func TestPrincipalThatLooksLikeAServiceAccountIsRefused(t *testing.T) {
	a := &Authenticator{issuers: map[string]string{"corp": "https://sso.example.com"}}
	p := auth.Principal{ID: "corp:system:serviceaccount:kagent:x", Provider: "corp", Subject: "system:serviceaccount:kagent:x"}
	if _, err := a.userFrom(&p); err == nil {
		t.Fatal("a system:serviceaccount subject was accepted")
	}
}
