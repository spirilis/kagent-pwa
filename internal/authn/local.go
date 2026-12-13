package authn

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

// Local users sign in with a username and password and get a session token signed by this server.
//
// Users come from an htpasswd-style file (a Kubernetes Secret mount), one "name:<bcrypt hash>" per line;
// `kagent-pwa hash-password` makes the hash. Only bcrypt is accepted. The session token is stateless
// (HMAC over {user, expiry, a fingerprint of the password hash}), so it survives restarts and replicas
// that share the session key, and changing or removing a user's password ends their sessions.

const localTokenPrefix = "kpl1."

var userNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)

// LoadLocalUsers reads "name:hash" lines; blank lines and # comments are skipped.
func LoadLocalUsers(path string) (map[string][]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("local users: %w", err)
	}
	defer f.Close()
	out := map[string][]byte{}
	sc := bufio.NewScanner(f)
	for n := 1; sc.Scan(); n++ {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, hash, ok := strings.Cut(line, ":")
		if !ok || !userNameRE.MatchString(name) {
			return nil, fmt.Errorf("local users %s:%d: want name:<bcrypt hash> with a lower-case name", path, n)
		}
		if _, err := bcrypt.Cost([]byte(hash)); err != nil {
			return nil, fmt.Errorf("local users %s:%d (%s): not a bcrypt hash (make one with `kagent-pwa hash-password`)", path, n, name)
		}
		if _, dup := out[name]; dup {
			return nil, fmt.Errorf("local users %s:%d: %s is listed twice", path, n, name)
		}
		out[name] = []byte(hash)
	}
	return out, sc.Err()
}

// HashPassword is what `kagent-pwa hash-password` prints.
func HashPassword(pw string) (string, error) {
	if len(pw) < 12 {
		return "", errors.New("use a password of at least 12 characters")
	}
	h, err := bcrypt.GenerateFromPassword([]byte(pw), 12)
	return string(h), err
}

type localUsers struct {
	users map[string][]byte
	key   []byte
	ttl   time.Duration
	dummy []byte // compared against for unknown names, so they take as long as known ones
	now   func() time.Time

	mu        sync.Mutex
	failures  map[string][]time.Time // per name, oldest first
	fullUntil time.Time              // the table was full at the last look and stays so until then
}

// Throttle: this many failed passwords for one username within the window locks that name for the rest
// of the window. bcrypt already makes each guess slow; this stops a patient online attack.
//
// The table holds at most maxNames names, so spraying made-up names cannot grow it without bound. While it is
// full, every sign-in is refused, whatever the name and before any password is checked: the table is never
// emptied to make room (that would lift every lock at once), and no name is treated differently from another
// (that would tell real names from made-up ones). Sessions already issued are not affected.
const (
	maxFailures   = 10
	failureWindow = 15 * time.Minute
	maxNames      = 10000
)

func newLocalUsers(users map[string][]byte, key []byte, ttl time.Duration) (*localUsers, error) {
	if len(key) == 0 {
		key = make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
	} else if len(key) < 32 {
		return nil, errors.New("the session key must be at least 32 bytes")
	}
	if ttl <= 0 {
		ttl = 7 * 24 * time.Hour
	}
	dummy, _ := bcrypt.GenerateFromPassword([]byte("not a real password"), 12)
	return &localUsers{users: users, key: key, ttl: ttl, dummy: dummy, now: time.Now, failures: map[string][]time.Time{}}, nil
}

var (
	errBadLogin  = errors.New("wrong username or password")
	errThrottled = errors.New("too many failed sign-ins; try again later")
)

type localClaims struct {
	User string `json:"u"`
	Exp  int64  `json:"exp"`
	PW   string `json:"pw"` // fingerprint of the password hash
}

func fingerprint(hash []byte) string {
	s := sha256.Sum256(hash)
	return hex.EncodeToString(s[:6])
}

// login checks a password and returns a session token and its expiry.
func (l *localUsers) login(name, pw string) (string, time.Time, error) {
	name = strings.ToLower(strings.TrimSpace(name))
	if l.throttled(name) {
		return "", time.Time{}, errThrottled
	}
	hash, known := l.users[name]
	cmp := hash
	if !known {
		cmp = l.dummy
	}
	if err := bcrypt.CompareHashAndPassword(cmp, []byte(pw)); err != nil || !known {
		l.fail(name)
		return "", time.Time{}, errBadLogin
	}
	exp := l.now().Add(l.ttl)
	tok, err := l.sign(localClaims{User: name, Exp: exp.Unix(), PW: fingerprint(hash)})
	return tok, exp, err
}

func (l *localUsers) throttled(name string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if l.full(now) {
		return true
	}
	cut := now.Add(-failureWindow)
	kept := l.failures[name][:0]
	for _, t := range l.failures[name] {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	if len(kept) == 0 {
		delete(l.failures, name)
	} else {
		l.failures[name] = kept
	}
	return len(kept) >= maxFailures
}

// full reports whether the table has no room for another name, after dropping the names whose last failure
// has left the window. While it stays full the answer is remembered until the first name can leave, so a
// spray costs no scan per request. Call with l.mu held.
func (l *localUsers) full(now time.Time) bool {
	if len(l.failures) < maxNames {
		return false
	}
	if now.Before(l.fullUntil) {
		return true
	}
	cut := now.Add(-failureWindow)
	var first time.Time // the earliest last-failure among the names that stay
	for name, at := range l.failures {
		last := at[len(at)-1]
		if !last.After(cut) {
			delete(l.failures, name)
		} else if first.IsZero() || last.Before(first) {
			first = last
		}
	}
	if len(l.failures) < maxNames {
		return false
	}
	l.fullUntil = first.Add(failureWindow)
	return true
}

func (l *localUsers) fail(name string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// Sign-ins that were under way when the table filled end here: their names are not added past the cap.
	if _, listed := l.failures[name]; !listed && len(l.failures) >= maxNames {
		return
	}
	l.failures[name] = append(l.failures[name], l.now())
}

func (l *localUsers) sign(c localClaims) (string, error) {
	body, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	p := base64.RawURLEncoding.EncodeToString(body)
	return localTokenPrefix + p + "." + base64.RawURLEncoding.EncodeToString(l.mac(p)), nil
}

func (l *localUsers) mac(payload string) []byte {
	m := hmac.New(sha256.New, l.key)
	m.Write([]byte(localTokenPrefix + payload))
	return m.Sum(nil)
}

// verify returns the username a session token belongs to, if it is genuine, unexpired, and the user still
// has the password it was issued under.
func (l *localUsers) verify(tok string) (string, bool) {
	rest, ok := strings.CutPrefix(tok, localTokenPrefix)
	if !ok {
		return "", false
	}
	p, sig, ok := strings.Cut(rest, ".")
	if !ok {
		return "", false
	}
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || !hmac.Equal(got, l.mac(p)) {
		return "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(p)
	if err != nil {
		return "", false
	}
	var c localClaims
	if json.Unmarshal(raw, &c) != nil || l.now().Unix() >= c.Exp {
		return "", false
	}
	hash, known := l.users[c.User]
	if !known || fingerprint(hash) != c.PW {
		return "", false
	}
	return c.User, true
}
