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
