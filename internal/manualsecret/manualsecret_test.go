package manualsecret

import (
	"context"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/kube"
)

type fakeAPI struct {
	policies map[string]string // name -> uid
	secrets  map[string]*kube.Secret
	rv       int
	conflict int // fail the next n replaces with 409
}

func (f *fakeAPI) EgressPolicyMeta(_ context.Context, _, name string) (kube.ObjectMeta, error) {
	uid, ok := f.policies[name]
	if !ok {
		return kube.ObjectMeta{}, &kube.APIError{Code: 404}
	}
	return kube.ObjectMeta{Name: name, UID: uid}, nil
}

func (f *fakeAPI) GetSecret(_ context.Context, _, name string) (*kube.Secret, error) {
	s, ok := f.secrets[name]
	if !ok {
		return nil, &kube.APIError{Code: 404}
	}
	c := *s
	c.Data = maps.Clone(s.Data)
	return &c, nil
}

func (f *fakeAPI) CreateSecret(_ context.Context, s *kube.Secret) error {
	if _, ok := f.secrets[s.Metadata.Name]; ok {
		return &kube.APIError{Code: 409}
	}
	f.rv++
	s.Metadata.ResourceVersion = strconv.Itoa(f.rv)
	f.secrets[s.Metadata.Name] = s
	return nil
}

func (f *fakeAPI) ReplaceSecret(_ context.Context, s *kube.Secret) error {
	if f.conflict > 0 {
		f.conflict--
		f.rv++
		f.secrets[s.Metadata.Name].Metadata.ResourceVersion = strconv.Itoa(f.rv)
		return &kube.APIError{Code: 409}
	}
	if f.secrets[s.Metadata.Name].Metadata.ResourceVersion != s.Metadata.ResourceVersion {
		return &kube.APIError{Code: 409}
	}
	f.rv++
	s.Metadata.ResourceVersion = strconv.Itoa(f.rv)
	f.secrets[s.Metadata.Name] = s
	return nil
}

func newStore() (*Store, *fakeAPI) {
	f := &fakeAPI{policies: map[string]string{"github-api": "uid-1"}, secrets: map[string]*kube.Secret{}}
	return &Store{API: f, Namespace: "kagent"}, f
}

var eric = identity.User{Name: "local:eric"}

func TestPutCreatesOwnedSecret(t *testing.T) {
	s, f := newStore()
	st, err := s.Put(context.Background(), "github-api", []string{"api.github.com.authorization"},
		map[string]string{"api.github.com.authorization": "ghp_secret"}, eric)
	if err != nil {
		t.Fatal(err)
	}
	if st.Name != "github-api-userui-manual" || !slices.Equal(st.Keys, []string{"api.github.com.authorization"}) {
		t.Errorf("state = %+v", st)
	}
	sec := f.secrets["github-api-userui-manual"]
	if string(sec.Data["api.github.com.authorization"]) != "ghp_secret" {
		t.Error("value not stored")
	}
	if len(sec.Metadata.OwnerReferences) != 1 || sec.Metadata.OwnerReferences[0].UID != "uid-1" || sec.Metadata.OwnerReferences[0].Kind != "EgressPolicy" {
		t.Errorf("owner = %+v", sec.Metadata.OwnerReferences)
	}
	if sec.Metadata.Labels[ManagedByLabel] != ManagedBy || sec.Metadata.Annotations[UpdatedByAnnotation] != "local:eric" {
		t.Errorf("meta = %+v", sec.Metadata)
	}
}

func TestPutKeepsPrunesAndReplaces(t *testing.T) {
	s, f := newStore()
	ctx := context.Background()
	if _, err := s.Put(ctx, "github-api", []string{"a", "b"}, map[string]string{"a": "1", "b": "2"}, eric); err != nil {
		t.Fatal(err)
	}
	// Keep a (no new value), replace b... no: drop b, add c, keep a.
	st, err := s.Put(ctx, "github-api", []string{"a", "c"}, map[string]string{"c": "3"}, eric)
	if err != nil {
		t.Fatal(err)
	}
	d := f.secrets["github-api-userui-manual"].Data
	if !slices.Equal(st.Keys, []string{"a", "c"}) || string(d["a"]) != "1" || string(d["c"]) != "3" || d["b"] != nil {
		t.Errorf("keys %v data %v", st.Keys, d)
	}
	// A key with no stored value and none sent is refused.
	if _, err := s.Put(ctx, "github-api", []string{"a", "z"}, nil, eric); !errors.Is(err, ErrInvalid) {
		t.Errorf("missing value: %v", err)
	}
	// Retries a concurrent change once, then gives up.
	f.conflict = 1
	if _, err := s.Put(ctx, "github-api", []string{"a"}, map[string]string{"a": "9"}, eric); err != nil {
		t.Errorf("one conflict: %v", err)
	}
	f.conflict = 2
	if _, err := s.Put(ctx, "github-api", []string{"a"}, map[string]string{"a": "8"}, eric); !errors.Is(err, ErrConflict) {
		t.Errorf("two conflicts: %v", err)
	}
}

