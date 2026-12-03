package kube

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestClientTalksREST(t *testing.T) {
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.Method+" "+r.URL.Path+" "+r.Header.Get("Authorization"))
		switch {
		case r.URL.Path == "/apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/p":
			_, _ = w.Write([]byte(`{"metadata":{"name":"p","uid":"u-1"}}`))
		case r.Method == http.MethodGet:
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"kind":"Status","message":"secrets \"s\" not found","reason":"NotFound","code":404}`))
		case r.Method == http.MethodPost:
			var s Secret
			_ = json.NewDecoder(r.Body).Decode(&s)
			if string(s.Data["k"]) != "v" || s.Kind != "Secret" || r.Header.Get("Content-Type") != "application/json" {
				w.WriteHeader(400)
				return
			}
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()
	tok := filepath.Join(t.TempDir(), "token")
	_ = os.WriteFile(tok, []byte("tok-1\n"), 0o600)
	c, err := New(Options{URL: srv.URL, TokenFile: tok})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	m, err := c.EgressPolicyMeta(ctx, "kagent", "p")
	if err != nil || m.UID != "u-1" {
		t.Fatalf("meta %+v %v", m, err)
	}
	if _, err := c.GetSecret(ctx, "kagent", "s"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("get: %v", err)
	}
	if err := c.CreateSecret(ctx, &Secret{Metadata: ObjectMeta{Name: "s", Namespace: "kagent"}, Data: map[string][]byte{"k": []byte("v")}}); err != nil {
		t.Fatal(err)
	}
	if got[0] != "GET /apis/api.kagent.dev/v1alpha3/namespaces/kagent/egresspolicies/p Bearer tok-1" || got[2] != "POST /api/v1/namespaces/kagent/secrets Bearer tok-1" {
		t.Errorf("requests: %q", got)
	}
}

func TestNewNeedsAServer(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	if _, err := New(Options{}); err == nil {
		t.Error("no cluster and no URL accepted")
	}
	if _, err := New(Options{URL: "ftp://x"}); err == nil {
		t.Error("bad scheme accepted")
	}
}
