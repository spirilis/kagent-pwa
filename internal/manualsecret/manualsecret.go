// Package manualsecret keeps the credentials a user types into an EgressPolicy rule ("Enter value") in one
// Secret per policy, <policy>-userui-manual, one key per rule (<host>.<header>). The Secret is owned by the
// EgressPolicy, so Kubernetes deletes it with the policy, and it is labelled as kagent-pwa's: a Secret of that
// name that kagent-pwa did not create is never touched.
//
// Values only flow in. Nothing here returns or logs a value; the UI learns which keys are set, never what
// they hold.
package manualsecret

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/kube"
)

const (
	// Suffix is appended to the policy name.
	Suffix = "-userui-manual"
	// ManagedBy marks the Secrets this package owns.
	ManagedByLabel = "app.kubernetes.io/managed-by"
	ManagedBy      = "kagent-pwa"
	// PolicyAnnotation names the EgressPolicy the Secret serves.
	PolicyAnnotation = "kagent-pwa.kagent.dev/egress-policy"
	// UpdatedByAnnotation names the last user to write it (never a value).
	UpdatedByAnnotation = "kagent-pwa.kagent.dev/updated-by"
	UpdatedAtAnnotation = "kagent-pwa.kagent.dev/updated-at"

	MaxKeys       = 64
	MaxValueBytes = 16 << 10
)

// Errors the HTTP layer maps to status codes.
var (
	ErrInvalid        = errors.New("invalid")
	ErrPolicyNotFound = errors.New("egress policy not found")
	ErrNotOurs        = errors.New("secret exists and is not managed by kagent-pwa")
	ErrConflict       = errors.New("secret changed concurrently")
)

// API is what the store needs from Kubernetes (kube.Client; a fake in tests).
type API interface {
	EgressPolicyMeta(ctx context.Context, namespace, name string) (kube.ObjectMeta, error)
	GetSecret(ctx context.Context, namespace, name string) (*kube.Secret, error)
	CreateSecret(ctx context.Context, s *kube.Secret) error
	ReplaceSecret(ctx context.Context, s *kube.Secret) error
}

// Store writes the Secrets in one namespace.
type Store struct {
	API       API
	Namespace string
	Now       func() time.Time
}

// State is what the UI may know: which keys hold a value.
type State struct {
	Name      string   `json:"name"`
	Namespace string   `json:"namespace"`
	Exists    bool     `json:"exists"`
	Keys      []string `json:"keys"`
}

var (
	// A DNS-1123 subdomain, as kagent takes for an EgressPolicy name.
	policyName = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)
	keyName    = regexp.MustCompile(`^[-._a-zA-Z0-9]+$`)
)

// Name is the Secret's name for a policy.
func Name(policy string) string { return policy + Suffix }

// MaxPolicyName keeps the Secret's name (policy + Suffix) within a Kubernetes name's 253 characters.
const MaxPolicyName = 253 - len(Suffix)

func checkPolicy(policy string) error {
	if len(policy) > MaxPolicyName || !policyName.MatchString(policy) {
		return fmt.Errorf("%w: %q is not an EgressPolicy name that can hold typed-in values (a DNS name of at most %d characters)", ErrInvalid, policy, MaxPolicyName)
	}
	return nil
}

// Get reports which keys are set.
func (s *Store) Get(ctx context.Context, policy string) (State, error) {
	if err := checkPolicy(policy); err != nil {
		return State{}, err
	}
	st := State{Name: Name(policy), Namespace: s.Namespace, Keys: []string{}}
	sec, err := s.API.GetSecret(ctx, s.Namespace, st.Name)
	if errors.Is(err, kube.ErrNotFound) {
		return st, nil
	}
	if err != nil {
		return State{}, err
	}
	if !ours(sec, policy) {
		return State{}, ErrNotOurs
	}
	st.Exists = true
	st.Keys = sortedKeys(sec.Data)
	return st, nil
}

