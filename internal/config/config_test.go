package config

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

// The README's configuration example is the first thing anyone copies, so it must load (unknown fields are
// errors) and mean what it says.
func TestREADMEExampleLoads(t *testing.T) {
	raw, err := os.ReadFile("../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	var example string
	for _, m := range regexp.MustCompile("(?s)```yaml\n(.*?)```").FindAllStringSubmatch(string(raw), -1) {
		if regexp.MustCompile(`(?m)^controller:`).MatchString(m[1]) {
			example = m[1]
		}
	}
	if example == "" {
		t.Fatal("no yaml block with controller: in README.md")
	}
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte(example), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil {
		t.Fatalf("README example: %v", err)
	}
	if c.Controller.Identity.Mode != "trusted-proxy" || c.Controller.Identity.UserIDClaim != "email" {
		t.Errorf("identity = %+v", c.Controller.Identity)
	}
	o := c.Auth.OAuth
	if !o.Enabled || len(o.Providers) != 2 || o.Access == nil || len(o.Access.Rules) != 2 {
		t.Errorf("oauth = %+v", o)
	}
	if c.Auth.Local.UsersFile == "" || c.Auth.Local.SessionTTL.Hours() != 168 {
		t.Errorf("local = %+v", c.Auth.Local)
	}
}

func TestCredentialProviders(t *testing.T) {
	for raw, want := range map[string]int{ // -1: refused
		"":                          0,
		"credentialProviders: []\n": 0,
		"credentialProviders: [github-app.example.com, vault, notkagent.dev]\n": 3,
		"credentialProviders: [k8s.io]\n":                                       -1,
		"credentialProviders: [kagent.dev]\n":                                   -1,
		"credentialProviders: [caller-token.kagent.dev]\n":                      -1,
		"credentialProviders: ['vault.example.com:8443']\n":                     -1,
		"credentialProviders: [Vault.example.com]\n":                            -1,
		"credentialProviders: ['']\n":                                           -1,
		"credentialProviders: [vault, vault]\n":                                 -1,
	} {
		path := filepath.Join(t.TempDir(), "config.yaml")
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		c, err := Load(path)
		if (err != nil) != (want < 0) || (err == nil && len(c.CredentialProviders) != want) {
			t.Errorf("%q: config %+v, err %v, want %d", raw, c, err, want)
		}
	}
}

// The chart renders userIdMap keys with a colon (github:alice); they must decode as map keys.
func TestUserIDMapLoads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	raw := "controller:\n  identity:\n    mode: insecure\n    userIdMap:\n      github:spirilis: admin@kagent.dev\n      local:bob: bob@example.com\n"
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	m := c.Controller.Identity.UserIDMap
	if len(m) != 2 || m["github:spirilis"] != "admin@kagent.dev" || m["local:bob"] != "bob@example.com" {
		t.Errorf("userIdMap = %v", m)
	}
}

func TestTitlerAgentLoads(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("titler:\n  agent: chat-titler\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if c.Titler.Agent != "chat-titler" {
		t.Errorf("titler.agent = %q", c.Titler.Agent)
	}
	t.Setenv("KAGENT_PWA_TITLER_AGENT", "other")
	if c, _ = Load(path); c.Titler.Agent != "other" {
		t.Errorf("KAGENT_PWA_TITLER_AGENT did not override: %q", c.Titler.Agent)
	}
}

// keepRetired: 1 unless set, and 0 is a setting (keep no retired titler chat), from the file or the environment.
func TestTitlerKeepRetired(t *testing.T) {
	for _, c := range []struct {
		name, yaml, env string
		want            int
	}{
		{"no titler block", "listen: \":8080\"\n", "", 1},
		{"an empty titler block", "titler:\n", "", 1},
		{"a titler block without it", "titler:\n  agent: t\n", "", 1},
		{"0 in the file", "titler:\n  agent: t\n  keepRetired: 0\n", "", 0},
		{"3 in the file", "titler:\n  keepRetired: 3\n", "", 3},
		{"0 in the environment", "titler:\n  agent: t\n", "0", 0},
		{"the environment over the file", "titler:\n  keepRetired: 3\n", "0", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config.yaml")
			if err := os.WriteFile(path, []byte(c.yaml), 0o600); err != nil {
				t.Fatal(err)
			}
			if c.env != "" {
				t.Setenv("KAGENT_PWA_TITLER_KEEP_RETIRED", c.env)
			}
			cfg, err := Load(path)
			if err != nil {
				t.Fatal(err)
			}
			if cfg.Titler.KeepRetired != c.want {
				t.Errorf("keepRetired = %d, want %d", cfg.Titler.KeepRetired, c.want)
			}
		})
	}
	t.Setenv("KAGENT_PWA_TITLER_KEEP_RETIRED", "-1")
	if _, err := Load(""); err == nil {
		t.Error("keepRetired -1 loaded")
	}
}

func TestTitlerDefaultsAndEnv(t *testing.T) {
	c, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	tt := c.Titler
	if tt.MaxConcurrent != 10 || tt.MaxQueuedPerUser != 5 || tt.PollIntervalMs != 2000 || tt.RotateAfter != 10 ||
		tt.KeepRetired != 1 || tt.GCInterval.Minutes() != 10 || tt.LeaseName != "kagent-pwa-titler" {
		t.Errorf("defaults = %+v", tt)
	}
	t.Setenv("KAGENT_PWA_TITLER_MAX_CONCURRENT", "3")
	t.Setenv("KAGENT_PWA_TITLER_POLL_INTERVAL_MS", "750")
	t.Setenv("KAGENT_PWA_POD_IP", "10.0.0.7")
	if c, err = Load(""); err != nil || c.Titler.MaxConcurrent != 3 || c.Titler.PollIntervalMs != 750 || c.Pod.IP != "10.0.0.7" {
		t.Errorf("env: %+v %+v %v", c.Titler, c.Pod, err)
	}
	for k, v := range map[string]string{"KAGENT_PWA_TITLER_POLL_INTERVAL_MS": "100", "KAGENT_PWA_TITLER_MAX_QUEUED_PER_USER": "x"} {
		t.Run(k, func(t *testing.T) {
			t.Setenv(k, v)
			if _, err := Load(""); err == nil {
				t.Errorf("%s=%s loaded", k, v)
			}
		})
	}
}
