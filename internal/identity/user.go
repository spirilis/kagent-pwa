// Package identity defines the one shape every signed-in caller takes inside kagent-pwa, whichever way
// they signed in (GitHub, an OIDC provider, a local username and password, or dev mode):
//
//	apiGroup: auth.kagent.dev
//	kind: User
//	name: github:spirilis
//
// Today it only names the caller to the kagent controller (which owns sessions and scheduled runs by that
// name). It is shaped like a Kubernetes RBAC subject on purpose, so authorization can later be delegated
// to Kubernetes: a SubjectAccessReview (or impersonation) with user=Name and groups=Groups. Note that a
// RoleBinding subject of kind User must use apiGroup rbac.authorization.k8s.io, so auth.kagent.dev/User is
// this app's own subject type and maps onto an rbac User of the same name.
package identity

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// APIGroup and Kind identify the subject type.
const (
	APIGroup = "auth.kagent.dev"
	KindUser = "User"
)

// GroupAuthenticated is held by every signed-in user, like Kubernetes' system:authenticated.
const GroupAuthenticated = APIGroup + ":authenticated"

// ProviderLocal and ProviderDev name the two sign-in paths that are not OAuth providers.
const (
	ProviderLocal = "local"
	ProviderDev   = "dev"
)

// User is the signed-in caller.
type User struct {
	APIGroup string `json:"apiGroup"`
	Kind     string `json:"kind"`
	// Name is "<provider>:<id>": "github:<login>" (lower-case), "<oidc provider>:<sub>", "local:<username>"
	// or "dev:anonymous". It is stable for an account and never an email or a display name, so it is safe
	// to key data and (later) RBAC bindings by.
	Name string `json:"name"`
	// Groups are "auth.kagent.dev:authenticated" plus the provider's groups prefixed with the provider
	// ("github:acme/sre", "corp:platform-admins"), so groups from two IdPs can never collide.
	Groups []string `json:"groups"`

	// Facts about the account, used to assert the caller to the controller and shown on the Me page.
	Provider      string `json:"provider"`
	Issuer        string `json:"issuer"`  // OIDC issuer URL, the GitHub web URL, or the local issuer
	Subject       string `json:"subject"` // OIDC sub, GitHub numeric id, or the local username
	Username      string `json:"username,omitempty"`
	Email         string `json:"email,omitempty"`
	EmailVerified bool   `json:"emailVerified,omitempty"`
	DisplayName   string `json:"displayName,omitempty"`

	// ProviderGroups are the provider's own group names, unprefixed (the OIDC groups claim; GitHub "org"
	// and "org/team"), as the IdP would put them in a token.
	ProviderGroups []string `json:"-"`
}

// Subject is the RBAC-style reference to a user: {apiGroup, kind, name}.
type Subject struct {
	APIGroup string `json:"apiGroup"`
	Kind     string `json:"kind"`
	Name     string `json:"name"`
}

// Ref returns the user's subject reference.
func (u User) Ref() Subject { return Subject{APIGroup: u.APIGroup, Kind: u.Kind, Name: u.Name} }

// Facts is what a sign-in path knows about the account.
type Facts struct {
	Provider, Issuer, Subject    string
	ID                           string // the id part of Name; defaults to Subject
	Username, Email, DisplayName string
	EmailVerified                bool
	Groups                       []string
}

var errReserved = errors.New("identity: names and ids starting with system: are reserved for Kubernetes")

// New builds a User from what a sign-in path knows.
func New(f Facts) (User, error) {
	if f.Provider == "" || f.Subject == "" {
		return User{}, errors.New("identity: provider and subject are required")
	}
	if strings.ContainsAny(f.Provider, ": ") {
		return User{}, fmt.Errorf("identity: provider %q must not contain ':' or spaces", f.Provider)
	}
	id := f.ID
	if id == "" {
		id = f.Subject
	}
	name := f.Provider + ":" + id
	// The name, and anything the controller may key a user by (sub, or a userIdClaim such as email or
	// preferred_username), must stay clear of Kubernetes' reserved names: the controller routes a sub of
	// system:serviceaccount:* as a workload, not a person.
	for _, v := range []string{name, f.Subject, id, f.Username, f.Email} {
		if strings.HasPrefix(strings.ToLower(v), "system:") {
			return User{}, errReserved
		}
	}
	groups := []string{GroupAuthenticated}
	for _, g := range f.Groups {
		if g = strings.TrimSpace(g); g != "" {
			groups = append(groups, f.Provider+":"+g)
		}
	}
	slices.Sort(groups[1:])
	return User{
		APIGroup: APIGroup, Kind: KindUser, Name: name, Groups: slices.Compact(groups),
		Provider: f.Provider, Issuer: f.Issuer, Subject: f.Subject, Username: f.Username,
		Email: f.Email, EmailVerified: f.EmailVerified, DisplayName: f.DisplayName,
		ProviderGroups: slices.Clone(f.Groups),
	}, nil
}

type ctxKey struct{}

// WithUser returns ctx carrying u.
func WithUser(ctx context.Context, u User) context.Context {
	return context.WithValue(ctx, ctxKey{}, u)
}

// FromContext returns the request's user, set by the authenticator's middleware.
func FromContext(ctx context.Context) (User, bool) {
	u, ok := ctx.Value(ctxKey{}).(User)
	return u, ok
}
