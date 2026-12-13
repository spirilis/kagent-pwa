package leader

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/spirilis/kagent-pwa/internal/kube"
)

// fakeAPI is one Lease with resourceVersion checks, as the API server does them.
type fakeAPI struct {
	mu    sync.Mutex
	lease *kube.Lease
	rv    int
	down  bool // reads fail, as when the API server cannot be reached
}

func copyLease(l *kube.Lease) *kube.Lease {
	b, _ := json.Marshal(l)
	var out kube.Lease
	_ = json.Unmarshal(b, &out)
	return &out
}

func (f *fakeAPI) GetLease(context.Context, string, string) (*kube.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down {
		return nil, errors.New("the API server did not answer")
	}
	if f.lease == nil {
		return nil, &kube.APIError{Code: 404}
	}
	return copyLease(f.lease), nil
}

func (f *fakeAPI) CreateLease(_ context.Context, l *kube.Lease) (*kube.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.lease != nil {
		return nil, &kube.APIError{Code: 409}
	}
	f.rv++
	l.Metadata.ResourceVersion = strconv.Itoa(f.rv)
	f.lease = copyLease(l)
	return copyLease(l), nil
}

func (f *fakeAPI) ReplaceLease(_ context.Context, l *kube.Lease) (*kube.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.lease == nil || l.Metadata.ResourceVersion != f.lease.Metadata.ResourceVersion {
		return nil, &kube.APIError{Code: 409}
	}
	f.rv++
	l.Metadata.ResourceVersion = strconv.Itoa(f.rv)
	f.lease = copyLease(l)
	return copyLease(l), nil
}

func (f *fakeAPI) holder() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.lease == nil || f.lease.Spec.HolderIdentity == nil {
		return ""
	}
	return *f.lease.Spec.HolderIdentity
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func elector(api LeaseAPI, id, ip string, c *clock, changes *[]bool) *Elector {
	return &Elector{API: api, Namespace: "kagent", Name: "kagent-pwa-titler", Identity: id, IP: ip,
		Duration: 15 * time.Second, Renew: 5 * time.Second, now: c.now, OnChange: func(b bool) { *changes = append(*changes, b) }}
}

func TestElection(t *testing.T) {
	api := &fakeAPI{}
	c := &clock{time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)}
	var ca, cb []bool
	a, b := elector(api, "pod-a", "10.42.0.5", c, &ca), elector(api, "pod-b", "10.42.0.6", c, &cb)
	ctx := context.Background()

	a.step(ctx) // creates the lease
	b.step(ctx) // follows a
	if self, _ := a.Leader(); !self || api.holder() != "pod-a" {
		t.Fatalf("a should lead (holder %q)", api.holder())
	}
	if self, ip := b.Leader(); self || ip != "10.42.0.5" {
		t.Errorf("b: self=%v ip=%q, want a's IP", self, ip)
	}

	c.t = c.t.Add(5 * time.Second)
	a.step(ctx) // renews
	c.t = c.t.Add(14 * time.Second)
	b.step(ctx) // a renewed 14 s ago: still live
	if self, _ := b.Leader(); self {
		t.Error("b took a live lease")
	}

	c.t = c.t.Add(2 * time.Second) // a stopped renewing: 16 s since its renewal
	b.step(ctx)
	if self, _ := b.Leader(); !self || api.holder() != "pod-b" {
		t.Errorf("b should take the expired lease (holder %q)", api.holder())
	}
	if n := *api.lease.Spec.LeaseTransitions; n != 1 {
		t.Errorf("transitions = %d", n)
	}
	a.step(ctx) // a learns it lost
	if self, ip := a.Leader(); self || ip != "10.42.0.6" {
		t.Errorf("a: self=%v ip=%q", self, ip)
	}
	if len(ca) != 2 || !ca[0] || ca[1] || len(cb) != 1 || !cb[0] {
		t.Errorf("changes a=%v b=%v", ca, cb)
	}

	// b releases on shutdown; a takes over at once.
	b.release()
	a.step(ctx)
	if self, _ := a.Leader(); !self {
		t.Error("a did not take a released lease at once")
	}
}

// Reads of the lease fail for longer than our own lease lives: the lead is given up, and OnChange has been
// told by the time the round returns. The next round takes the lease back, and its "leader" comes after the
// "not leader", so whoever listens ends up agreeing with the lease.
func TestFailedReadsGiveUpTheLeadInOrder(t *testing.T) {
	api := &fakeAPI{}
	c := &clock{time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)}
	var changes []bool
	e := elector(api, "pod-a", "10.42.0.5", c, &changes)
	ctx := context.Background()
	e.step(ctx) // creates the lease

	api.down = true
	c.t = c.t.Add(5 * time.Second)
	e.step(ctx) // renewed 5 s ago: the lease is surely still ours
	if self, _ := e.Leader(); !self || len(changes) != 1 {
		t.Fatalf("one failed read: leader=%v changes=%v, want the lead kept", self, changes)
	}
	c.t = c.t.Add(6 * time.Second)
	e.step(ctx) // 11 s: another replica may take it within one more round
	if self, _ := e.Leader(); self || len(changes) != 2 || changes[1] {
		t.Fatalf("reads failing for 11 s: leader=%v changes=%v, want the loss reported before the round returns", self, changes)
	}

	api.down = false
	e.step(ctx)
	if self, _ := e.Leader(); !self || len(changes) != 3 || !changes[2] {
		t.Errorf("the API is back: leader=%v changes=%v, want leader again, reported last", self, changes)
	}
}

// Two replicas racing for the same expired lease: exactly one wins (the other's write conflicts).
func TestConflict(t *testing.T) {
	api := &fakeAPI{}
	c := &clock{time.Now()}
	var ca, cb []bool
	a, b := elector(api, "pod-a", "10.0.0.1", c, &ca), elector(api, "pod-b", "10.0.0.2", c, &cb)
	a.step(context.Background())
	c.t = c.t.Add(time.Minute)
	stale, _ := api.GetLease(context.Background(), "", "")
	b.step(context.Background()) // b takes it
	if _, err := api.ReplaceLease(context.Background(), a.held(stale, c.t, true)); err == nil {
		t.Error("a write from a stale read succeeded")
	}
	if api.holder() != "pod-b" {
		t.Errorf("holder = %q", api.holder())
	}
}

func TestValidIP(t *testing.T) {
	for ip, want := range map[string]string{
		"10.42.0.12": "10.42.0.12", "fd00::1": "fd00::1",
		"127.0.0.1": "", "::1": "", "169.254.169.254": "", "fe80::1": "", "0.0.0.0": "",
		"evil.example.com": "", "": "", "10.0.0.1:8080": "",
	} {
		if got := validIP(ip); got != want {
			t.Errorf("validIP(%q) = %q, want %q", ip, got, want)
		}
	}
}

// A follower never reports a leader IP that title requests must not go to, whatever the Lease says.
func TestFollowerIgnoresUnsafeLeaderIP(t *testing.T) {
	for _, bad := range []string{"127.0.0.1", "::1", "169.254.169.254", "fe80::1", "0.0.0.0", "kagent-pwa.example.com", ""} {
		api := &fakeAPI{}
		c := &clock{time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)}
		var ca, cb []bool
		a, b := elector(api, "pod-a", bad, c, &ca), elector(api, "pod-b", "10.42.0.6", c, &cb)
		a.step(context.Background())
		b.step(context.Background())
		if self, ip := b.Leader(); self || ip != "" {
			t.Errorf("lease IP %q: follower reports self=%v ip=%q, want no leader IP", bad, self, ip)
		}
	}
}