func TestPutRefuses(t *testing.T) {
	s, f := newStore()
	ctx := context.Background()
	f.secrets["github-api-userui-manual"] = &kube.Secret{Metadata: kube.ObjectMeta{Name: "github-api-userui-manual"}, Data: map[string][]byte{"x": []byte("y")}}
	if _, err := s.Put(ctx, "github-api", []string{"a"}, map[string]string{"a": "1"}, eric); !errors.Is(err, ErrNotOurs) {
		t.Errorf("foreign secret: %v", err)
	}
	if _, err := s.Get(ctx, "github-api"); !errors.Is(err, ErrNotOurs) {
		t.Errorf("foreign secret get: %v", err)
	}
	for name, c := range map[string]struct {
		policy string
		keys   []string
		values map[string]string
	}{
		"no policy":     {"absent", []string{"a"}, map[string]string{"a": "1"}},
		"bad policy":    {"../x", []string{"a"}, map[string]string{"a": "1"}},
		"bad key":       {"github-api", []string{"a/b"}, map[string]string{"a/b": "1"}},
		"dup key":       {"github-api", []string{"a", "a"}, map[string]string{"a": "1"}},
		"stray value":   {"github-api", []string{"a"}, map[string]string{"a": "1", "b": "2"}},
		"empty value":   {"github-api", []string{"a"}, map[string]string{"a": ""}},
		"header inject": {"github-api", []string{"a"}, map[string]string{"a": "x\r\nEvil: 1"}},
		// The egress gateway refuses any control character, so none is stored.
		"tab":            {"github-api", []string{"a"}, map[string]string{"a": "x\ty"}},
		"DEL":            {"github-api", []string{"a"}, map[string]string{"a": "x\x7fy"}},
		"long policy":    {strings.Repeat("a", MaxPolicyName+1), []string{"a"}, map[string]string{"a": "1"}},
		"upper policy":   {"GitHub", []string{"a"}, map[string]string{"a": "1"}},
		"dot-led policy": {".github", []string{"a"}, map[string]string{"a": "1"}},
		"empty label":    {"api..github", []string{"a"}, map[string]string{"a": "1"}},
	} {
		if _, err := s.Put(ctx, c.policy, c.keys, c.values, eric); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrPolicyNotFound) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// kagent takes a DNS subdomain for an EgressPolicy name: dots, and up to 253 characters less the suffix.
func TestPolicyNameIsASubdomain(t *testing.T) {
	s, f := newStore()
	ctx := context.Background()
	long := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", MaxPolicyName-192)
	for _, name := range []string{"api.github", "a.b-c.d0", long} {
		f.policies[name] = "uid-" + name[:1]
		st, err := s.Put(ctx, name, []string{"k"}, map[string]string{"k": "v \u00e9"}, eric)
		if err != nil || st.Name != name+Suffix || len(st.Name) > 253 {
			t.Errorf("%.20s…: %+v %v", name, st, err)
		}
		if got, err := s.Get(ctx, name); err != nil || !got.Exists {
			t.Errorf("get %.20s…: %+v %v", name, got, err)
		}
	}
}

func TestGetNeverReturnsValues(t *testing.T) {
	s, _ := newStore()
	ctx := context.Background()
	st, err := s.Get(ctx, "github-api")
	if err != nil || st.Exists || len(st.Keys) != 0 {
		t.Fatalf("empty: %+v %v", st, err)
	}
	if _, err := s.Put(ctx, "github-api", []string{"k"}, map[string]string{"k": "v"}, eric); err != nil {
		t.Fatal(err)
	}
	st, err = s.Get(ctx, "github-api")
	if err != nil || !st.Exists || !slices.Equal(st.Keys, []string{"k"}) {
		t.Errorf("state = %+v %v", st, err)
	}
}
