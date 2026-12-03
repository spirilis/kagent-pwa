# kagent-pwa — phone-first PWA for kagent

## Shape (as built)

```
phone (installed PWA, /ui/) ──gRPC-Web (connect-web)──▶ kagent-pwa /api/<svc>/<rpc> ──gRPC-Web──▶ kagent-controller:8083
                                                        │ authn: GitHub / OIDC (generic-go-mcp AS, PKCE)
                                                        │        local users (bcrypt, HMAC session token kpl1.*)
                                                        │ every principal → auth.kagent.dev/User
                                                        │ allowlisted RPCs only (verb/resource each, Authorizer hook)
                                                        └ strips browser identity; asserts JWT {iss=IdP, sub=IdP sub, …}
                                                          (trusted-proxy) or x-user-id (insecure)
```

- First plan was a REST BFF over native gRPC with the kagent Go module. Switched to a gRPC-Web passthrough: no Go
  dependency on kagent (its substrate replace was painful), and the UI reuses kagent's own tested A2A
  conversation layer and generated clients (vendored by `scripts/sync-kagent.py`).
- Skeleton: `eric-golang-react-best-practices` (embedded UI at /ui/, strict CSP, metrics :9090, connection banner).

## Identity: `auth.kagent.dev/User`
- [x] `internal/identity`: Name `<provider>:<id>`, groups `auth.kagent.dev:authenticated` + `<provider>:<group>`, `system:` refused
- [x] Asserted identity matches kagent's own UI (oauth2-proxy claims) so sessions/schedules line up
- FUTURE: SubjectAccessReview / impersonation with `user=Name, groups=Groups` via the proxy's `Authorizer`

## Server
- [x] `GET /api/v1/info`, `POST /api/v1/login`, `GET /api/v1/whoami`
- [x] `POST /api/{service}/{method}`: allowlist, grpc-web content type, auth, authorizer, header scrub, 16 MiB cap, streaming
- [x] Config (YAML + env), `hash-password`, GitHub must have an allowlist
- [x] Go tests: identity, asserter, authn (sessions, throttle, users file, gate), proxy via a fake controller

## UI (Chats · Schedules · Tools · Egress · Me)
- [x] Sign-in: OAuth button(s) + username/password
- [x] Chats: agents + recent → sessions (New chat first) → chat (stream, tool chips, approval / ask-user cards, stop, dictation)
- [x] Schedules: list (pause saves on change, Run now) → detail (prompt saves on blur, cron presets, runs → chat, delete); new
- [x] Tools: RemoteMCPServers (create with secret headers, delete) and binding to agents/templates (tool chips, require approval)
- [x] Egress: policies list/editor (destinations → credential rules), attach to agents
- [x] Me: the User as YAML, controller identity, sign out
- [x] Icons redrawn (chat bubble)

## Dev / test
- [x] Fake controller (`web/e2e/fake-controller`, connect-node, demo data, `/fake/last-identity`) + selftest
- [x] `make ui-test` green: S26 Ultra (412×891 @3.5), 1440, 2560, overflow probe, chat + approval, schedules,
      tools/egress render, asserted identity, connection banner, no console errors; screenshots read
