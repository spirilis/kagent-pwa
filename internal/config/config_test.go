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
