// Package kube is the little of the Kubernetes API kagent-pwa calls itself: reading an EgressPolicy (for its
// uid) and writing the Secret that holds credentials typed into the UI. Everything else goes through the kagent
// controller. It speaks plain REST with the pod's ServiceAccount token, so the binary needs no client-go.
//
// The controller's EgressPolicy RPCs carry no secret material (unlike CreateToolServer), which is why this
// server writes the Secret. Its ServiceAccount needs, in the one namespace it serves:
//
//	secrets:                       get, create, update
//	egresspolicies.api.kagent.dev: get
//
// FUTURE RBAC: this is the first write that should be the user's own, not the server's: a SubjectAccessReview
// (user=User.Name, groups=User.Groups, verb update, resource secrets) before the write, or impersonation.
package kube

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

// Paths inside a pod.
const (
	saDir     = "/var/run/secrets/kubernetes.io/serviceaccount"
	tokenFile = saDir + "/token"
	caFile    = saDir + "/ca.crt"
)

// ErrNotFound is a 404 from the API server.
var ErrNotFound = errors.New("kube: not found")

// Client calls the API server.
type Client struct {
	base      string
	http      *http.Client
	tokenFile string // re-read on every call: projected tokens rotate
}

// Options say where the API server is. All empty: in-cluster (KUBERNETES_SERVICE_HOST and the
// ServiceAccount files). URL set: that API server (development, tests), with an optional token file and CA.
type Options struct {
	URL       string
	TokenFile string
	CAFile    string
}

// New returns a client, or an error when no API server is configured or reachable by config.
func New(o Options) (*Client, error) {
	if o.URL == "" {
		host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
		if host == "" || port == "" {
			return nil, errors.New("kube: not in a cluster and no kube.url configured")
		}
		o.URL = "https://" + net.JoinHostPort(host, port)
		if o.TokenFile == "" {
			o.TokenFile = tokenFile
		}
		if o.CAFile == "" {
			o.CAFile = caFile
		}
	}
	u, err := url.Parse(o.URL)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, fmt.Errorf("kube: bad API server URL %q", o.URL)
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if o.CAFile != "" {
		pem, err := os.ReadFile(o.CAFile)
		if err != nil {
			return nil, fmt.Errorf("kube: %w", err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("kube: no certificates in %s", o.CAFile)
		}
		tr.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &Client{base: strings.TrimRight(o.URL, "/"), http: &http.Client{Transport: tr, Timeout: 15 * time.Second}, tokenFile: o.TokenFile}, nil
}

// Status is the API server's error body.
type Status struct {
	Message string `json:"message"`
	Reason  string `json:"reason"`
	Code    int    `json:"code"`
}

// APIError is a non-2xx answer.
type APIError struct {
	Code   int
	Status Status
}

func (e *APIError) Error() string {
	if e.Status.Message != "" {
		return fmt.Sprintf("kube: %d %s", e.Code, e.Status.Message)
	}
	return fmt.Sprintf("kube: HTTP %d", e.Code)
}

func (e *APIError) Is(target error) bool {
	return target == ErrNotFound && e.Code == http.StatusNotFound
}

func (c *Client) do(ctx context.Context, method, path, contentType string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	if in != nil {
		req.Header.Set("Content-Type", contentType)
	}
	if c.tokenFile != "" {
		tok, err := os.ReadFile(c.tokenFile)
		if err != nil {
			return fmt.Errorf("kube: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("kube: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("kube: %w", err)
	}
	if resp.StatusCode/100 != 2 {
		e := &APIError{Code: resp.StatusCode}
		_ = json.Unmarshal(raw, &e.Status)
		return e
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

// ObjectMeta is the part of metadata this package reads and writes.
type ObjectMeta struct {
	Name            string            `json:"name,omitempty"`
	Namespace       string            `json:"namespace,omitempty"`
	UID             string            `json:"uid,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	OwnerReferences []OwnerReference  `json:"ownerReferences,omitempty"`
}

// OwnerReference makes the Secret go away with its EgressPolicy.
type OwnerReference struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	UID        string `json:"uid"`
}

// Secret is an Opaque Secret. Data values are raw bytes (base64 on the wire, as encoding/json does for
// []byte).
type Secret struct {
	APIVersion string            `json:"apiVersion,omitempty"`
	Kind       string            `json:"kind,omitempty"`
	Metadata   ObjectMeta        `json:"metadata"`
	Type       string            `json:"type,omitempty"`
	Data       map[string][]byte `json:"data,omitempty"`
}

// EgressPolicyMeta reads an EgressPolicy's metadata (its uid, for the owner reference).
func (c *Client) EgressPolicyMeta(ctx context.Context, namespace, name string) (ObjectMeta, error) {
	var out struct {
		Metadata ObjectMeta `json:"metadata"`
	}
	err := c.do(ctx, http.MethodGet, "/apis/api.kagent.dev/v1alpha3/namespaces/"+url.PathEscape(namespace)+"/egresspolicies/"+url.PathEscape(name), "", nil, &out)
	return out.Metadata, err
}

// GetSecret reads a Secret.
func (c *Client) GetSecret(ctx context.Context, namespace, name string) (*Secret, error) {
	var s Secret
	if err := c.do(ctx, http.MethodGet, secretPath(namespace, name), "", nil, &s); err != nil {
		return nil, err
	}
	return &s, nil
}

// CreateSecret creates s.
func (c *Client) CreateSecret(ctx context.Context, s *Secret) error {
	s.APIVersion, s.Kind = "v1", "Secret"
	return c.do(ctx, http.MethodPost, "/api/v1/namespaces/"+url.PathEscape(s.Metadata.Namespace)+"/secrets", "application/json", s, nil)
}

// ReplaceSecret writes s whole (PUT), guarded by its resourceVersion: a concurrent change is a 409, never
// a lost update.
func (c *Client) ReplaceSecret(ctx context.Context, s *Secret) error {
	s.APIVersion, s.Kind = "v1", "Secret"
	return c.do(ctx, http.MethodPut, secretPath(s.Metadata.Namespace, s.Metadata.Name), "application/json", s, nil)
}

func secretPath(namespace, name string) string {
	return "/api/v1/namespaces/" + url.PathEscape(namespace) + "/secrets/" + url.PathEscape(name)
}
