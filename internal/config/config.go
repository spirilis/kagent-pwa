// Package config reads kagent-pwa's YAML config (KAGENT_PWA_CONFIG or --config) with environment
// overrides for the simple settings. OAuth providers and access rules are generic-go-mcp's own
// AuthConfig, under auth.oauth.
package config

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	mcpconfig "github.com/spirilis/generic-go-mcp/config"
	"gopkg.in/yaml.v3"
)

// Config is the whole file.
type Config struct {
	Listen        string     `yaml:"listen"`
	MetricsListen string     `yaml:"metricsListen"`
	Controller    Controller `yaml:"controller"`
	Auth          Auth       `yaml:"auth"`
	UI            UI         `yaml:"ui"`
	// Namespace is the one namespace the app works in (agents, tools, egress policies, typed-in secrets).
	Namespace string `yaml:"namespace"`
	Kube      Kube   `yaml:"kube"`
}

// Kube is the Kubernetes API, used only to write the Secrets behind typed-in egress credentials. Empty:
// in-cluster (the pod's ServiceAccount). Disabled turns the feature off.
type Kube struct {
	URL       string `yaml:"url"`
	TokenFile string `yaml:"tokenFile"`
	CAFile    string `yaml:"caFile"`
	Disabled  bool   `yaml:"disabled"`
}

// Controller is where the kagent controller is and how to name users to it.
type Controller struct {
	URL      string   `yaml:"url"` // http://kagent-controller.kagent:8083
	Identity Identity `yaml:"identity"`
}

// Identity mirrors the controller's server.auth settings.
type Identity struct {
	Mode        string `yaml:"mode"`        // trusted-proxy | insecure (the controller's server.auth.mode)
	UserIDClaim string `yaml:"userIdClaim"` // the controller's server.auth.userIdClaim (default sub)
	LocalIssuer string `yaml:"localIssuer"` // iss asserted for local users (default kagent-pwa)
	Audience    string `yaml:"audience"`    // optional aud claim
}

// Auth is sign-in.
type Auth struct {
	DevNoAuth bool                 `yaml:"devNoAuth"` // local development only
	Local     Local                `yaml:"local"`
	OAuth     mcpconfig.AuthConfig `yaml:"oauth"`
	// OAuthStore moves OAuth state (clients, sign-ins, tokens) out of oauth.storage.dbPath's BoltDB file, which
	// one process at a time can open, into PostgreSQL that several replicas share.
	OAuthStore OAuthStore `yaml:"oauthStore"`
}

// OAuthStore picks where OAuth state lives. With no postgres.dsnFile it stays in BoltDB.
type OAuthStore struct {
	Postgres Postgres `yaml:"postgres"`
}

// Postgres is the shared OAuth store (deploy/postgres/setup.sql creates the roles and the schema). The
// connection strings are read from files (mounted Secrets).
type Postgres struct {
	DSNFile      string `yaml:"dsnFile"`      // the read/write login
	Role         string `yaml:"role"`         // the role it assumes, e.g. kagent_pwa_readwrite
	OwnerDSNFile string `yaml:"ownerDsnFile"` // optional: the login that runs migrations
	OwnerRole    string `yaml:"ownerRole"`    // e.g. kagent_pwa_owner
	Schema       string `yaml:"schema"`       // default kagent_pwa
}

// Local is optional username/password sign-in.
type Local struct {
	UsersFile      string        `yaml:"usersFile"`      // htpasswd-style name:<bcrypt> lines
	SessionKeyFile string        `yaml:"sessionKeyFile"` // 32+ random bytes shared by replicas
	SessionTTL     time.Duration `yaml:"sessionTTL"`     // default 168h
}

// UI settings.
type UI struct {
	OAuthClientID string `yaml:"oauthClientId"` // default kagent-pwa-ui
}

// Load reads path (optional) and applies environment overrides and defaults.
func Load(path string) (*Config, error) {
	c := &Config{Listen: ":8080", MetricsListen: ":9090"}
	if path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		dec := yaml.NewDecoder(strings.NewReader(string(raw)))
		dec.KnownFields(true)
		if err := dec.Decode(c); err != nil && !errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("%s: %w", path, err)
		}
	}
	env := func(key string, dst *string) {
		if v := os.Getenv("KAGENT_PWA_" + key); v != "" {
			*dst = v
		}
	}
	env("LISTEN", &c.Listen)
	env("METRICS_LISTEN", &c.MetricsListen)
	env("CONTROLLER_URL", &c.Controller.URL)
	env("IDENTITY_MODE", &c.Controller.Identity.Mode)
	env("USER_ID_CLAIM", &c.Controller.Identity.UserIDClaim)
	env("LOCAL_USERS_FILE", &c.Auth.Local.UsersFile)
	env("SESSION_KEY_FILE", &c.Auth.Local.SessionKeyFile)
	env("OAUTH_POSTGRES_DSN_FILE", &c.Auth.OAuthStore.Postgres.DSNFile)
	env("NAMESPACE", &c.Namespace)
	env("KUBE_URL", &c.Kube.URL)
	if os.Getenv("KAGENT_PWA_DEV_NO_AUTH") == "true" {
		c.Auth.DevNoAuth = true
	}
	if c.Controller.URL == "" {
		c.Controller.URL = "http://kagent-controller.kagent:8083"
	}
	if c.Namespace == "" {
		c.Namespace = "kagent"
	}
	if c.Auth.OAuthStore.Postgres.Schema == "" {
		c.Auth.OAuthStore.Postgres.Schema = "kagent_pwa"
	}
	if c.Controller.Identity.Mode == "" {
		c.Controller.Identity.Mode = "trusted-proxy"
	}
	return c, nil
}
