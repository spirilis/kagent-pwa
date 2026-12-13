// Package leader elects the one replica that works chat titles, with one coordination.k8s.io Lease for the
// installation. The holder names itself by pod name and puts its pod IP in an annotation, so the other replicas
// know where to forward title requests.
package leader

import (
	"context"
	"errors"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/spirilis/kagent-pwa/internal/kube"
)

// IPAnnotation holds the leader's pod IP on the Lease.
const IPAnnotation = "kagent-pwa/pod-ip"

const microTime = "2006-01-02T15:04:05.000000Z07:00"

// LeaseAPI is the part of the Kubernetes API the elector needs (*kube.Client).
type LeaseAPI interface {
	GetLease(ctx context.Context, namespace, name string) (*kube.Lease, error)
	CreateLease(ctx context.Context, l *kube.Lease) (*kube.Lease, error)
	ReplaceLease(ctx context.Context, l *kube.Lease) (*kube.Lease, error)
}

// Elector holds or follows the Lease.
type Elector struct {
	API             LeaseAPI
	Namespace, Name string
	Identity, IP    string        // this pod
	Duration        time.Duration // default 15s
	Renew           time.Duration // default 5s
	OnChange        func(leader bool)
	Logger          *slog.Logger
	now             func() time.Time

	mu       sync.Mutex
	leader   bool
	leaderIP string // the holder's IP when another replica leads and its lease is live
	lastRenew time.Time
}

// Leader reports whether this replica leads, and otherwise the leader's IP ("" when unknown).
func (e *Elector) Leader() (self bool, ip string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.leader, e.leaderIP
}

// Run tries to take or renew the Lease every Renew until ctx ends, then releases it if held, so the next pod
// can take over at once instead of waiting out the lease.
func (e *Elector) Run(ctx context.Context) {
	if e.Duration == 0 {
		e.Duration = 15 * time.Second
	}
	if e.Renew == 0 {
		e.Renew = 5 * time.Second
	}
	if e.now == nil {
		e.now = time.Now
	}
	t := time.NewTicker(e.Renew)
	defer t.Stop()
	for {
		e.step(ctx)
		select {
		case <-ctx.Done():
			e.release()
			return
		case <-t.C:
		}
	}
}

// step is one round: create, renew, take over an expired lease, or follow the holder.
func (e *Elector) step(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, e.Renew)
	defer cancel()
	now := e.now()
	l, err := e.API.GetLease(ctx, e.Namespace, e.Name)
	switch {
	case errors.Is(err, kube.ErrNotFound):
		_, err = e.API.CreateLease(ctx, e.held(&kube.Lease{Metadata: kube.ObjectMeta{Name: e.Name, Namespace: e.Namespace}}, now, true))
		e.set(err == nil, "")
		return
	case err != nil:
		e.log().Warn("titler lease", "err", err)
		e.keepUntilExpired(now)
		return
	}
	holder := ""
	if l.Spec.HolderIdentity != nil {
		holder = *l.Spec.HolderIdentity
	}
	if holder != e.Identity && holder != "" && !expired(l, now) {
		e.set(false, validIP(l.Metadata.Annotations[IPAnnotation]))
		return
	}
	_, err = e.API.ReplaceLease(ctx, e.held(l, now, holder != e.Identity))
	if err != nil {
		if !errors.Is(err, kube.ErrConflict) {
			e.log().Warn("titler lease", "err", err)
		}
		e.set(false, "") // lost a race or failed: the next round reads who holds it
		return
	}
	e.set(true, "")
}

// keepUntilExpired keeps a lead through a failed read only while our own lease is surely still live. The lead
// is given up through set, in this goroutine like every other change: OnChange calls then arrive in the order
// the changes happened. (From a goroutine of its own, this "false" could land after the next round's "true"
// and leave the titler off while the lease says this pod leads.)
func (e *Elector) keepUntilExpired(now time.Time) {
	e.mu.Lock()
	lost := e.leader && now.Sub(e.lastRenew) > e.Duration-e.Renew
	e.mu.Unlock()
	if lost {
		e.set(false, "")
	}
}

// held is l with this pod as holder, renewed now; taking counts a transition.
func (e *Elector) held(l *kube.Lease, now time.Time, taking bool) *kube.Lease {
	ts := now.UTC().Format(microTime)
	secs := int32(e.Duration / time.Second)
	l.Spec.HolderIdentity, l.Spec.LeaseDurationSeconds, l.Spec.RenewTime = &e.Identity, &secs, &ts
	if taking {
		l.Spec.AcquireTime = &ts
		n := int32(0)
		if l.Spec.LeaseTransitions != nil {
			n = *l.Spec.LeaseTransitions + 1
		}
		l.Spec.LeaseTransitions = &n
	}
	if l.Metadata.Annotations == nil {
		l.Metadata.Annotations = map[string]string{}
	}
	l.Metadata.Annotations[IPAnnotation] = e.IP
	e.mu.Lock()
	e.lastRenew = now
	e.mu.Unlock()
	return l
}

// release gives the lease up (holder cleared, 1 s duration) if this pod holds it.
func (e *Elector) release() {
	if self, _ := e.Leader(); !self {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if l, err := e.API.GetLease(ctx, e.Namespace, e.Name); err == nil && l.Spec.HolderIdentity != nil && *l.Spec.HolderIdentity == e.Identity {
		empty, one := "", int32(1)
		l.Spec.HolderIdentity, l.Spec.LeaseDurationSeconds = &empty, &one
		if _, err := e.API.ReplaceLease(ctx, l); err != nil {
			e.log().Warn("titler lease release", "err", err)
		}
	}
	e.set(false, "")
}

func (e *Elector) set(leader bool, ip string) {
	e.mu.Lock()
	was := e.leader
	e.leader, e.leaderIP = leader, ip
	e.mu.Unlock()
	if was != leader {
		e.log().Info("titler lease", "leader", leader, "identity", e.Identity)
		e.changed(leader)
	}
}

func (e *Elector) changed(leader bool) {
	if e.OnChange != nil {
		e.OnChange(leader)
	}
}

func (e *Elector) log() *slog.Logger {
	if e.Logger != nil {
		return e.Logger
	}
	return slog.Default()
}

func expired(l *kube.Lease, now time.Time) bool {
	if l.Spec.RenewTime == nil || l.Spec.LeaseDurationSeconds == nil {
		return true
	}
	t, err := time.Parse(time.RFC3339Nano, *l.Spec.RenewTime)
	if err != nil {
		return true
	}
	return now.After(t.Add(time.Duration(*l.Spec.LeaseDurationSeconds) * time.Second))
}

// validIP is ip when it is an address a title request may be forwarded to: an IP literal, not loopback,
// link-local, multicast or unspecified. Anything else (a hostname, a metadata address) is "".
func validIP(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil || a.IsLoopback() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() || a.IsMulticast() ||
		a.IsUnspecified() || a.IsInterfaceLocalMulticast() {
		return ""
	}
	return a.String()
}
