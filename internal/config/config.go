// Package config reads kagent-pwa's YAML config (KAGENT_PWA_CONFIG or --config) with environment
// overrides for the simple settings. OAuth providers and access rules are generic-go-mcp's own
// AuthConfig, under auth.oauth.
package config

import (
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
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
	// CredentialProviders are the names the egress form offers for a credential provider rule; empty: the user types
	// one. Only a convenience: a name off the list is not refused, here or by kagent.
	CredentialProviders []string `yaml:"credentialProviders"`

	Kube   Kube   `yaml:"kube"`
	Titler Titler `yaml:"titler"`
	Pod    Pod    `yaml:"pod"`
}

// Pod is this replica, from the downward API: the leader names itself in the titler Lease by Name and
// other replicas forward title requests to its IP.
type Pod struct {
	Name string `yaml:"name"`
	IP   string `yaml:"ip"`
}

// Titler names the agent that writes chat titles and how the server runs it. The browser asks the server to
// title a chat; the server (one replica, elected by Lease) sends the titler agent the chat's last exchanges in the
// user's own titler chat and saves the reply as the chat's name. Empty Agent turns titling off.
type Titler struct {
	Agent            string        `yaml:"agent"`            // an Agent in Namespace
	MaxConcurrent    int           `yaml:"maxConcurrent"`    // titler turns running at once, all users (default 10)
	MaxQueuedPerUser int           `yaml:"maxQueuedPerUser"` // a user's queued or running requests (default 5)
	PollIntervalMs   int           `yaml:"pollIntervalMs"`   // the browser's status poll, 500-60000 (default 2000)
	RotateAfter      int           `yaml:"rotateAfter"`      // turns in one titler chat before a new one (default 10)
	KeepRetired      int           `yaml:"keepRetired"`      // full titler chats kept per user (default 1; 0 keeps none)
	GCInterval       time.Duration `yaml:"gcInterval"`       // titler chat cleanup (default 10m)
	LeaseName        string        `yaml:"leaseName"`        // the Lease electing the titling replica (default kagent-pwa-titler)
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
	// UserIDMap (insecure mode only) translates a signed-in user ("github:alice") to the X-User-Id sent for
	// them, e.g. admin@kagent.dev, the controller's fallback for a kagent UI that sends no user id.
	UserIDMap map[string]string `yaml:"userIdMap"`
}

// Auth is sign-in.
type Auth struct {
	DevNoAuth bool  `yaml:"devNoAuth"` // local development only
	Local     Local `yaml:"local"`
	// OAuth is generic-go-mcp's AuthConfig. Its storage holds OAuth state (clients, sign-ins, tokens): a BoltDB
	// file one process opens (storage.dbPath, the default), or a directory several replicas share on one volume
	// (storage.type file, storage.dir).
	OAuth mcpconfig.AuthConfig `yaml:"oauth"`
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
	// KeepRetired's default is set here, not in defaults(): 0 is a value an operator may choose (keep no
	// retired titler chat), so it cannot also mean "unset".
	c := &Config{Listen: ":8080", MetricsListen: ":9090", Titler: Titler{KeepRetired: 1}}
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
	env("NAMESPACE", &c.Namespace)
	env("KUBE_URL", &c.Kube.URL)
	env("TITLER_AGENT", &c.Titler.Agent)
	env("TITLER_LEASE_NAME", &c.Titler.LeaseName)
	env("POD_NAME", &c.Pod.Name)
	env("POD_IP", &c.Pod.IP)
	var bad error
	envInt := func(key string, dst *int) {
		if v := os.Getenv("KAGENT_PWA_" + key); v != "" {
			n, err := strconv.Atoi(v)
			if err != nil {
				bad = fmt.Errorf("KAGENT_PWA_%s: %q is not a number", key, v)
				return
			}
			*dst = n
		}
	}
	envInt("TITLER_MAX_CONCURRENT", &c.Titler.MaxConcurrent)
	envInt("TITLER_MAX_QUEUED_PER_USER", &c.Titler.MaxQueuedPerUser)
	envInt("TITLER_POLL_INTERVAL_MS", &c.Titler.PollIntervalMs)
	envInt("TITLER_ROTATE_AFTER", &c.Titler.RotateAfter)
	envInt("TITLER_KEEP_RETIRED", &c.Titler.KeepRetired)
	if v := os.Getenv("KAGENT_PWA_TITLER_GC_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil {
			bad = fmt.Errorf("KAGENT_PWA_TITLER_GC_INTERVAL: %w", err)
		}
		c.Titler.GCInterval = d
	}
	if bad != nil {
		return nil, bad
	}
	if os.Getenv("KAGENT_PWA_DEV_NO_AUTH") == "true" {
		c.Auth.DevNoAuth = true
	}
	if c.Controller.URL == "" {
		c.Controller.URL = "http://kagent-controller.kagent:8083"
	}
	if c.Namespace == "" {
		c.Namespace = "kagent"
	}
	if c.Controller.Identity.Mode == "" {
		c.Controller.Identity.Mode = "trusted-proxy"
	}
	if err := c.Titler.defaults(); err != nil {
		return nil, err
	}
	if err := checkProviders(c.CredentialProviders); err != nil {
		return nil, err
	}
	return c, nil
}

// providerName is the EgressPolicy CRD's pattern for credentialProvider.name.
var providerName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$`)

// checkProviders refuses names kagent would refuse in every policy.
func checkProviders(names []string) error {
	seen := map[string]bool{}
	for _, n := range names {
		switch {
		case len(n) > 253 || !providerName.MatchString(n):
			return fmt.Errorf("credentialProviders: %q must be a lowercase DNS name", n)
		case n == "k8s.io" || n == "kagent.dev" || strings.HasSuffix(n, ".kagent.dev"):
			return fmt.Errorf("credentialProviders: %q is reserved by kagent", n)
		case seen[n]:
			return fmt.Errorf("credentialProviders: %q is listed twice", n)
		}
		seen[n] = true
	}
	return nil
}

// defaults fills unset titler settings and checks the rest.
func (t *Titler) defaults() error {
	def := func(v *int, d int) {
		if *v == 0 {
			*v = d
		}
	}
	def(&t.MaxConcurrent, 10)
	def(&t.MaxQueuedPerUser, 5)
	def(&t.PollIntervalMs, 2000)
	def(&t.RotateAfter, 10)
	if t.GCInterval == 0 {
		t.GCInterval = 10 * time.Minute
	}
	if t.LeaseName == "" {
		t.LeaseName = "kagent-pwa-titler"
	}
	switch {
	case t.MaxConcurrent < 1, t.MaxQueuedPerUser < 1, t.RotateAfter < 1, t.KeepRetired < 0:
		return fmt.Errorf("titler: maxConcurrent, maxQueuedPerUser and rotateAfter must be at least 1, keepRetired at least 0")
	case t.MaxQueuedPerUser > 20:
		return fmt.Errorf("titler.maxQueuedPerUser must be at most 20 (the browser checks on at most 20 chats per poll)")
	case t.PollIntervalMs < 500 || t.PollIntervalMs > 60000:
		return fmt.Errorf("titler.pollIntervalMs must be 500-60000, not %d", t.PollIntervalMs)
	case t.GCInterval < time.Minute:
		return fmt.Errorf("titler.gcInterval must be at least 1m, not %s", t.GCInterval)
	}
	return nil
}
