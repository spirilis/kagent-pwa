package identity

import (
	"encoding/json"
	"slices"
	"testing"
)

func TestNewOIDC(t *testing.T) {
	u, err := New(Facts{
		Provider: "corp", Issuer: "https://idp.example.com", Subject: "00u1abc",
		Username: "eric", Email: "eric@example.com", EmailVerified: true,
		Groups: []string{"sre", "admins", "sre", " "},
	})
	if err != nil {
		t.Fatal(err)
	}
	if u.APIGroup != "auth.kagent.dev" || u.Kind != "User" || u.Name != "corp:00u1abc" {
		t.Fatalf("subject = %+v", u.Ref())
	}
	want := []string{"auth.kagent.dev:authenticated", "corp:admins", "corp:sre"}
	if !slices.Equal(u.Groups, want) {
		t.Fatalf("groups = %v, want %v", u.Groups, want)
	}
	b, _ := json.Marshal(u.Ref())
	if string(b) != `{"apiGroup":"auth.kagent.dev","kind":"User","name":"corp:00u1abc"}` {
		t.Fatalf("ref json = %s", b)
	}
}

func TestNewGitHubUsesLoginAsID(t *testing.T) {
	u, err := New(Facts{Provider: "github", Issuer: "https://github.com", Subject: "12345", ID: "spirilis"})
	if err != nil || u.Name != "github:spirilis" || u.Subject != "12345" {
		t.Fatalf("u=%+v err=%v", u, err)
	}
}

func TestNewRefuses(t *testing.T) {
	for _, f := range []Facts{
		{Provider: "", Subject: "x"},
		{Provider: "corp", Subject: ""},
		{Provider: "sys:tem", Subject: "x"},
		{Provider: "system", Subject: "serviceaccount:kube-system:default"},
		// Whatever the controller might key the user by must not look like a service account.
		{Provider: "corp", Subject: "system:serviceaccount:kagent:k8s-agent"},
		{Provider: "corp", Subject: "1234", Username: "System:ServiceAccount:kagent:x"},
		{Provider: "corp", Subject: "1234", Email: "system:x@example.com"},
		{Provider: "corp", Subject: "1234", ID: "system:masters"},
	} {
		if _, err := New(f); err == nil {
			t.Errorf("New(%+v) succeeded", f)
		}
	}
}
