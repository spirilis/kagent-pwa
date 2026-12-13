package authn

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	mcpconfig "github.com/spirilis/generic-go-mcp/config"
)

func TestLocalSessions(t *testing.T) {
	hash, err := HashPassword("correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	l, err := newLocalUsers(map[string][]byte{"eric": []byte(hash)}, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	tok, _, err := l.login("Eric", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	if name, ok := l.verify(tok); !ok || name != "eric" {
		t.Fatalf("verify = %q %v", name, ok)
	}
	// Tampering, expiry and a password change all end the session.
	if _, ok := l.verify(tok[:len(tok)-2] + "xx"); ok {
		t.Error("tampered token accepted")
	}
	l.now = func() time.Time { return time.Now().Add(2 * time.Hour) }
	if _, ok := l.verify(tok); ok {
		t.Error("expired token accepted")
	}
	l.now = time.Now
	newHash, _ := HashPassword("a different long password")
	l.users["eric"] = []byte(newHash)
	if _, ok := l.verify(tok); ok {
		t.Error("token survived a password change")
	}
}

func TestLocalThrottle(t *testing.T) {
	hash, _ := HashPassword("correct horse battery staple")
	l, _ := newLocalUsers(map[string][]byte{"eric": []byte(hash)}, nil, time.Hour)
	for range maxFailures {
		_, _, _ = l.login("eric", "nope")
	}
	if _, _, err := l.login("eric", "correct horse battery staple"); err != errThrottled {
		t.Fatalf("err = %v, want throttled", err)
	}
}

// The table of failed names is full of names still inside the window: every sign-in is refused, a real user
// with the right password included, before any password is checked. Nothing is dropped to make room and
// nothing is added. When the first names age out, sign-in works again.
func TestLocalThrottleFullTable(t *testing.T) {
	const right = "correct horse battery staple"
	hash, _ := HashPassword(right)
	l, _ := newLocalUsers(map[string][]byte{"eric": []byte(hash)}, nil, time.Hour)
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	l.now = func() time.Time { return now }
	start := time.Now()
	if _, _, err := l.login("eric", right); err != nil {
		t.Fatalf("before the spray: %v", err)
	}
	oneCheck := time.Since(start) // what one password check costs here

	// A spray of made-up names, their last failures spread over the past ten minutes.
	for i := range maxNames {
		l.failures[fmt.Sprintf("spray-%d", i)] = []time.Time{now.Add(-time.Duration(i%600) * time.Second)}
	}
	start = time.Now()
	for _, name := range []string{"eric", "nobody", "spray-7", "eric"} {
		if _, _, err := l.login(name, right); err != errThrottled {
			t.Errorf("%s with the table full: %v, want throttled", name, err)
		}
	}
	if took := time.Since(start); took > oneCheck/2 {
		t.Errorf("four refusals took %s, one password check %s: a password was checked", took, oneCheck)
	}
	l.fail("a-name-not-listed") // a sign-in that was under way when the table filled
	l.fail("spray-7")
	if len(l.failures) != maxNames || len(l.failures["spray-7"]) != 2 {
		t.Errorf("the table has %d names (cap %d), spray-7 %d failures", len(l.failures), maxNames, len(l.failures["spray-7"]))
	}

	// The oldest names failed 599 s ago and leave at 900 s. Just before that it is still full; just after, the
	// names that aged out are gone and there is room.
	now = now.Add(300 * time.Second)
	if _, _, err := l.login("eric", right); err != errThrottled {
		t.Errorf("at 300 s: %v, want still throttled", err)
	}
	now = now.Add(2 * time.Second)
	if _, _, err := l.login("eric", right); err != nil {
		t.Errorf("after the first names aged out: %v", err)
	}
	if n := len(l.failures); n >= maxNames || n < maxNames-100 {
		t.Errorf("%d names left: only those past the window should have gone", n)
	}
	if _, _, err := l.login("nobody", "wrong"); err != errBadLogin || len(l.failures["nobody"]) != 1 {
		t.Errorf("a failure with room again: %v, recorded %d", err, len(l.failures["nobody"]))
	}
}

func TestLoadLocalUsers(t *testing.T) {
	hash, _ := HashPassword("correct horse battery staple")
	dir := t.TempDir()
	good := filepath.Join(dir, "good")
	_ = os.WriteFile(good, []byte("# users\neric:"+hash+"\n\n"), 0o600)
	if u, err := LoadLocalUsers(good); err != nil || len(u) != 1 {
		t.Fatalf("%v %v", u, err)
	}
	for _, body := range []string{"eric:plaintext\n", "Eric:" + hash + "\n", "eric:" + hash + "\neric:" + hash + "\n"} {
		p := filepath.Join(dir, "bad")
		_ = os.WriteFile(p, []byte(body), 0o600)
		if _, err := LoadLocalUsers(p); err == nil {
			t.Errorf("accepted %q", strings.SplitN(body, ":", 2)[0])
		}
	}
}

func TestGitHubNeedsAnAllowlist(t *testing.T) {
	gh := []mcpconfig.ProviderConfig{{Name: "gh", Type: "github"}, {Name: "corp", Type: "oidc"}}
	cases := []struct {
		name  string
		rules []mcpconfig.AccessRule
		ok    bool
	}{
		{"no rules", nil, false},
		{"anyone on github", []mcpconfig.AccessRule{{Provider: "gh", Anyone: true}}, false},
		{"github org", []mcpconfig.AccessRule{{Provider: "gh", Orgs: []string{"acme"}}}, true},
		{"anyone on oidc is fine", []mcpconfig.AccessRule{{Provider: "gh", Users: []string{"eric"}}, {Provider: "corp", Anyone: true}}, true},
	}
	for _, c := range cases {
		err := requireGitHubGate(&mcpconfig.AuthConfig{Providers: gh, Access: &mcpconfig.AccessConfig{Rules: c.rules}})
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v", c.name, err)
		}
	}
}

func TestNeedsSomeSignIn(t *testing.T) {
	if _, err := New(Options{}); err == nil {
		t.Fatal("started with no sign-in configured")
	}
}