- [x] README; Dockerfile (skeleton's multi-platform one fits)

## Review
- **Verified (2026-12-02):**
  - `go vet` and `go test ./...` pass. That includes OAuth principals (GitHub and OIDC) carried through to the
    asserted claims, refusing `system:*` subjects, ids, usernames and emails, and the README config example
    loading under KnownFields.
  - `npm run build` and `fake:typecheck` are clean, and the fake controller's selftest passes 48 of 48.
  - `make ui-test` passes 54 checks on the S26 Ultra (412×891 @3.5), 1440 and 2560, with no console or CSP errors:
    - chat: streaming, Markdown, an approval card that stays clear of the composer, and Approve;
    - schedules: pause, Run now, prompt edit, create;
    - tools: create a server with a secret header, attach it to a template, pick tools, require approval, all
      surviving a reload;
    - egress: create a policy with a credential rule, attach it to an agent, edit it, all surviving a reload;
    - a stale session goes back to sign-in, and the controller gets an asserted JWT (never the browser token);
    - the connection banner, and the overflow probe on every screen.
  - Every screenshot has been looked at.
- **Fixed during verification:**
  - Markdown in agent replies (react-markdown with no raw HTML; images become links, because of the CSP);
  - the `.list` reset;
  - the approval card hidden under the sticky composer (scroll-margin set from the composer's measured height);
  - "just now" for a run that just started;
  - the Me page naming the claim the user id actually comes from;
  - the Makefile orphaning the fake (it now runs in its own process group);
  - the fake's TriggerScheduledRun answering PENDING with no session, as the controller does;
  - react-router bumped to 8.5.3 to clear an audit advisory.
- **Not verified against a real cluster or IdP.** Matching kagent's own UI rests on the claims mirroring
  oauth2-proxy's (iss/sub/verified email). That is tested in Go but not against a live controller with
  oauth2-proxy, and no OAuth round trip has been driven in a browser.
- **Follow-ups:**
  - the bundle is about 840 kB minified, so routes could be code-split;
  - a chat keeps the title "New chat";
  - the ask-user card shares the approval card's scroll fix but has no test of its own.

---

# Round 2 (2026-12-02): kagent look, themes, swipes, menu, phone access, typed-in egress secrets

Decisions (user):
- Look: keep the heavy borders and label tape, but the borders are kagent purple in light mode and white in dark
  mode; type follows kagent's UI (system font stack: Roboto on Android; ui-monospace).
- Themes: light and dark (System / Light / Dark, saved per device).
- Swipes:
  - left/right in a chat steps through the agent's chats, or, when the chat was opened from a schedule,
    through that schedule's runs;
  - the menu sheet opens and closes with a swipe;
  - rows swipe to reveal actions (schedule: Run now / Pause; chat: Delete).
- Bottom bar: Chats, Schedules, and a ☰ that opens a sheet with Tools, Egress, Me (and the theme).
- Phone access to `make dev`: an ssh -R to spirilis@apollo.lan, published on 192.168.1.116 (apollo has
  GatewayPorts no, so socat on apollo bridges its loopback for the life of the tunnel; nothing changes on apollo).
- Typed-in egress secret: the Secret is `<policy>-userui-manual`, with keys `<host>.<header>`, owned by the
  EgressPolicy (deleted with it) and written by kagent-pwa itself. The controller's EgressPolicy RPCs carry no
  secret material.
- Everything is in the kagent namespace (configurable `namespace`, default kagent); the UI drops the namespace
  pickers.
- FUTURE RBAC: writing a Secret is the first action that should need a real RoleBinding (SubjectAccessReview for
  create/update secrets in the namespace, as the user).

## Shell and look (subagent)
- [x] Palette tokens from kagent (`ui/src/theme/theme.ts`): light and dark under :root and [data-theme]; theme switch
      on Me and in the menu sheet; `theme-color` meta for each scheme; icons/favicon in purple
- [x] System font stack; drop the Archivo and JetBrains Mono packages
- [x] Bottom bar: Chats · Schedules · ☰ menu sheet (Tools, Egress, Me, theme); sheet swipes up and down; sidebar
      unchanged on laptops
- [x] Chat swipe between sessions (agent order, or a schedule's runs with `?schedule=`); row swipe actions
- [x] Smoke: navigation through the menu, both themes screenshotted, swipe checks

## Typed-in egress secrets (me)
- [x] `internal/kube`: a small Kubernetes REST client (in-cluster SA token and CA, or `kube.url` for dev), with
      GET EgressPolicy (for the owner uid) and get/create/replace (PUT with resourceVersion) Secret, refusing a Secret not labelled as managed by
      kagent-pwa
- [x] `GET|PUT /api/v1/egress-secrets/{policy}`: PUT {keys, values}, where values are only the changed keys, keys
      not listed are pruned, and values are never returned or logged; namespace fixed; Authorizer hook
      (update secrets)
- [x] `/api/v1/info`: namespace, manualSecrets
- [x] PolicyForm: an "Enter value" credential; create = policy, then secret; update = secret, then policy; shows
      "set" or "missing" for existing keys
- [x] Fake controller: minimal kube endpoints (egresspolicies GET, secrets GET/POST/PUT) plus /fake/secrets;
      smoke checks that the value reaches the Secret and never appears in the policy or the gRPC traffic
- [x] Namespace focus in the tools and egress pages; `make phone` tunnel; README

## Review (Round 2)
- **Verified (2026-12-02):**
  - `go vet` and `go test ./...` pass: the kube client, the manualsecret store (create with owner, keep, prune,
    replace, conflict retry, refusing a foreign Secret, Get never returning values) and the endpoint (no value
    in responses, CR/LF and unknown fields refused, 404 for an unknown policy, 501 without the Kubernetes API).
  - `npx tsc -b`, `npm run build` and `fake:typecheck` are clean; the fake's selftest passes 48 of 48.
  - `make ui-test` passes 92 checks with no console errors, among them:
    - the menu sheet (Escape, backdrop, swipe down, swipe up on the bar), themes (System follows the OS, Dark and
      Light survive a reload, `theme-color`), chat swipes (agent order, and a schedule's runs with `?schedule=`),
      row swipe actions (Run now, Pause, Delete) and inline actions at 1440;
    - typed-in credentials: a new rule defaults to "Enter value"; the value lands in
      `smoke-typed-userui-manual`, owned by the policy and labelled; the policy names the Secret and key but never
      the value; a reload shows "Value · stored" with an empty field; a new value replaces the old; no request to
      the controller carries the value;
    - namespace focus: a seeded `team-b` agent, chat and schedule appear on no screen and in no agent picker.
  - By hand with curl against the fake: PUT/GET return key names only, and the server log never contains the value.
  - Screenshots from the final run I read myself: chats (light, dark), typed-in policy (light, dark), menu sheet
    (dark), schedule row swiped open, laptop 1440 dark. The subagent read its full light/dark set before my changes.
  - `make phone` on spare ports: http://192.168.1.116:28080/ui/ answered 200 through apollo and login worked;
    on INT nothing was left listening here or on apollo (socat gone).
- **Fixed during verification:**
  - `make ui-test` used the dev ports and, with `make dev` running, silently tested that stack (and reset its
    demo data). It now has its own ports (28080/28083/29090), waits for its own server and fake, and fails fast
    with "kagent-pwa exited (is :28080 taken?)"; checked with the port held.
  - `useAgents` and `useSchedules` filter to the app namespace in the hook, so every screen and picker follows.
- **Not verified:**
  - `make phone` from the real phone itself (only curl from the laptop to apollo's address).
  - Writing Secrets against a real API server and RBAC (only the fake Kubernetes API).
  - Swipe up on the bottom bar may compete with Android's home gesture on the S26.
- **Several rules per destination (user note, same day):** the feature branch's `rules` array (16 per destination,
  headers unique within one, destinations keyed by origin) was already mapped to one key per rule, but only one
  rule had been tested. Fixed and now tested (`npm run egress:check`, in `make test`; smoke adds and removes a
  second rule, 94 checks):
  - stored keys are claimed before new ones, so a newly typed value can't take a key another rule still reads
    (it used to, when two rules had the same base key, and the save then failed);
  - the port and `http` are in the key, so `https://h`, `https://h:8443` and `http://h` no longer clash;
  - the 253-character cut includes the `-2` suffix;
  - the form refuses more than 64 typed-in values (the server's limit) before anything is saved.
- **Follow-ups:**
  - On phones, Delete for a chat is reachable only by swipe (not by keyboard or TalkBack).
  - FUTURE RBAC: a SubjectAccessReview before writing the Secret, as the user.

---

# Round 3 (2026-12-02): Dockerfile + Helm chart, shared OAuth store in PostgreSQL

Approved plan: `~/.claude/plans/harmonic-munching-pinwheel-of-4bc68a3e-0410-4665-834d-336101a32160.md`.

Decisions (user):
- 2 replicas must work, OAuth included, via a shared OAuth store in PostgreSQL built here (the template for
  generic-go-mcp later);
- generic-go-mcp v0.13.2 gets the seam (`auth.WithStorage`) and the outage fix (a store error is 503, not "signed
  out"). I prepare it; the user commits, tags and pushes it once Phase B is green;
- the chart's ServiceAccount Role for typed-in Secrets is on by default; per-user RBAC stays future work.

## Phase A: generic-go-mcp (~/src/generic-go-mcp, uncommitted)
- [x] `auth.WithStorage`; the service owns the store (closed once, on every failure path too)
- [x] exported `UserIterator` and `Sweeper` (issuer check skipped with a warning when a store lacks it)
- [x] outage mapping: only not-found sentinels mean gone; otherwise 503 / `temporarily_unavailable` at `/mcp`
      middleware and `/token` (client, code, refresh token, user)
- [x] `auth/storagetest.Run` conformance suite, run against BoltStorage (and shown to catch planted faults)
- [x] README (no CHANGELOG exists: "A shared store" and "Upgrading to v0.13.2" sections); vet, tests, -race green

## Phase B: Postgres store (`internal/oauthstore`)
- [x] `go.work` (untracked; in .gitignore and .dockerignore) against the local generic-go-mcp
- [x] pgx pool with kagent's role/search_path pattern; owner DSN migrates, read/write DSN runs
- [x] tables, hashed token keys, contract (upserts, sentinels, TakePendingConsent, Sweep under an advisory lock)
- [x] config `auth.oauthStore.postgres`, `authn.Options.OAuthStore` → `auth.WithStorage`
- [x] outage handling: authn passes upstream's 503 through; web `auth.ts` keeps the sign-in when a refresh gets
      no verdict (network, 5xx, `temporarily_unavailable`) and answers 503 so the banner shows it
- [x] `deploy/postgres/setup.sql`; `make test-postgres` as unprivileged users
- [x] two-replica proof (one front, alternating replicas, fake OIDC; local login too; outage; Bolt fails)
- [x] hand-off: generic-go-mcp v0.13.2 committed (b5c9dc9), tagged and pushed on the user's go-ahead; go.work
      dropped, go.mod on v0.13.2 (`go mod tidy`), vet + tests + `make test-postgres` green without go.work

## Phase C: image and chart
- [x] `.gitattributes`, `deploy-assets-oci.sh` (never run by me)
- [x] `charts/kagent-pwa` (kit binary variant): ConfigMap, Secret/existingSecret, SA + Role, OAuth store
      bolt|postgres, Gateway/Ingress/Certificate/DNSEndpoint, PDB only above 1 replica, validate
- [x] `deploy/values-linode.yaml`; README Deployment section
- [x] helm lint/render matrix/bad values, linode and apollo server-side dry runs
- [x] image checks on the final code: pod-like run (read-only, no caps; /healthz, /metrics, local login 200),
      multi-platform build, arm64 run (/healthz 200)
- [x] `deploy-assets-oci.sh` takes `$REGISTRY` (default myoci.example.com), mcp-linux-over-ssh style; chart default
      image and README follow

## Review (Round 3)
Verified:
- generic-go-mcp: `go vet`, `go test ./...`, `go test -race ./auth/...` (Phase A agent).
- kagent-pwa: `go vet ./...`, `go test ./...`; `make test-postgres` (also with `-race`): storagetest.Run on
  PostgreSQL (14 groups), hashed keys (no code/token text in any table), TakePendingConsent once across 10
  racers, Sweep takes turns under the advisory lock, 4 replicas migrating at once, the read/write login cannot
  create tables or migrate, connection errors hide the password.
- Two-replica proof (`internal/authn/replicas_test.go`): /register→A /authorize→B /callback→A /consent→B
  /token→A; whoami on both, refresh, old refresh token refused; store outage gives 503 (whoami) and 503
  temporarily_unavailable (refresh), and the refresh token works afterwards; a local token from one replica
  works on the other. Control: the same flow on two BoltDB files fails at /authorize (unknown client).
- Chart: see Phase C (agent report): lint --strict, render matrix, 18 bad-value messages, linode dry run (12
  objects), apollo dry run (10 objects).

Notes:
- Token keys are SHA-256 in PostgreSQL (unlike Bolt): a dump holds no usable code or token.
- Test artifact found on the way: each fake replica hashed the password itself, and local tokens carry the
  hash's fingerprint, so tokens did not cross; real replicas share one users file.
- Known limits (README): login throttling is per replica; the dynamic-client cap is soft across replicas.