// Put makes the policy's Secret hold exactly keys: values sets (or replaces) those keys, keys not listed are
// removed, and a listed key with neither a new nor a stored value is an error. The policy must exist (it
// becomes the Secret's owner).
func (s *Store) Put(ctx context.Context, policy string, keys []string, values map[string]string, by identity.User) (State, error) {
	if err := checkPolicy(policy); err != nil {
		return State{}, err
	}
	if err := checkInput(keys, values); err != nil {
		return State{}, err
	}
	meta, err := s.API.EgressPolicyMeta(ctx, s.Namespace, policy)
	if errors.Is(err, kube.ErrNotFound) {
		return State{}, fmt.Errorf("%w: %s/%s", ErrPolicyNotFound, s.Namespace, policy)
	}
	if err != nil {
		return State{}, err
	}
	owner := kube.OwnerReference{APIVersion: "api.kagent.dev/v1alpha3", Kind: "EgressPolicy", Name: policy, UID: meta.UID}
	name := Name(policy)
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}

	// One retry on a concurrent change: re-read, re-apply, write again.
	for attempt := 0; ; attempt++ {
		cur, err := s.API.GetSecret(ctx, s.Namespace, name)
		create := errors.Is(err, kube.ErrNotFound)
		if err != nil && !create {
			return State{}, err
		}
		if !create && !ours(cur, policy) {
			return State{}, ErrNotOurs
		}
		data := map[string][]byte{}
		var missing []string
		for _, k := range keys {
			switch v, ok := values[k]; {
			case ok:
				data[k] = []byte(v)
			case !create && cur.Data[k] != nil:
				data[k] = cur.Data[k]
			default:
				missing = append(missing, k)
			}
		}
		if len(missing) > 0 {
			return State{}, fmt.Errorf("%w: no value for %s", ErrInvalid, strings.Join(missing, ", "))
		}
		sec := &kube.Secret{Type: "Opaque", Data: data, Metadata: kube.ObjectMeta{
			Name: name, Namespace: s.Namespace,
			Labels:          map[string]string{ManagedByLabel: ManagedBy},
			Annotations:     map[string]string{PolicyAnnotation: policy, UpdatedByAnnotation: by.Name, UpdatedAtAnnotation: now().UTC().Format(time.RFC3339)},
			OwnerReferences: []kube.OwnerReference{owner},
		}}
		if create {
			err = s.API.CreateSecret(ctx, sec)
		} else {
			// Keep labels, annotations and owners others added; set ours.
			for k, v := range cur.Metadata.Labels {
				if _, set := sec.Metadata.Labels[k]; !set {
					sec.Metadata.Labels[k] = v
				}
			}
			for k, v := range cur.Metadata.Annotations {
				if _, set := sec.Metadata.Annotations[k]; !set {
					sec.Metadata.Annotations[k] = v
				}
			}
			for _, o := range cur.Metadata.OwnerReferences {
				if o.Kind != owner.Kind || o.Name != owner.Name {
					sec.Metadata.OwnerReferences = append(sec.Metadata.OwnerReferences, o)
				}
			}
			sec.Metadata.ResourceVersion = cur.Metadata.ResourceVersion
			err = s.API.ReplaceSecret(ctx, sec)
		}
		var apiErr *kube.APIError
		if errors.As(err, &apiErr) && apiErr.Code == 409 {
			if attempt == 0 {
				continue
			}
			return State{}, ErrConflict
		}
		if err != nil {
			return State{}, err
		}
		return State{Name: name, Namespace: s.Namespace, Exists: true, Keys: sortedKeys(data)}, nil
	}
}

func checkInput(keys []string, values map[string]string) error {
	if len(keys) > MaxKeys {
		return fmt.Errorf("%w: at most %d keys", ErrInvalid, MaxKeys)
	}
	seen := map[string]bool{}
	for _, k := range keys {
		if len(k) > 253 || !keyName.MatchString(k) || k == "." || k == ".." {
			return fmt.Errorf("%w: %q is not a valid Secret key", ErrInvalid, k)
		}
		if seen[k] {
			return fmt.Errorf("%w: key %q listed twice", ErrInvalid, k)
		}
		seen[k] = true
	}
	for k, v := range values {
		if !seen[k] {
			return fmt.Errorf("%w: value for %q, which is not in keys", ErrInvalid, k)
		}
		if v == "" || len(v) > MaxValueBytes {
			return fmt.Errorf("%w: the value for %q must be 1 to %d bytes", ErrInvalid, k, MaxValueBytes)
		}
		// It ends up in an HTTP header, and the egress gateway refuses to send one with any control character
		// (tab included), failing the agent's request instead.
		if strings.IndexFunc(v, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0 {
			return fmt.Errorf("%w: the value for %q contains a line break, tab or other control character", ErrInvalid, k)
		}
	}
	return nil
}

func ours(s *kube.Secret, policy string) bool {
	return s.Metadata.Labels[ManagedByLabel] == ManagedBy && s.Metadata.Annotations[PolicyAnnotation] == policy
}

func sortedKeys(m map[string][]byte) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}
