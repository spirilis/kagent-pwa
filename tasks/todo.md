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

## Chart-managed PostgreSQL (2026-12-02)
- [x] `oauth.postgres.cluster.enabled` (default on): CNPG `Cluster` `<fullname>-db`, superuser access on
- [x] Secret `<fullname>-postgres`: random owner/read-write passwords (`lookup`-preserved) + verify-full DSNs
- [x] Job `<fullname>-db-setup-<revision>` runs `files/setup.sql` (moved from deploy/postgres) every install/upgrade;
      plain resource, not a hook, so `helm --wait` can't deadlock on the app's init container
- [x] App: projected secret (existingSecret + DSNs), CNPG CA, `wait-for-db` init container; roles derived from schema
- [x] Validation: dsn/ownerDsn/role/ownerRole/ca.secretName rejected with the cluster; schema/database identifiers
- [x] linode values → chart cluster; README, NOTES
### Review
- Throwaway namespace on linode: Job waited for the primary and ran setup.sql over TLS; `helm upgrade` kept the
  passwords and ran Job -2 (Job -1 removed); init container passed once the schema existed; the oauthstore and
  authn Postgres tests (migrations race + privileges, two replicas) pass in-cluster with the generated DSNs.
  Namespace deleted.
- With the cluster off, BYO renders equal HEAD's (one comment differs); bolt renders identical. `go test`,
  `make test-postgres`, `helm lint` pass.

# Round 4 (2026-12-02): RBAC for typed-in egress Secrets — ROLLED BACK (2026-12-03)

> Rolled back at the user's request: every signed-in user must be able to save typed-in values, and per-user
> bindings can't cover users admitted by email, emailDomains, anyone or local sign-in. The full Round 4 diff (with
> the earlier uncommitted work) was saved to the scratchpad before the rollback; the chart is back at 0.1.2 and
> renders the same as the live release.

The app writes `<policy>-userui-manual` with its own ServiceAccount; before it does, it asks Kubernetes whether
the *signed-in user* may, and refuses otherwise. Kubernetes evaluates the bindings, kagent-pwa enforces.

Finding: a RoleBinding subject `{apiGroup: auth.kagent.dev, kind: User}` is rejected by the API server
(linode dry run: `subjects[0].apiGroup: Unsupported value: "auth.kagent.dev": supported values:
"rbac.authorization.k8s.io"`). So the binding names the same string as a plain RBAC subject:
`{apiGroup: rbac.authorization.k8s.io, kind: User, name: github:spirilis}`, groups likewise
(`github:acme`, `github:acme/sre`, `corp:platform-admins`, `auth.kagent.dev:authenticated`).

- [x] `kube`: `Client.Allowed(ctx, Review{User, Groups, Namespace, Verb, Resource, Name})` → LocalSubjectAccessReview
      (POST `/apis/authorization.k8s.io/v1/namespaces/{ns}/localsubjectaccessreviews`); returns allowed + reason
- [x] `manualsecret`: check the verb actually about to run (`create` for a new Secret, `update` for a replace),
      named Secret, before the write; `ErrForbidden` → 403 problem naming the user, verb and Secret. API error → fail closed
- [x] GET state gains `canWrite` (the same check, verb by existence), so the UI says so before anyone types
- [x] UI: "Enter value" rules disabled with a note when `canWrite` is false
- [x] GitHub groups lower-cased in the identity (GitHub org/team names are case-insensitive; RBAC is exact)
- [x] config `kube.accessReview` (default true); fake kube answers LSAR (deny list for the smoke)
- [x] Chart: SA Role + `authorization.k8s.io/localsubjectaccessreviews: create`; Role `<fullname>-egress-secret-writer`
      (secrets get/create/update/patch); RoleBinding `<fullname>-egress-secret-writers` pre-filled from `oauth.access.rules`:
      github users → User `<p>:<login lower>`, orgs/teams/groups → Group `<p>:<x>`; oidc subjects → User `<p>:<sub>`,
      groups → Group `<p>:<g>`; emails/emailDomains/anyone/oidc users skipped (no stable subject; NOTES says so).
      Plus `rbac.egressSecretWriters.extraSubjects` (e.g. `local:alice`). Toggle `rbac.egressSecretWriters.enabled`
- [x] Tests: kube LSAR request shape; manualsecret create vs update verb, denied, error; httpapi 403; helm render
      of subjects; `kubectl apply --dry-run=server` on linode; `make ui-test`
- [x] README + chart bump 0.1.3

## Review (Round 4)

- Deviation from the ask: subjects can't be `apiGroup: auth.kagent.dev` (linode refuses it), so bindings use
  `rbac.authorization.k8s.io` User/Group with the same names. Since these are real grants, the writer Role gives
  only create/update/patch on secrets, no get/list.
- The review runs per attempt in `Put`, so a create that loses a race is re-checked as an update (tested).
- An unchanged Secret is no write and needs no grant, so users without the grant can still edit the rest of a
  policy that has typed-in rules (`savePolicy` always PUTs the Secret for such a policy).
- That shortcut applies only when the request carries no values; otherwise a denied user could confirm a guessed
  value by 200 vs 403 (tested: re-sending the stored value is 403).
- The new-policy page asks too (by the settled name, once a typed-in rule exists), so a denied user learns before
  Create rather than from a "created, but values not saved" toast (smoke step added).
- linode LSAR for the app's own ServiceAccount: `allowed: true` with the RoleBinding named, so the request shape
  gets a real yes.
- GitHub groups are folded to lower case in `User.Groups` only (not `ProviderGroups`, which go upstream).
- Evidence:
  - `go vet`, `go test ./...` green; `make ui-test` all passed (new step: denied field disabled, screenshot read);
  - helm lint --strict; render matrix (mixed-case org/team, OIDC subjects/groups, skipped rules, dedupe,
    extraSubjects, writers off, accessReview off, rbac off, local only → Role, no binding); bad extraSubjects fail;
  - `kubectl --context linode apply --dry-run=server` of rbac + configmap: accepted;
  - linode LSAR for github:spirilis today: `{"allowed":false}` (no binding yet; the chart's binding fixes that).
- Chart 0.1.3. Not deployed, not committed.

## Round 5 — chats sorted by last use (2026-12-03)

- [x] Find why: kagent's ListSessions returns sessions by id (UUIDv7, oldest first), 100 per page at most;
      the UI kept that order, and "Recent" took the 5 oldest of the first 25.
- [x] `listChats` in `web/src/pages/chats/sessions.tsx`: reads every page, sorts by `updatedAt` (moved by kagent
      when a session is resumed or snapshotted after a turn), newest first. Used by the agent page, the chat
      swipe order and Recent. List pages re-read on open (`refetchOnMount: 'always'`).
- [x] Fake controller: "Tuesday cluster review" began earliest but was used last (12-02).
- [x] Smoke: Recent order by last use; the chat just used is first; swipe left/right from it; delete the new
      chat (first row), not a seeded one the schedule steps open.
- [x] Chart 0.1.3 / appVersion 0.1.3.

### Review
tsc (app and fake controller) clean; `make ui-test` all passed; phone-chats.png shows Tuesday cluster review
(1d ago) above Morning cluster health report (2d ago). Not committed or deployed.

### Round 5b — the order was still wrong on linode (0.1.3)
- [x] Cause: kagent moves a session's `updatedAt` only on lifecycle operations and renames. After a turn, the
      snapshot is recorded on the task (`FinishSessionQuiescence` updates `session_task`), not on the session.
      The fake controller moved `updatedAt` on every turn, so the 0.1.3 test could not catch it.
- [x] `listChats` now also reads A2A `ListTasks` once per agent, with no context, so it lists the tasks of all
      the caller's chats with that agent (history 0, no artifacts, 100 a page). Last use = max(newest task status
      timestamp, session updatedAt/createdAt). Rows show that time. Recent fetches turns only for the app's
      namespace.
- [x] Fake: no `updatedAt` change on turns (as in kagent); "Tuesday cluster review" has a second turn on 12-02.
- [x] Chart 0.1.4. tsc clean; `make ui-test` all passed (Recent: Tuesday · Morning · Untitled).

## Round 6 — swipe between list pages (2026-12-03)

- [x] `components/Pager.tsx`: `<Pager>` (useSwipe; follows the finger, slides out, `navigate(replace)` with
      `state.enter`, slides in; remounts per path so no editor state or transform carries over), `PagerPos`
      ("2 of 5" chip, class `page-pos`), `neighbours`. `.pager` CSS (pan-y, enter animations).
- [x] An agent's page → next/previous agent (Chats' Agents order); chat rows keep their own swipe (ignored).
      The chat thread's swipe between that agent's chats is unchanged (ChatPage untouched).
- [x] A schedule → next/previous schedule (Schedules order).
- [x] Tools: MCP server, agent template, and agent-with-own-tools pages each swipe within their Tools section.
- [x] Egress policy → next/previous policy; disabled while the form has unsaved changes.
- [x] Presses on buttons, fields and labels are not page swipes.
- [x] Smoke: swipe-and-back on an agent, a schedule, an MCP server, a template and a policy; a dirty policy does
      not swipe away. Chart 0.1.5. `make ui-test` all passed.
- [x] 0.1.6: the blank space under short content did not swipe (the pager ended with its content). CSS only:
      `.main:has(> .pager)` is a min-100dvh flex column and the pager flexes to fill it. Smoke checks a point
      just above the bottom bar on an agent's page is inside the pager. `make ui-test` all passed.

## Round 7 — tool activity block (2026-12-03)

Replace kagent's one-bubble-per-call/result transcript with one bordered block per run of tool activity,
updated in place (like Claude's "Using …" line).
- [x] `pages/chats/toolActivity.ts` (pure): split the transcript into bubbles and tool runs (consecutive
      tool_call / tool_result / tool_not_run parts, across messages, until prose or a decision record); pair
      results to calls by id across the whole transcript; status per call: running / ok / failed
      (`response.isError === true`, a string `response.error`, or not run).
- [x] `ToolActivity` block in ChatPage: while the turn runs, "Calling <name>…" (or "Waiting for approval:
      <name>"); "· N finished" (green) and "· M failed" (red) only once something failed. Done: "Used N tools"
      plus the same stats. Tap to expand: each call with its status, args and result (the old detail).
- [x] Fake: a turn that calls a slow failing tool then a passing one ("warnings" in the prompt).
- [x] Smoke: running line, failed/finished stats, final summary, expand shows the calls; update the steps that
      read `.bubble-agent .tool`.
- [x] Chart 0.1.7; tsc; `make ui-test`; screenshots read.

### Review
`make ui-test` all passed: one block per run ("Used 1 tool"), the live line moving from "Calling k8s_get_events…" to
"Calling k8s_get_pods… · 0 finished · 1 failed" in the same block, the summary "Used 2 tools · 1 finished · 1 failed"
(green/red checked by computed colour), the expanded ✗/✓ list, "Waiting for approval: k8s_delete_pod", and the approved
call finishing in its block. Screenshots phone-tools-live/-done read. Choices: a rejected call counts as failed (kagent
marks it isError); a call left without a result after its turn ended counts as failed; the typing dots hide while the
live block shows. Not committed or deployed.

## Round 8 — OAuth store on generic-go-mcp's file store (2026-12-06)

Ask (user): rework the OAuth logic on generic-go-mcp v0.14.0's file-based store (`auth.storage.type: file`).
Backup of the uncommitted tree before this round (in the session scratchpad; a reboot can clear it):
`/tmp/claude-1000/-home-spirilis-src-lounge/f8608259-f3de-5b55-be04-13792263eb5f/scratchpad/kagent-pwa-backup-pre-round8/`
(worktree.diff, staged.diff, untracked.tgz; the only copy of the CNPG chart work).

Decisions (user): the file store replaces PostgreSQL (bolt stays as the default); linode runs `file` on a
1-replica local-path PVC.

Plan:
- [x] go.mod → generic-go-mcp v0.14.0; `go mod tidy` drops pgx
- [x] config: drop `auth.oauthStore` / `Postgres` / `KAGENT_PWA_OAUTH_POSTGRES_DSN_FILE`; the store is
      generic-go-mcp's own `auth.oauth.storage` (`type: file`, `dir`), opened by `NewAuthService`
- [x] main.go: drop `openOAuthStore`; keep `authn.Options.OAuthStore` as the test seam
- [x] delete `internal/oauthstore`, `make test-postgres`
- [x] `replicas_test.go`: two `auth.NewFileStorage` instances on one temp dir (flaky outage wrapper and the Bolt
      control kept); runs in plain `go test`, also `-race`
- [x] chart: `oauth.store: bolt|file` (`oauth.file.dir`), persistence serves both; >1 replica needs `file` +
      persistence; Recreate only for bolt; remove CNPG Cluster, setup Job + setup.sql, init container, DSNs, CA;
      NFS `lookupcache=positive` note; chart 0.1.8
- [x] deploy/values-linode.yaml, README, NOTES
- [x] verify: vet, `go test -race ./...`, helm lint --strict + render matrix + bad values, pod-like non-root
      read-only run writing the store, `make ui-test` once

### Review
- Go: no store code of our own any more. `auth.oauth.storage {type: file, dir}` goes straight to generic-go-mcp
  v0.14.0, which opens the store. `internal/oauthstore`, pgx, `make test-postgres`, the `auth.oauthStore` config
  and `KAGENT_PWA_OAUTH_POSTGRES_DSN_FILE` are gone. main.go logs the store type and path.
- Tests (plain `go test`, no Docker any more; also `-race`):
  - `TestTwoReplicasShareOAuth`: two `NewFileStorage` instances on one directory carry the full hop-crossing flow
    (/register→A /authorize→B /callback→A /consent→B /token→A), refresh, refusal of a spent refresh token, the
    503 outage path, and local tokens across replicas.
  - `TestTwoReplicasShareOAuthFromConfig`: the same through config alone, as the chart deploys it (the
    directory is created 0700).
  - The BoltDB control still fails with `invalid_client`.
- Chart 0.1.8:
  - `oauth.store: bolt|file`, `oauth.file.dir`; the volume is mounted on the parent directory of either store.
  - Recreate for bolt, and for any persistence that isn't ReadWriteMany.
  - Gone: the CNPG Cluster, the setup Job and setup.sql, the init container, the DSNs and the CA mount.
- Evidence:
  - `go vet`, `go test -race ./...` and `make test` are green; `make ui-test` passed in one run (exit 0).
  - `helm lint --strict` passes with the base values and with linode's.
  - The bolt renders (emptyDir, PVC, local+OAuth) are byte-identical to before the change, apart from the
    version labels and the checksums those labels feed.
  - File matrix: emptyDir; PVC RWO (Recreate); 2 replicas RWO (Recreate, PDB); RWX (RollingUpdate);
    autoscaling; existingClaim (no PVC); custom dir (mount on its parent).
  - Bad values fail with clear messages: file with more than one replica and no persistence; RWOP with several
    replicas; an unknown access mode; a relative dir or `/oauth`; `postgres`; bolt with several replicas;
    persistence without OAuth.
  - The linode render passed `kubectl apply --dry-run=server`.
  - Pod-like run of the built image: two containers, read-only rootfs, uid 65532, all caps dropped, one shared
    volume. Both answered /healthz 200. A client registered on A was accepted by /authorize on B (302 to
    GitHub). The store directory was created as `0700` dirs and `0600` files owned by 65532.
- Not verified:
  - A real NFS/RWX mount (none on linode or apollo).
  - The upgrade on linode itself.
- linode's Deployment now uses Recreate (RWO PVC) where it rolled before: a short gap on each upgrade.
- Upgrading linode removes Cluster kagent-pwa-db (and its PVC) and Secret kagent-pwa-postgres. Nothing
  migrates, so the one user signs in again.
- `~/k8s/kagent-pwa/values-linode.yaml` still says `store: postgres` and needs the same edit as
  `deploy/values-linode.yaml`.
- **Deployed 2026-12-06** (on the user's instruction): `deploy-assets-oci.sh` pushed image and chart 0.1.8, and `upgr.sh 0.1.8` was run.
  - Revision 9 failed: the Recreate switch left the defaulted `rollingUpdate` behind under server-side apply.
    Fixed by patching the live strategy once; revision 10 deployed.
  - Checks: image 0.1.8, strategy Recreate, PVC kagent-pwa-oauth bound (local-path, 64Mi), the log shows
    `OAuth store type=file`, and /healthz is 200.
  - Gone: the CNPG Cluster kagent-pwa-db, its PVC and PV, Secret kagent-pwa-postgres, ConfigMap
    kagent-pwa-db-setup and the Job. kagent's own Cluster `db` was untouched.
  - `~/k8s/kagent-pwa/values-linode.yaml` was switched to `store: file` with persistence (backup in the
    scratchpad as values-linode.k8s.bak).


## Round 9: chat titles from a titler agent (2026-12-08). Done, 0.1.9 deployed to linode

Background: titles are `Session.name`, which kagent stores in its Postgres (inside the `session` row's `data`) and
sets only through `SessionService/UpdateSessionName` (owner only, max 200 characters, no leading or trailing
whitespace, no control characters). Nothing in kagent ever set it. kagent has no call that generates text
outside an agent run, so titles come from a kagent agent, which reuses ModelConfig, the egress gateway's
credential injection and Bedrock/IRSA.

Decisions (user, 2026-12-08): use a titler agent; keep titles current (re-title from the last 2-3 exchanges
after each turn); hide the titler agent in the app unless a Me option (off by default) shows it.

- [x] Config `titler.agent` / `KAGENT_PWA_TITLER_AGENT`, exposed as `titlerAgent` in `GET /api/v1/info`.
- [x] Chart: `titler.*` values; `templates/titler.yaml` (Agent, no tools; optional ModelConfig
      `<agent>-model`); fails without `titler.harness`.
- [x] `titleText.ts` (pure): `titlePrompt` (last 3 exchanges, text only, about 4 KB, current title) and
      `cleanTitle` (first line, no label/quotes/markdown/full stop, at most 10 words and 200 characters).
- [x] `titler.ts`: one queue per tab; one titler chat per user ("Chat titles"), replaced after 20 turns or when
      it can't be read; `UpdateSessionName` as the user; list caches updated in place.
- [x] Triggers: ChatPage on each completed turn; lists backfill 3 untitled chats per view, retrying failures.
- [x] Titler agent and its chats hidden from Agents and Recent; Me → "Show the titler agent" (per device).
- [x] Tap the chat title to rename it.
- [x] Chats sort by their newest turn, else creation time: no longer by updatedAt, which a rename moves.
- [x] Tests: Go (config, info); `npm run titles:check` (in `make test`); fake controller `chat-titler`;
      smoke: hidden agent, backfill, title after a turn, retitle after the next, rename, Me switch.

## Review (Round 9)
- `make test` passes; `make ui-test` 126/126 (6 new titler checks plus rename). Screenshots of the chat header
  and Me checked by eye.
- Chart rendered against `values-linode.yaml`; Agent and ModelConfig server-side dry-run against linode.
- Deployed 0.1.9 (image and chart pushed, helm revision 11). Image tag 0.1.9; healthz 200; info names
  `kagent-pwa-titler`; the Agent is Ready (harness `claude`, `default-model-config`).
- Live: one titler turn through the controller replied "cert-manager Certificate stuck not Ready, fixed with
  Cloudflare DNS-01" (test chat deleted). The open app had already titled 5 real chats (price-watch runs,
  erictest2) through its "Chat titles" chat.
- Edited `~/k8s/kagent-pwa/values-linode.yaml` (titler block).
- 2026-12-08: titler moved to `haiku-model-config` (Claude Haiku 5.5, applied from
  `~/k8s/kagent-linode/agents/modelconfig-haiku.yaml`), helm revision 12. A chat stays on the agent revision it
  started on, so the old "Chat titles" chat (Sonnet) was deleted; the app makes a new one. Live Haiku turn: "Set
  up Haiku titler config on Linode" in 4.7 s.
- Known: a typed name is replaced after the next finished turn ("keep current"); titling runs only while the
  app is open. Open: a cheaper ModelConfig (Haiku) via `titler.model.create`; a per-device off switch or pin.

## Round 10 — long turns cut at 30 s (2026-12-08), 0.1.10
- Bug: an erictest2 turn (YouTube search, then AskUserQuestion) failed with "context deadline exceeded". The
  controller logged kagent-pwa's SendStreamingMessage ending DeadlineExceeded at 30008 ms: `rpc.ts` set
  `defaultTimeoutMs: 30_000` on the whole transport, so the browser sent `grpc-timeout: 30000m` on streams too.
  Retry then re-sent the prompt into the parked turn, which failed it.
- [x] `rpc.ts`: 30 s only on unary calls; streams have no deadline (as kagent's own UI, `api/transport.ts`).
- [x] Smoke: a turn's stream carries no grpc-timeout; unary calls carry 30000m. 127/127.
- AskUserQuestion itself is supported: the claude harness defers it and parks the turn as an ask_user question,
  which the vendored HITL layer renders. kagent passes only the option labels (no descriptions or header).

- Deployed 0.1.10 (2026-12-09): image and chart pushed, helm revision 13, image tag 0.1.10, healthz 200.

## Round 11 — a scheduled NVDA run took the ENFJ chat's old title (2026-12-09), 0.1.11
- Bug: the price-watch NVDA run (12:00 ET) was named "ENFJ podcast episodes from @personalityhacker: notes and
  summaries", the titler's reply from its first turn that morning. On page load the backfill sent the titler a
  turn; the vendored client named unnamed sends `msg-<counter>`, and the counter restarts each page load. The
  titler chat already held `msg-1`, so kagent (ErrMessageAccepted, `session_tasks.go` ReserveSessionDispatch)
  replayed that old turn in 5 ms and its reply was saved as the NVDA title. User chats were not affected:
  `useConversation` sends `randomId()`; only the titler left messageId out.
- [x] `a2aGrpcConversationClient.ts`: unnamed sends get `randomId()`, not a counter. (Same counter upstream in
      kagent's `ui/src/api/conversation/a2aGrpcConversationClient.ts`.)
- [x] Fake controller: a messageId the chat already holds replays its task, as kagent does (the smoke went red
      on the old code at the first in-chat title, after an earlier reload).
- [x] Smoke: reload, send, the title follows the new turn. 128/128; `make test` passes.
- Deployed 0.1.11 (helm revision 14). The cleared NVDA run was retitled at 17:24 UTC, after 3 failed tries: a
  reload cut each titler stream while kagent kept the turn running, so the next page's send got FailedPrecondition
  (titler chat busy) and the backfill gave up until the list changed.
- Open (offered, not started): on a busy titler chat, wait for its turn to end and send again; one label for an
  untitled chat ("New chat" in the chat header vs "Untitled chat" in lists).

## Round 12 — titling moves into the Go server (2026-12-09), 0.1.12
Plan: ~/.claude/plans/to-be-clear-frontend-serene-stardust-of-21bc7f14-19c7-5385-99b1-4a48d8bc601b.md (approved).
Per-user titler chats driven by the server as the owner; one Lease elects the titling replica (others forward);
in-memory FIFO per user, ≤5 queued/running per user (429), ≤10 turns at once; browser asks and polls in the
background; rotate at 10 turns, keep 1 retired; PodMonitor; proxy refuses ListSessions all_creators.
- [x] Go stubs via `make sync` into internal/gen; internal/controller (per-user client, fail closed)
- [x] Check blocking SendMessage and the task-row format (no live-DB fixture: Go tests build kagent-shaped tasks; the smoke covers the real path)
- [x] internal/titler: prompt/clean ports, jobs, queues, caps, rotation, GC, stats + tests
- [x] internal/kube Lease + ErrConflict; internal/leader + tests; config; main wiring
- [x] httpapi: POST /chats/{id}/title, GET /titles, GET /titler/stats, forwarding + tests; info.titler
- [x] grpcproxy: refuse ListSessions all_creators + test
- [x] metrics: titler_* incl. running and queue_depth{user}, leader
- [x] Browser: thin titler.ts with background poller; delete titleText.ts and titles.check.ts
- [x] Fake controller: native gRPC over h2c; smoke updates (409, stats, console filter)
- [x] Chart: titler values, env, POD_NAME/POD_IP, lease RBAC, PodMonitor (off); lint/template
- [x] make test, make ui-test; bump 0.1.12; stop at ready to deploy

### Review (Round 12)
- Go: `internal/controller` (grpc-go as one user, refuses an empty identity), `internal/titler` (queues, caps,
  rotation, GC, stats; ports of the prompt and title cleaning), `internal/leader` (Lease, released on SIGTERM),
  title routes with leader forwarding (one hop, IP literals only), metrics. Wired in main: without a Kubernetes
  API or a pod name the replica titles alone.
- Security: everything keyed by (controller user id, chat); the owner check (GetSession as the caller) comes
  before any job or cache lookup; the proxy now refuses `ListSessions{allCreators}` (PERMISSION_DENIED), which
  had let any signed-in browser list every user's chats.
- Browser: `titler.ts` is a fire-and-forget POST plus a background setTimeout poller (pollMs from /info, paused
  while hidden, 3-min give-up). `titleText.ts` and `titles.check.ts` are gone (Go tests now).
- Fake controller serves native gRPC over h2c on the same port (preface sniffing). Smoke: 202 then 409 on a
  double ask, status done, 200 current, 404 unknown, stats; the stream-deadline check now sees unary calls from
  the reload (the browser no longer makes titler gRPC calls during a turn).
- Chart 0.1.12: titler values, POD_NAME/POD_IP, lease RBAC (create; get/update on the one name), PodMonitor off
  by default. `helm lint`, `helm template` (linode values; PodMonitor on) and the Go loader on the rendered
  config all good.
- Review follow-ups: the fake kube API now serves Leases (strict MicroTime, resourceVersion) and `make dev`/
  `ui-test` set a pod name and IP, so the smoke runs the production Lease path (and checks the holder). That
  exposed a startup window (no leader for ~5 s) where a list's title request got 503 and waited for the next
  view: the browser now retries 429/503 itself after Retry-After (3 times). maxQueuedPerUser is capped at 20
  (the status route's limit); a follower never reports a loopback/link-local/hostname leader IP (test); a
  failed kube.New no longer leaks into serve's exit error.
- Results: `go test -race ./...`, `make test`, `make ui-test`, arm64/amd64 cross builds all pass.
- Ready to deploy (not deployed).

## Round 13 — titles cut to one letter (2026-12-09), 0.1.13
- [x] Cause: `partsText` joined text parts with "\n" (TS `textOf` joins with ""); kagent stores a streamed reply
  as many text parts, so CleanTitle kept the first piece ("S", "N").
- [x] Fix: concatenate parts. Unit test with a chunked artifact. The fake titler now stores its reply in pieces
  (no final full-text frame); the smoke fails with the old join and passes with the fix.
- [x] make test, make ui-test pass. Deployed to linode (cb6af86); user confirmed titles look right.

## Round 14 — swipe through Recent (2026-12-09), 0.1.14
- [x] A chat opened from Recent swiped through its agent's chats and Back went to the agent. Recent links now
  carry `?from=recent` (as runs carry `?schedule=`); the chat swipes through Recent, across agents (each sibling
  carries its own path), shows its place in Recent, and Back goes to Chats.
- [x] One `useRecentChats` hook for the list and the chat, so "N of M" matches the list; the limit applies in
  `select` (changing it reads nothing again). Only the list the chat came from is queried.
- [x] Me: "Recent chats" (3, 5, 10, 20, 50; default 20), kept in localStorage. `stored()` helper, which the
  show-titler switch now uses too. Recent on Chats shows up to that many (was 5).
- [x] Smoke: 2nd Recent chat is "2 of 3", swipe left opens the release-notes chat with `?from=recent`, swipe
  right returns, Back lands on Chats; limit 3 on Me lists 3, still after a reload.
- [x] make test, make ui-test pass. Chart 0.1.14.

## Round 15 — Recent chats as a number (2026-12-09), 0.1.15
- [x] User asked for a number entry instead of the fixed list. Me: a number field, 1–100 (default 20). It saves
  as you type whenever it holds a whole number in range; on leaving the field anything else reverts to the saved
  number. Stored values outside 1–100 read as 20.
- [x] Smoke: 0 is not kept; typing 2 lists 2 under Recent, still after a reload, and Me shows 2.

## Round 16 — agent details card (2026-12-09), 0.1.16
- [x] Tapping the agent's name on its chats page (plain heading text, no link styling: found by accident) opens a
  read-only card, a modal `<dialog>` over ~90% of the screen; X, Escape, the back gesture or a tap outside close it.
- [x] Agent-level: namespace, ready state, harness, revision, egress policies, workspace repos, warnings. From
  the template (boxed under the template's name when `template.ref`, unboxed when inline): description, model
  config, system prompt (read-only textarea; a ConfigMap source is named, as no API resolves it), prompt sources,
  MCP servers (deduped, tools and which need approval), sub-agents, skills, plugins, output schema. The template
  is read only while the card is open.
- [x] A swipe that starts on the name still pages (the name's button is not in the pager's ignore list).
- [x] Smoke: name is not a link; swipe from it pages, no card; card size, template box with prompt and model
  config, servers once each, approval tools; inline agent without a box; ConfigMap prompt; X, Escape, outside tap.

## Round 17 — queued messages, mid-turn reload, tool timer (2026-12-10), 0.1.17
- [x] Report: a follow-up failed with "resource conflict". kagent refuses a send while a turn is open
  (KAGENT_TURN_ACTIVE); the page had reloaded mid-turn (phone resumed), lost the stream, and showed the chat
  as finished while the turn (slow tools) kept running.
- [x] A page opened or reloaded mid-turn follows the running turn (history reports `runningTaskId`; the send
  path re-attaches with SubscribeToTask, nothing sent). The turn shows as started in the same update as the
  transcript, so the page never looks idle in between. A woken phone's refresh does the same.
- [x] Queue (user's choice, like Claude): while a turn runs, typed text queues ("Queue message" button; Stop
  when the box is empty). Queued bubbles (dashed) with Send now / Remove and a hint; kept in localStorage per
  chat. Sent one at a time as turns end; held after Stop or a failed turn, and while a question waits. Send now
  cancels the turn (waits for the cancel), then sends. A send refused as busy goes back to the front and is
  retried with backoff (2 s doubling to 15 s) while the page follows the running turn; the refusal now reads
  "The agent is still working on an earlier message."
- [x] Tool timer: a call running 20 s or more shows its time ("21s", "6m 53s", "1h 02m"), counting; after a
  reload it counts from kagent's stored timeline position.
- [x] Smoke: queue and send-after-turn; reload mid-turn keeps the queue and follows the turn to its answer;
  Send now; timer appears at 20 s, counts, survives a reload. Fake: "take your time" (4 s call), "long call" (25 s).
- Note: a call stopped by Send now or Stop shows as failed in its block (existing rule for unfinished calls).

## Round 18 — queued bubble without its label (2026-12-10), 0.1.18
- [x] User: keep the dashed bubble and its Send now / Remove buttons, drop the "QUEUED" label. Screen readers
  still hear "Queued:" before the text, inside the "Queued messages" region.

## Round 19 — credential providers in egress rules (2026-12-10), 0.1.19
- [x] kagent (merge of upstream #3967) added a third rule credential, `credentialProvider {name, path}`. The app
  loaded such a rule as an empty "Existing Secret"; it now has its own chip, "Credential provider", and fields.
- [x] Validation mirrors the CRD: DNS name, reserved `k8s.io` / `kagent.dev`, path segments (no `/x`, no `..`).
- [x] Fake: admits it with the CRD's checks, seeds `github-app` (both forms). egress:check: round trip and
  accept/reject table. Smoke: show, refuse a reserved name, create, reload, switch to a Secret.
- Not done: workspace repositories gained the same field (AgentDetails shows only URLs).
- Verified: `make test vet`, fake typecheck, fake selftest 51/51, `make ui-test` all passed (second run: the first
  stopped at startup with "the fake controller exited" although the fake came up; looks like a race in WAIT_UP's
  first `kill -0 -$fake`). Screenshot read. Not tried on a real cluster.

## Round 20 — credential provider dropdown (2026-12-10), 0.1.20
- [x] Chart value `credentialProviders` (default empty) → config → `GET /api/v1/credential-providers` (signed in;
  not in the public `/api/v1/info`). With names, the egress form's provider name is a dropdown; else a text box.
- [x] User's choice: dropdown only, no server check. A saved name off the list stays as "(not listed)".
- [x] Bad, reserved and repeated names fail the helm render and the server's start.
- Verified: `make test vet`, helm lint and template (no list, a blank key, a list, bad names), `make ui-test` all passed, the real
  binary on the chart's rendered config (200 signed in, 401 signed out, not in info), screenshot read.
- Found, not changed: README's `kagent-pwa serve --config …` ignores `--config` (flag parsing stops at `serve`); the
  chart uses KAGENT_PWA_CONFIG, so it is unaffected.

## Round 21 — create and delete agents and templates; ⋮ menus (2026-12-11), 0.1.21
- [x] Server: `POST /api/v1/agents` (agent + optional inline egress policy; a blank policy name becomes the
  agent's, then -1, -2…, resolved by the server by trying to create it), rollback, Go tests.
- [x] Proxy: CreateAgentTemplate, DeleteAgent, DeleteAgentTemplate, ListHarnesses.
- [x] Forms: + New on Chats, agent and template forms (model, prompt, MCP servers, skills, plugins, egress).
- [x] ⋮ on chats (replaces swipe-to-delete), agents, and templates on Tools.
- [x] Fake controller, smoke, README, dry-run on linode, one review, commit + deploy (no git push).

Review: one round of fixes. Undoing a policy now waits out kagent's cache; a policy whose creation had no clear
answer is named in the error; S3 keys must be archives; a tap outside an open menu only closes it. Go tests, the
fake's 61 checks and `make ui-test` all pass. linode was only dry-run against: no test agents were made there.

## Round 22 — edit agents and templates (2026-12-11), 0.1.22
- [x] ⋮ → Edit on agents (Chats) and templates (Tools); pencil on the agent card; "edit" on both Tools pages.
- [x] The create forms gain an edit mode: no name field, harness read-only (CRD: immutable), no new policy. An agent
  can switch template, or to its own fields (a copy of its template's), and back.
- [x] Save = overlay on a fresh fetch (`overlayTemplateSpec` / `overlayAgentSpec`): fields the form lacks and fields
  left as loaded are kept byte for byte; emptied ones removed; unchanged loaded skill/plugin rows skip validation.
- [x] ConfigMap prompt shown as such ("Write it here instead"); a model off the list shown "(not listed)" and kept.
- [x] Stale form: save refused when `metadata.generation` changed (kagent's Update ignores resourceVersion).
- [x] Fake: harness immutable, systemPrompt xor systemPromptFrom, template specs checked on update; seeded
  outputSchema; `/fake/{agents|agenttemplates}/ns/name` (GET reads, POST bumps generation).
- Verified: `npm run agents:check` (18), fake selftest 63/63, `make ui-test` all passed (edit agent, to own fields
  and back, edit template keeping ConfigMap prompt + outputSchema, stale save refused), screenshots read; linode's 11
  agents and templates round-trip unchanged and none is refused (read-only, `e2e/roundtrip-live.check.ts`).
- Not done: editing outputSchema, promptTemplate, workspace; renaming.

## Round 23 — let the reader scroll up mid-stream (2026-12-11), 0.1.23
- [x] Report: while tokens streamed, the chat kept jumping to the bottom, even while scrolling up.
- [x] `useFollowBottom` (ChatPage): following stops at once on an upward scroll, wheel, finger drag (vertical
  only, so a swipe to the next chat doesn't count) or ArrowUp/PageUp/Home; it resumes when the page reaches the
  bottom (within 32 px) by any means, and when the user sends a message. Each chat starts following.
- [x] Fake: "write at length" streams a 30-paragraph answer in 100 pieces (~8 s).
- Verified: `make ui-test` all passed, including: follows while streaming; a touch drag up mid-stream stays put
  for 1.2 s while words arrive; back at the bottom it follows again and ends there.

## Round 24 — ↓ button while scrolled up (2026-12-11), 0.1.24
- [x] Scrolled up while more arrives: a round ↓ button, centred just above the composer (inside it, so it stays
  over the chat column on a laptop and above the keyboard). Tap: to the bottom at once, following again. It goes
  when the reader reaches the bottom by hand too.
- [x] Fake: "write at length" now streams in 160 pieces (~13 s).
- Test lesson: a quick CDP touch drag flings; momentum is the browser's. Drag slowly and wait for scrollY to settle
  before asserting the page "stays put".
- Verified: `make ui-test` all passed (↓ shown and centred over the composer, tap goes to the bottom and follows,
  a manual scroll to the bottom hides it); screenshots read in light and dark.

## Round 25 — double-tap a table to stop it wrapping (2026-12-11), 0.1.25
- [x] `useTableUnwrap` (ChatPage): a double tap (two still taps within 350 ms and 30 px, on the same table) or a
  mouse double-click on a reply's table toggles `.md-nowrap` on its `.md-scroll` frame (cells `white-space: nowrap`;
  the frame already scrolls sideways and is not a chat swipe). One wide table at a time; double-tapping another
  wraps the first. The word a double tap selects is cleared. A dblclick within 600 ms of a touch double tap is
  ignored (the phone's echo).
- [x] Fake: "show me tables" answers with two four-column tables too wide for a phone.
- Verified: `make ui-test` all passed (wraps at first; single tap nothing; double tap unwraps and it scrolls; text
  between tables does nothing; another table swaps; again wraps; no selection left; mouse double-click both ways);
  screenshot read.
- Note: the class is set on the DOM, not React state; it holds while the reply is unchanged (a finished reply
  never re-renders). A reply still streaming may redraw a table and drop it.


## Round 26 — an Agent templates page under Chats (2026-12-11), 0.1.26
- [x] Chats: an "Agent templates ›" row under the Agents list opens `/chats/templates`: New agent template first,
  then each template (description, servers, used by n agents) with its ⋮ menu.
- [x] `/chats/templates/:ns/:name`: what the template sets (the agent card's `TemplateFacts`), the agents that use
  it, then Edit, Tools and Delete.
- [x] Delete only when nothing uses it (agents by ref, the hidden titler included, and sub-agent bindings in
  agents and templates): the menu item and the button are off and say who uses it; off while the lists load. The
  write re-reads both lists first, since kagent itself deletes a template in use. Same item on the Tools page.
- [x] New / edit forms return to the page they were opened from.
- Verified: `make test` passed; the browser smoke passed (247 checks: Delete off with "Used by github-api" in Tools,
  in the templates list and on the template page; Edit and Back return to the template page; once the agent is
  deleted the template deletes from its page and lands on the list; New opens from the templates page);
  screenshots read, the Chats row in a one-off shot (the suite's Chats shot ends above it). Run through a wrapper, not `make ui-test`: in this shell
  `setsid` forks, so the recipe's `kill -0 -$fake` reports the fake as exited while it is running.


## Round 27 — the titler titles from the chat alone (2026-12-12), 0.1.27
- [x] A chat got the title "Current title still fits, but the chat has moved from": the prompt asked the titler to
  keep or change the current title, and it answered that question. `Prompt` no longer takes or shows the current
  title; it tells the titler to derive the title only from the excerpt, to ignore earlier requests and titles in
  its (reused) chat, and never to comment. `run` still compares the reply with the current name before renaming.
- Verified: `go vet` and `go test ./internal/titler/ ./internal/httpapi/` pass. The browser smoke was not run: the
  fake reads the prompt only between `<chat>` and `</chat>`, which a unit test now pins to one occurrence each.
  The live model's behaviour is unverified until deployed.
- Expect titles to be reworded more often: nothing anchors a new title to the old one now.


## Round 28 — the GEMINI-NEON-FINDINGS.md audit, checked (2026-12-13) — A and B done in 0.1.28; C, D and the second round in 0.1.29
Checked all 26 findings against the code, kagent (`feat/egress-authentications` a7d19c0) and substrate (df3a684).
Every cited line exists as quoted. None of the 9 "High" is High on linode as the live values have it
(`~/k8s/kagent-pwa/values-linode.yaml`: 1 replica, ClusterIP, Gateway, GitHub OAuth only, titler on; the repo's
`deploy/` copy lacks `titler` and `credentialProviders`). Several claims are refuted and several proposed fixes
are wrong or incomplete (noted per item). Items marked (live) can happen on linode today. apollo is out of
scope (no substrate there).
Linode, read 2026-12-13: kagent controller and CRDs a7d19c0, substrate df3a684 (the commits checked against),
kagent-pwa 0.1.27 — so the PWA's vendored client (5844fc1) is already behind the controller it talks to. 1 pod,
no restarts, no lease warnings. 9 agents, 2 templates, 4 policies, all in `kagent`: no dotted names, no shared
keys, no prefixes, no same-named policy in a second namespace, no ref with group/kind (the CRD has both
fields). The titler Agent's live prompt still has both "current title" phrases.

### A. Egress (wrong data or a blocked save)
- [x] S3 (Medium, live with a typed URL): a policy opened at `/egress/<other-ns>/<name>` writes `<appNs>/<name>-userui-manual`. Guard in
  `savePolicy` (no Secret write unless the policy is in the app namespace) and in `PolicyDetail`; the PUT body
  carries the namespace and the server refuses a mismatch (a missing one means the app namespace: an installed
  PWA may run an older bundle). The audit's `manualEnabled` one-liner does not stop the write.
- [x] B1 (Medium, live): `manualsecret.checkPolicy` takes a DNS subdomain up to 239 chars; the form checks ≤239 when a
  rule is typed-in. (The name is in no label, so 63 does not apply.)
- [x] B2 (live): send each key once; `afterSave` drops `storedKey` from rules that are no longer "Enter value"
  (else the dedupe makes rule A silently read rule B's value; dropping it on the chip change would make a
  mis-tap force a retype). `egress:check` asserts the PUT payload.
- [x] B6 (live, needs a second writer): `&& !hasTypedValues(cur)` in the reload effect.
- [x] B8 (live): typed values refuse `[\x00-\x1f\x7f]` in Go and TS (substrate's `sanitizeSecret`; tab included — the
  audit's `PREFIX_TEXT` range lets tab through).
- [x] B7 (live): a hint under Prefix ("added as typed, include the space: `Bearer `"). The placeholder stays.
- [x] B9: keep an existing ref's `group`/`kind` in `overlayAgentSpec`; `refersTo` only counts EgressPolicy refs
  (as upstream 4af86b82).

### B. Sign-in and session (browser)
- [x] S2 (live: up to 3 min of 401 polls after sign-out; no data crosses accounts): `resetTitler()` on both
  sign-out paths (timers tracked, a generation counter for an `ask` in flight), and the poll stops on 401. Read,
  not run: with local login, a tokenless poll's late 401 reaches `signedOut()`, which clears the credentials a new
  sign-in just saved. Queued drafts are removed on explicit sign-out only.
- [x] B3: `authorizedFetch` passes the token it sent to `refresh`.
- [x] B10.1 `randomId()` for `newRequestId` and the queue id. B10.2 `WhenEditor` skips a commit equal to the one
  in flight (a bare `isPending` guard would drop a preset tap). B10.4 lists follow `nextPageToken` (the template
  "unused" check depends on it). B10.5 seed `['info']` in `check()`.

### C. Server hardening (Go)
- [x] S1 (local login only; linode has none): on overflow drop expired entries first. **Decided
  (2026-12-13): when 10k live names remain, refuse every sign-in with 429 until entries expire.** No name is
  treated differently, so nothing is revealed. (Evicting unknown names only was rejected: under a spray,
  "still locked" would reveal a real name.) Done: the full-table check comes before the per-name check and
  before bcrypt, `fail` adds no name at the cap, one message for both refusals.
- [x] S4: `RawQuery = ""`; `allCreators` wants flag 0 and an exact length; content type only
  `application/grpc-web[-text][+proto]`. The controller build at a7d19c0 registers only the `proto` codec
  (grpc's, and istio's replacement under the same name), so no bypass exists today; the pin keeps that true.
  It gates every proxied RPC: first check what the vendored client and the smoke send (both
  `application/grpc-web+proto`). Done, with media-type parameters stripped and header values cloned.
- [x] S5.1: `userFrom` refuses an empty issuer (the stated trigger is unreachable; a hand-written legacy GitHub
  block without a client id is the one way in). S7: `Authz` on the GET, with the nil guard.
- [x] C1: `keepUntilExpired` drops the lead through `set(false, "")` (synchronous, logged). C2: `work` re-checks
  `s.leader` when it sets `StateRunning`. Tests for both.
- [x] B5: `KeepRetired` pre-seeded to 1 so an explicit 0 holds. B11: count only the title POST (both branches).
- [x] O1: README says `kagent-pwa --config …`; stray arguments are an error.

### D. Chart and docs
- [x] O4 (live, done in 0.1.28): drop the two "current title" phrases from the titler Agent's prompt (live on linode; 0.1.27 missed it).
- [x] O3: `fail` on titler + several replicas + `rbac.create: false`.
- [x] O2: `proxy-body-size: "16m"` in the default nginx annotations.
- [x] S6: the Service's metrics port only when `service.type` is ClusterIP; fix the `metrics.go` comment,
  `NOTES.txt` and the `values.yaml` comment.
- [x] README: `titling_off` has no `Retry-After`.

### E. Second round: the audit's addendum on 0.1.28 (2026-12-13)
The auditor accepted every refutation and added three findings and notes on C and D.
- [x] A1 (real, Low; needs two tabs, since OAuth sign-in reloads the page): `authorizedFetch` treats any
  stored OAuth session as the one that sent the request, so an old request's 401 is replayed under a new
  session's token, and a failed refresh or retry signs the new session out. Each sign-in gets a `session` id,
  kept across refreshes; a 401 acts only when the stored session is the one that sent it. `auth:check` cases
  for oauth→oauth, local→oauth and a re-login during the refresh.
- [x] A2 (real, harmless): the epoch check again after `res.json()` in `poll` and `ask`, and in `ask`'s catch.
- [x] A3 (refuted): `onPointerDown` instead of `onMouseDown` on the preset chips. Probed in Chromium and
  WebKit: `mousedown` prevention keeps the focus with touch and mouse in both; `pointerdown` prevention loses
  it on WebKit touch. No change; one smoke check pins the tap.
- [x] C4.1 (reverses "not doing"): `Close()` when the titler's `Run` returns. The Lease is released at
  SIGTERM, so turns still running overlap the next leader for up to 10 s.
- Notes taken into C and D: S1 full-table check before bcrypt and a hard cap in `fail`; S4 header clone and
  media-type parameters; B5's four config cases; S6 also gates `NOTES.txt`.
- C1 can happen on linode (the elector runs with one replica): first in C.

### Order, versions, verification
- A, B and O4 shipped together as 0.1.28 (one commit). E, C and the rest of D: 0.1.29, two commits (app,
  then chart and docs). `make test`, the new unit tests, and the browser smoke once.

### Not doing
- B4 (StrictMode): development React only, and OAuth cannot finish under `npm run dev`. B10.3: `??` matches
  kagent's nil-only default; `||` would not. S5.2: the library refuses the rule at start. bcrypt 72 bytes:
  x/crypto already errors.
- C3: skew needs >10 s between nodes and steals once, not every tick; the failed-renew drop is deliberate and
  safe. (Its fixes 2 and 3 must land together or the lead is never given up.) C4.2, C4.3: a follower's
  leftover jobs are bounded, and clearing `u.chat` re-finds the same chat. (C4.1, `Close()` on shutdown, was
  here too and was wrong: see E.)
- A3 (second round): refuted by the engine probe.
- A tab that follows a sign-out or account switch made in another tab (a `storage` listener). Without it such
  a tab sends its next click under the new account, with or without A1. Its own item if two accounts ever
  share a browser.
- S6 `user` label: the series exists only while that user has a job waiting; the README documents it.

### Separate round
- Stub drift: the pin 5844fc1 is on no branch (the fork was rewritten; reflog only), so `make sync-go` breaks
  once it is pruned. A sync to a7d19c0 changes `useConversation`/`hitl` behaviour and adds `UpgradeSession`
  (not in the proxy allowlist): its own round with the full smoke.

### Review (0.1.28: batches A and B, and O4)
- Done as planned. Beyond the plan's wording: B7's hint shows only while the prefix does not end in white
  space; an agent's switch for a policy is disabled, with the reason, when a ref of another kind holds the
  name; a rule that cannot be saved (another namespace, or no Secret access) no longer says "Saved to the
  Secret … when you save".
- Found while checking, fixed here: a tokenless request's late 401 could clear a new sign-in (`auth.ts`); a
  rule switched away from "Enter value" kept a stale `storedKey`.
- Verified: `go vet`, `go test ./...`; `egress:check` 55, `agents:check` 26, new `auth:check` 11 (its three new
  behaviours fail on the 0.1.27 `auth.ts`); `tsc -b`; `helm lint`, and `helm template` with the live values
  renders the fixed titler prompt; the browser smoke, all passed, with new sections for a policy in another
  namespace, a dotted policy name, the prefix hint, and the title poll ending at sign-out.
- Not verified: OAuth refresh paths in a browser (stubs only; the smoke signs in with a local user); ids on a
  real plain-HTTP origin (no `crypto.randomUUID` is left in `web/src` outside generated code).
- Compatibility: a 0.1.28 page still cached in a browser cannot save typed-in values against a server rolled
  back to 0.1.27. Reload after a rollback.
- The per-finding record is the response document (untracked, next to the findings document).
- Open: batch C (S1 as decided above), D (O3, O2, S6, the README line), the kagent stub sync.


### Review (0.1.29: the second round, batch C, batch D)
- Done as planned, two commits (app; chart and docs). Beyond the plan's wording: a refresh that is granted
  after a new sign-in landed no longer saves the old session's tokens over it (`auth.ts` re-reads before
  saving); the Secret read and write share one `authorized()` helper; the README states the full-table
  sign-in behaviour and that the titler needs `rbac.create` with several replicas.
- Verified: `go vet`, `go test ./...`, and every new Go test fails on the 0.1.28 source (the throttle test
  with only the new `maxNames` constant supplied, where it shows the table emptied by the spray); `auth:check` 22
  (eight of the eleven new ones fail on the 0.1.28 `auth.ts`), `egress:check` 55, `agents:check` 26;
  `tsc -b`; the binary refuses `serve --config x` with exit 2; `helm lint` and renders for ClusterIP,
  NodePort, LoadBalancer, Ingress, and the titler with and without `rbac.create`; with the live linode values
  the render differs from 0.1.28 only in version labels and a checksum; the browser smoke, 267 checks, all passed (two new: a tap on a preset with the When field focused saves once and keeps the focus).
- Not verified: the OAuth paths in a real browser (stubs only). GitHub sign-in and a token refresh on the
  live 0.1.28 were still unconfirmed when this was written (the pod's log covered 20 minutes, one user, no
  errors): check after an hour of use, before or right after deploying 0.1.29. A3 on a real iPhone (WebKit on
  Linux only).
- Mixed versions in one browser: a tab still running the 0.1.28 page drops the `session` id when it refreshes
  the token. A request a 0.1.29 tab has out at that moment, if it gets a 401, is returned as it is (one failed
  request, no sign-out); the next one works. Gone once every tab has reloaded.
- Open: the kagent stub sync (its own round).

## Round 29 — sync with kagent a7d19c0, kagent's chat code, update chat (2026-12-13), 0.1.30

The pin 5844fc1 is on no branch; kagent (and linode's controller) is at a7d19c0. Three vendored files were
edited in place here (0.1.11, 0.1.17), and kagent has since built the same features its own way. Decided:
adopt kagent's chat code and port the chat page; add UpgradeSession in the same round.

### 1. Generated stubs (no behaviour change)
- [x] `web/src/gen` and `internal/gen/kagent/api/v1` at a7d19c0; builds and checks pass with the old chat code

### 2. kagent's chat code and the chat page
- [x] `scripts/sync-kagent.py`: re-apply two local edits with count checks (P1: `refreshTranscript` follows a
      running turn; C1: an artifact's time from its timeline position); refuse a dirty kagent tree; warn when
      HEAD is on no remote branch; the docstring no longer says "verbatim"
- [x] `ChatPage.tsx`: the queue sends with `sendQueued` under the item's id; a busy refusal stays quiet and
      follows the running turn; a message never accepted returns to the queue; Retry / Dismiss
- [x] Sign-in links (`url_elicitation`): a card, and the link on a tool approval that carries one
- [x] Fake controller and smoke: busy refusal from a second page, a hidden page shown again, a send that
      fails before acceptance, the sign-in card
- [x] `Chart.yaml` 0.1.30, README

### 3. Update a chat to the agent's latest revision
- [x] Proxy allowlist: `SessionService/UpgradeSession` (update, sessions), with a test
- [x] `ChatPage.tsx`: the notice and **Update chat** when `availableRevision` is set
- [x] Fake controller (`availableRevision`, `upgradeSession`), selftest, smoke, README

### Not doing
- Files in the composer, restore-to-composer on Stop, `RevertSession`, share links and their polling.
- Offering P1 and C1 to kagent: later, and then both patches go away.

**Review (0.1.30, part 2).** `make sync` now re-applies P1 and C1 by exact replacement with a count check, after
checking every anchor (and the `attachments.ts` cut) before it writes anything. Two runs give no diff. With an
anchor altered in a scratch kagent tree it exits 1 ("changed upstream: update this script") and leaves the app
untouched. A dirty kagent tree is refused. Every vendored file except the three edited ones is byte-identical to
a7d19c0. The chat page sends with `sendQueued` under the queue item's id. A send that was not accepted goes back
to the front under the same id. A busy refusal is hidden from the first render; the page waits 2 s → 15 s and
follows the running turn through P1. Retry after a pre-acceptance failure sends the item from the queue, or reads
Dismiss if the item was removed. Typed text while a question waits still goes through `conv.send`, because
`sendQueued` never answers a question. Sign-in links show as a card, and as a link on a tool approval; the live
tool line reads "Waiting for sign-in". The fake has a sign-in turn (alone, or on an approval) and a send that is
refused once. Checks: tsc, `make test`, go vet, the fake selftest (74 checks) and the smoke (283 PASS, 0 FAIL,
16 of them new).

**Review (0.1.30, part 3).** The proxy lets `SessionService/UpgradeSession` through as (update, sessions). A Go
test checks that it is forwarded and that `RevertSession` is still refused (Unimplemented, never forwarded). When
kagent sets `availableRevision`, the chat shows a notice in a sticky block with the top bar: "*agent* has changed
since this chat started." with **Update chat**. The button is disabled with the reason while a turn runs, a
question waits or the queue is sending. The call is `upgradeSession` with a 150 s timeout. While it runs, or while
the session's operation is UPGRADE (re-read every 3 s then), the notice reads "Updating…" and the queue and the
composer wait. On success the session query takes the returned session and a "Chat updated" toast shows; on
failure the toast carries the server's message and the notice stays. The session is re-read when a turn ends, so
the notice appears without a reload. The fake derives `availableRevision` and has `upgradeSession` (refused during
a turn and while a question waits, with kagent's messages). Its `POST /fake/agents/{ns}/{name}` now also gives a
ready agent a new revision. The connection-banner step of the smoke had a race: the app retries a failed query
once after about a second, that retry could land after the unroute, and the banner then recovered before Retry
was pressed. It now waits 2 s before the unroute. Checks: go vet, go test, `make test`, tsc, the fake selftest
(82 checks) and the smoke (290 PASS, 0 FAIL; 7 new).

**Review (0.1.32, About card).** Tapping the kagent tape (phone header, laptop sidebar) opens a modal card, 70% of
the screen: kagent-pwa's version, kagent's, the signed-in user (name and principal; Me has the rest), and for an
OAuth sign-in a live clock: signed in N ago, token issued N ago, refresh in N ("due with the next request" once
passed, since the refresh is lazy). OAuth credentials now keep `signedInAt` (set at sign-in, carried through every
refresh) and `issuedAt` (reset by each refresh). Credentials stored by earlier versions get neither made up:
`issuedAt` appears at the next refresh, `signedInAt` at the next sign-in. The card re-reads storage every second,
so a refresh by a request or another tab shows. It is mounted only while open (a closed dialog labelled
"kagent-pwa" matched the smoke's `getByLabel('Agent')`). Pages with a back link and the full-screen chat have no
tape, so no card there. Checks: tsc, `make test` (auth:check +6: carry/reset on refresh, legacy credentials,
local, duration formatting), and the smoke (297 PASS, 0 FAIL; 7 new, including the OAuth rows rendered against the
real server by storing the local bearer as OAuth credentials).

**generic-go-mcp v0.15.1 (0.1.33).** Bump only in the server: the library's routes are mounted whole, so its new
`/revoke` is served, and the config decoder already refused unknown keys. The `flaky` store wrapper in
`replicas_test.go` now forwards `auth.TokenTaker` (the atomic claim of a code or refresh token, failing like the reads
while down), so the replica and outage tests run the path production runs instead of the get+delete fallback.
Checks: vet, `go test -race -count=1 ./...` (107, none skipped; two replicas on one file store, and the BoltDB control),
`make test` (egress, agents and auth checks), `make ui-test` (297 PASS, all passed), `helm lint`, render with the
linode values. Optional later: call `/revoke` from the UI's sign-out.

Deployed 0.1.33 on linode with `upgr.sh 0.1.33` (rev 36): pod on the pushed digest; live metadata advertises `/revoke`,
an empty POST there is 400 `invalid_client`, `/healthz` and `/ui/` 200.

**Sync with kagent c546c7e (0.1.34).** kagent is on upstream `main`, where the EgressRule authentications array
landed as #3762. `make sync` changed only the three `SOURCE` files: the generated clients, the conversation code and
the Go stubs are the same bytes as at a7d19c0, and P1, C1 and the attachments cut still apply. The pin now names a
commit on `origin/main` (a7d19c0 was on no branch, so `make sync-go` could not find it). Upstream since then, none of
it needing a change here: #3953 caps a blocking replay of an accepted SendMessage at 30 s (the titler sends a new
message id every time, the browser only streams), #3969 turns kagent's conversation record page into a dialog (no
links to it here). Not taken: `@connectrpc/connect` 2.4.1 (here 2.3.0; `connect-node` would move with it). Checks:
`make test vet`.

Deployed 0.1.34 on linode with `upgr.sh 0.1.34` (rev 37): pod on `kagent-pwa:0.1.34`, 1/1 ready, `/healthz` and `/ui/` 200.

## Sync with kagent 986ee31d, substrate 737d06e1e (2026-12-17), 0.1.35

linode runs both commits since this morning. Ten kagent commits since c546c7e:

- #4020 a reused `messageId` with different content is refused (INVALID_REQUEST) instead of replaying the old turn.
  The app complies: a queue item keeps its text with its id, Retry of a started turn takes a new id, the titler makes
  a new id per send. The fake still replayed whatever came: fixed below.
- #3970 a lost send names its reason (`KAGENT_RUNTIME_CRASHED` / `KAGENT_RUNTIME_UNAVAILABLE`), and a plain delete works
  on a crashed chat. Both arrive as `Internal`, which the conversation client does not re-attach after, so the chat
  shows kagent's message as a failed turn. kagent's UI does not read the reasons either; no third patch here.
- #3934 incremental artifact saves: off by default, and reads return the whole task either way.
- #3631, #4056 a WorkerPool in another namespace: harness forms only, which the PWA does not have.
- #4023 P-384 keys: the PWA calls the controller over plain HTTP and checks none of these tokens.
- #4041 telemetry, #4052 an e2e test, #4027 a review skill, #4001 istio: nothing here.
- substrate rc.1..main: volume reference policies in ateapi (unused here), ES384 actor tokens, `*.kagent.svc` egress
  origins checked against the servicedns CA, policy caching. No change to egress rules or credential providers as the
  PWA writes them. Its stubs come through kagent's pin and did not change.

- [x] `make sync`; `Chart.yaml` 0.1.35
- [x] Fake controller: refuse a reused `messageId` with different content, compared as kagent does (`openingContent`)
- [x] Checks

**Review (0.1.35).** `make sync` changed the three `SOURCE` files and one comment in `system_pb.ts`; P1, C1 and the
attachments cut still apply. For users 0.1.35 behaves as 0.1.34 does. `make ui-test` could stop with "the fake
controller exited" while the fake was fine, and leave it running: the first check looked for the fake's process group
before `setsid` had made it. It now checks the pid. Left open: linode has `sessions.automaticRecovery` unset, so a chat
whose runtime crashes mid-turn keeps refusing messages as busy (the app has no `RevertSession`); turning it on lets
kagent's new sweeper settle such a chat by itself. Checks: `make test vet`, tsc, the fake selftest (85 checks, 3 new),
the smoke (297 PASS, 0 FAIL).

Deployed 0.1.35 on linode with `upgr.sh 0.1.35` (rev 38): pod on `kagent-pwa:0.1.35`, 1/1 ready, `/healthz` and `/ui/` 200.
`sessions.automaticRecovery` is now on there too (kagent rev 14, same build), which closes the point left open above.

## Pages open at their top (2026-12-17), 0.1.36
- [x] Report: leaving a chat showed the Agents, not the Recent chats. Nothing reset the window's scroll on navigation,
  so Chats opened at the chat's position (its bottom). Reproduced on 0.1.35: chat at 93, list at 93.
- [x] `Layout`: a pushed or replaced page opens at the top. The browser's back and forward keep restoring the place, and a
  chat still goes to its newest message.
- [x] Smoke: back from a scrolled chat, on a short screen, opens Chats at the top.

Deployed 0.1.36 on linode with `upgr.sh 0.1.36` (rev 39): pod on `kagent-pwa:0.1.36`, ready, `/healthz` and `/ui/` 200.

## Tool approvals: per call, a reason, and a mark on waiting chats (2026-12-17), 0.1.37
Asked: decide each tool call of a pause separately (with a switch on Me to turn that off), write a reason when
rejecting (a button opens the field), and mark the chats that wait for the reader. Nothing vendored changes: kagent's
`answerToolApproval` already takes one decision per call with `rejectionReason`.

- [x] Approval card: one call keeps Approve / Reject; several calls each get Approve / Reject and one Send (kagent
  refuses a response that leaves a call out). "Add a reason" opens a field; the reason goes with rejected calls only
  (kagent refuses one on an approved call). The transcript record shows it.
- [x] Me: "Decide each tool call separately", on by default, on this device.
- [x] Chat rows (Recent and an agent's chats): "Waiting for you" when the chat's newest task is input-required or
  auth-required, read from the ListTasks pages the lists already fetch. The chat page keeps the cached lists in step.
- [x] Fake controller: a two-call pause; a response must decide every call once and give no reason for an approval;
  the rejected call's result carries the reason. Selftest and smoke checks.
- [x] `Chart.yaml` 0.1.37, README.

**Review (0.1.37).** The approval card takes one decision per call when a pause asks for several, with Approve all /
Reject all to fill them in and Submit decisions to send; with one call, or the Me switch off, it is Approve / Reject as
before. Add a reason opens a field (up to 1000 characters; kagent sets no limit) whose trimmed text goes with rejected
calls only and shows under the call in the transcript, also after a reload. Chat rows show "Waiting for you" from the
state of the chat's newest task, read from the ListTasks pages the lists already fetched (no new requests); the chat
page updates the cached lists as a question arrives or is answered. The first smoke run caught that the card's end
slid under the composer when a reason field opened: the card now tells the page it grew.
A one-off check with the screen shortened as the keyboard does found the card's buttons under the composer: nothing
scrolled on a resize. The chat now keeps its end in view on a resize while following (every chat, not only the card).
Found and not fixed (upstream, read in the source at 986ee31d, not reproduced): kagent's scheduler sends its prompt
without the HITL extension. The ADK runtimes attach the approval payload only for a caller that activated it
(`BuildHITLStatusMessage`), so a scheduled run on them pauses with prose and no decision ids: the chat is marked but
offers no Approve, and a reply in words reaches the model as a new turn that leaves the paused call behind. The Claude
and Codex harnesses attach it always (`inputRequiredMessage`), one call per pause, so there a scheduled pause can be
approved, and the per-call card only ever shows for ADK agents. The scheduler's `stop` leaves a paused task alone.
Checks: `make test vet`, tsc, the fake selftest (90 checks, 5 new), the smoke (316 PASS, 0 FAIL, 18 new), helm lint.

Deployed 0.1.37 on linode with `upgr.sh 0.1.37` (rev 40): pod on `kagent-pwa:0.1.37`, 1/1 ready, `/healthz` and `/ui/` 200.
Tool approvals are still untried against real kagent there: no agent has `requireApproval` on.

## The GEMINI-NOTES.md audit, checked (2026-12-18), 0.1.38
Checked all 18 rows against the code at 0.1.37 and kagent (pin 986ee31d, main e125e15c; linode runs 8cceede8). The
per-finding record is `GEMINI-NOTES-RESPONSE.md` (untracked, next to the notes). Every cited line exists; none of the
seven rows rated High is High on linode; seven claims are false and five re-raise Round 28 decisions.

### Doing
- [x] #7 (the one with weight): `POST /api/v1/agents` read up to 16 MiB into `map[string]any` (a 16 MiB body of small
  values: 650-740 MB in a standalone decode, limit 256Mi). Cap 2 MiB. ListSessions read through a 64 KiB cap. An
  oversized body on a streamed method answers INVALID_ARGUMENT, not UNAVAILABLE.
- [x] #2: `key` on `<AskUser>` (a question answered elsewhere and a longer one found on wake threw in render).
- [x] #1: `inChat` no longer matches `/chats/:ns/:agent/edit` (the page opened scrolled and lost the tab bar).
- [x] #3: a message stays in storage until kagent accepts it (leaving, a reload or a killed tab lost it); Send now
  waits for an update or a history load.
- [x] #13, #12: "Connected again" times out on its own; an aborted request leaves the outage banner; the synthetic
  503 carries a `code`; `preference` follows a cleared storage.
- [x] #14c, #14b: egress fields disabled while saving; a typed value left on a rule of another type is cleared by a save.
- [x] #16b: a schedule field follows the saved value only while nothing unsaved is typed in it.
- [x] #17a, #17b: "None" waits for the templates; an edit form waits for a fresh read of what it edits.
- [x] #4a: P1 does not follow a turn after the page went away (in `sync-kagent.py`, checked against the pin).
- [x] #14a: Secret keys are pruned after the policy update, not before (no API change).
- [x] `Chart.yaml` 0.1.38; `make test vet`, web build, helm lint, the smoke once.

### Not doing
- #6 `validIP`: it refuses mapped loopback, the metadata address and zones already (ran); Lease write is the boundary.
  `lastRenew`: a no-op, and C3.
- #15: this UI cannot make a duplicate binding and the Claude and Codex translators refuse one; a failed discovery
  still lists the server, so Delete works, and without `|| !server` it would answer NotFound.
- #13 SwipeRow close-on-click (close-on-press is the documented design); #4 abort every controller on unmount
  (Stop-then-leave would no longer cancel); #17 gate on `!isFetching` (unmounts the form on every poll).
- Decided before: #11 StrictMode (B4), #12 `storage` listener, #9 failover state and follower eviction (C4.2, C4.3).
- #5 (local login, off on linode): the overshoot is bounded by what is in flight; a bcrypt semaphore answering 503 is
  a cheaper sign-in block than the full table. #8, #9c-e, #10, #18: unreachable, harmless or documentation.
- Upstream, not patched here: `refreshTranscript`'s unconditional `setPending`, `run()` not aborting the prior
  controller, unfiltered artifacts on re-attach, legacy `answerAt`, `retryAfterMs: 0`.

### Review (0.1.38)
Done as planned, all eight groups. Beyond the plan's wording:
- #7: an agent body over the limit answers 413 `too_large` (the 400 said "body must be {name, spec, …}"). The limit
  is one constant, `maxJSONBody` (2 MiB), shared with the egress-secret PUT. At 2 MiB the worst body still costs about
  80 MB to decode (standalone probe; 650-740 MB at 16 MiB), so one request no longer kills a 256Mi pod and three at
  once still could. Only a signed-in user can send one.
- #3: the message being sent is held in the queue's storage, off the list, until kagent accepts it (`hold` /
  `release` in `useQueue`), which also covers a message typed and sent directly. A stored message that is already in
  the loaded transcript under its id is dropped, not sent again (kagent would replay its turn).
- #16b: the fields follow the saved value while clean, or while they hold exactly the text last sent (so the
  server's own form of it is taken). Splitting the two effects alone left Enter-then-type and Save prompt wiping.
- #17b: `useAgent` / `useTemplate` take `fresh` (refetchOnMount: 'always'); the edit pages wait for
  `isFetchedAfterMount`, once. A failed re-read still shows the form from the cached copy, as before.
- #14a: `secretSteps` (pure, in `egress:check`). The save reads the Secret's keys first (one more GET per save of a
  policy with typed-in rules), keeps them through the write before the update and removes them after it. A failed
  removal is tried twice and then said in the toast: the policy is saved. When both sets exceed 64 keys the old
  order is used.
- #4a: P1 is now two edits (the line, and a `goneRef` set in an effect so StrictMode's second mount clears it).
  Checked by applying the script's P1 to `git show 986ee31d:ui/src/api/hooks/useConversation.ts`: equal to the
  vendored file after its banner. `make sync` was not run (it vendors the checkout's HEAD, not the pin).

Verified:
- `make test vet`: the Go suite with two new tests (`TestProxyRefusesAnOversizedBody`,
  `TestCreateAgentBodyLimit`), both failing on the 0.1.37 server code (201 for a 2 MiB+1 agent, grpc-status 14
  for an oversized call, an oversized ListSessions passed on); `egress:check` 63 (8 new), `auth:check` 29 (1 new),
  `agents:check`; `tsc -b`, the fake's typecheck, `helm lint`.
- #14a end to end in `egress:check`, with the server stood in for: `savePolicy` on a refused update makes GET,
  one PUT that still lists the dropped key, the update, and no second PUT; on an update that works, the removal
  follows. In the smoke, "removing a rule removes its key from the Secret and the policy" passes through the new order.
- The browser smoke: 321 PASS, 0 FAIL (5 new: a question swapped while the page slept, a reload with a send on its
  way, the agent edit page at its top and with the tab bar). Run again with the `key` and the route test taken out:
  exactly those three steps fail (the old pick still shown; the form at scroll 8; no tab bar), 318 pass.
- The inChat test run in node over every route shape.

Not reproduced in a browser (read and reasoned, or covered by a pure check only): Send now during an update, the
"Connected again" timer and the aborted-request banner, the synthetic 503's text on a page, the schedule fields,
"None" before the templates load, the stale edit form, P1 after unmount, and the egress fields disabled during a
save. A stored message that kagent already has (accepted as the page went away) being dropped rather than sent
again: the smoke holds the request before it reaches kagent, so that case is untested; kagent answers a resend
under the same id with the old turn either way. The reload step was not run against the old queue code: there a
message sent directly was never in storage, so the step's first reading would be empty.

Deployed 0.1.38 on linode with `upgr.sh 0.1.38` (rev 41): pod on `kagent-pwa:0.1.38`, 1/1 ready, no restarts,
titler lease held, `/healthz` and `/ui/` 200. None of the fixes has been tried against real kagent there yet: the
checks ran against the fake controller.

## Cron schedules in plain words (0.1.39, 2026-12-18)
Idea from kagent's UI (#3933, `describeCron`); written anew here, as theirs words weekday 7 (which kagent refuses)
and leaves `0 */2 * * *` and `*/15 9-17 * * 1-5` raw.
- [x] `web/src/pages/schedules/cron.ts`: lists, ranges, steps and names, read as robfig/cron reads them. Words only
  when they say exactly when it runs, else the expression. `*/7 * * * *` is no longer "Every 7 minutes".
- [x] The timing line wraps in the Schedules list: on one line the long words lost the time zone (seen in the smoke's
  screenshot, not by a check; the smoke checks it now). A long expression without words breaks anywhere, there and
  in the form's label, so it does not run under the row's switch.
- [x] `npm run cron:check` (in `make test`), smoke steps, README, `Chart.yaml` 0.1.39.

Verified: `make test vet`, helm lint, the smoke (331 PASS, 0 FAIL). Once, outside the repo: 1.5 million random
expressions, the 124,390 that got words run through robfig/cron v3.0.1: none refused, none without a next run, no two
with the same words and different run times, no schedule with two wordings; and the words, read back into run times
by a separate small parser, matched robfig's for every one.
The describer is a pure function of the field's text, so it has no state to race.
Known and left: "Monthly on the 31st" skips months without one, as the words usually mean.

Deployed 0.1.39 on linode with `upgr.sh 0.1.39` (rev 42): pod 1/1 ready, titler lease held, `/healthz` and `/ui/` 200,
and the served bundle holds the new wording. Not looked at signed in there.

## Gemini's thought signature hidden in chats (0.1.40, 2026-12-20)
Seen in a chat with a Gemini agent on the new `kagent` Harness: a `{ "thoughtSignature": "…" }` block after each answer.
Cause, in kagent: Gemini ends a response with an empty-text part carrying only its thought signature; go/adk's
`genAIPartConverter` hands it to ADK's `ToA2APart`, whose fallback turns the whole genai Part into an untyped data
part, stored in the answer's artifact (seen on linode: parts `[text, data{thoughtSignature}]`). Both UIs draw an
unknown data part as JSON.
- [x] `layoutTranscript` (toolActivity.ts) skips such a part as it skips empty text: not drawn, no empty bubble,
  does not split a tool run. Other unknown data is still shown. Stored chats are covered too.
- [x] `npm run transcript:check` (in `make test`); the fake controller answers "… as Gemini …" with the signature
  part; smoke steps live and after a reload. README, `Chart.yaml` 0.1.40.

Verified: `make test vet`, fake selftest (90), the smoke (332 PASS, 0 FAIL). The check fails 3 of 10 without the
filter; the smoke step was not run against the old code.

Deployed 0.1.40 on linode with `upgr.sh 0.1.40` (rev 43): pod on `kagent-pwa:0.1.40`, 1/1 ready, no restarts, titler
lease held, `/healthz` and `/ui/` 200, and the served bundle holds the filter. Not looked at signed in there.

## Sync with kagent f461739a (v1.1.0-17), TLS passthrough shown (2026-12-22), 0.1.41
Checked against kagent 1.1.0: nothing breaking, nothing new to vendor. No vendored file changed from the pin (986ee31d)
to v1.1.0, nor to what linode runs (v1.1.0-6-g4603bb46). The controller's new TLS port (8444) is beside 8083, which the
app keeps using. After 1.1.0: `session_creator` in ResolveAgentIdentity (unused here) and #4076, `tlsPassthrough` in an
EgressPolicy, with `destinations` now optional. linode's CRD does not have the field yet.
- [x] `make sync`: the three `SOURCE` files and `agent_identity_pb.ts`; P1, C1 and the attachments cut still apply.
- [x] A policy's page shows its passthrough hosts and ports read-only (as kagent's UI does); the list names and counts
  them. A save kept them already (`resourceFromDraft` lays the form over the loaded spec).
- [x] The form's rules: no destination needed when something is passed through, and each hostname and port counts toward
  the 64. The entries are read from the loaded policy, not copied into the draft, so a reload cannot leave them stale.
- [x] Fake controller: the CRD's rules for the field, a passthrough-only policy (`pinned-tls`), empty lists left out.
- [x] `egress:check`, fake selftest, smoke steps, README, `Chart.yaml` 0.1.41.
Left: a host and port both passed through and listed as a destination is accepted by kagent but grants nothing; the form
does not warn (nor does kagent's), and the agent's row says "Not applied" with the reason.

Verified: `make test vet`, helm lint, the fake selftest (94), the smoke (337 PASS, 0 FAIL), its screenshots read. Not
tried against a real kagent with the field.

Deployed 0.1.41 on linode with `upgr.sh 0.1.41` (rev 44): pod on `kagent-pwa:0.1.41`, 1/1 ready, no restarts, titler
lease held, `/healthz` and `/ui/` 200, and the served bundle holds the new card. Not looked at signed in there.

## Round 29 — AI agent generator on kagent-pwa-titler (0.1.42)
- [x] Vendored `tools`, `harnesses`, `models` Go stubs via `make sync-go` (commit `f461739a8100`).
- [x] Updated `kagent-pwa-titler` system prompt (`charts/kagent-pwa/templates/titler.yaml`) for dual `<chat>` and `<agent-gen>` modes; bumped chart to `0.1.42`.
- [x] Added Prometheus metrics (`kagent_pwa_agent_gen_*`) in `internal/metrics`.
- [x] Extended `internal/controller` with inventory read methods and `CreateToolServer`/`DeleteToolServer`.
- [x] Implemented `internal/titler/agentgen.go` and separate `"Agent generator"` chat per user in `internal/titler/service.go`, sharing `maxConcurrent`, `rotateAfter`, `keepRetired`, `gcInterval`, and leader election with `"Chat titles"`, plus size-based rotation (`MaxGenChatChars`).
- [x] Added `POST /api/v1/agents/generate` with leader forwarding (`internal/httpapi/titles.go`) and extended `POST /api/v1/agents` with atomic `mcpServers` creation and rollback (`internal/httpapi/agents.go`).
- [x] Built `/chats/generate-agent` dedicated Review/Refine UI (`web/src/pages/agents/AgentGeneratePage.tsx`, `generate.ts`), stripping all secrets before refinement and preserving user-typed secrets across refinements; added `Generate with AI` in `+ New`.
- [x] Added fake controller `<agent-gen>` support, `web/e2e/agent-gen.check.ts`, and `smoke.mjs` end-to-end coverage; updated `README.md`.

Deployed 0.1.42 on linode with `upgr.sh 0.1.42` (rev 45): pod `kagent-pwa-5c4f66888f-xp6lw` on
`oci.spirilis.net/library/kagent-pwa:0.1.42`, 1/1 ready, 0 restarts, titler Lease held (`10.42.0.201`),
`/healthz` (`version: 0.1.42`), `/api/v1/info` (`titlerAgent: kagent-pwa-titler`), and `/ui/` all 200.
`Agent/kagent-pwa-titler` updated to generation 4 (`observedGeneration: 4`, `Ready=True`, revision `ba11e05b…`)
with the dual `<chat>` and `<agent-gen>` system prompt.

## Generator WebSearch & Substrate egress guidance (0.1.43)
- [x] `charts/kagent-pwa/templates/titler.yaml`: forbid all tool calls in `<chat>` mode; allow `WebSearch` (when available on the harness) in `<agent-gen>` mode to verify real domains, `www.`/subdomain redirects, official API hosts, and MCP docs.
- [x] `internal/titler/agentgen.go`: add `<schema>` guidance for `WebSearch`, Substrate's exact-hostname DNS egress matching (mentioning allowed origins in the generated `systemPrompt`), and the `claude` vs `kagent` (`golang-adk`) harness trade-off.
- [x] `internal/titler/agentgen_test.go`, `README.md`, `charts/kagent-pwa/Chart.yaml` (`0.1.43`). No `egressPolicyRefs` added to `kagent-pwa-titler`.

Deployed 0.1.43 on linode with `upgr.sh 0.1.43` (rev 46): pod `kagent-pwa-649868c9d7-jqqdb` on
`oci.spirilis.net/library/kagent-pwa:0.1.43`, 1/1 ready, 0 restarts, titler Lease held (`10.42.0.202`),
`/healthz` (`version: 0.1.43`), `/api/v1/info` (`titlerAgent: kagent-pwa-titler`), and `/ui/` all 200.
`Agent/kagent-pwa-titler` updated to generation 5 (`observedGeneration: 5`, `Ready=True`, revision `b0440a81…`)
with `WebSearch` allowed in `<agent-gen>` and tools forbidden in `<chat>` (no `egressPolicyRefs`).

## Live generator chat feed dialog (0.1.44)
- [x] `internal/controller/controller.go`: add `SendStream` using `SendStreamingMessage` (with `GetTask` fallback on EOF and best-effort `CancelTask` on cancel).
- [x] `internal/titler/agentgen.go`, `service.go`: add `GenEvent`, `eventsFromA2AFrame`, and `GenerateAgentStream` (pre-flight checks before emitting any event).
- [x] `internal/httpapi/titles.go`: content-negotiate `Accept: text/event-stream` on `POST /api/v1/agents/generate` with lazy SSE start, 15s keepalive, and `FlushInterval: -1` on leader forwarding.
- [x] `web/src/api.ts`, `GeneratorFeedDialog.tsx`, `AgentGeneratePage.tsx`, `app.css`: 90% overlay `<dialog>` showing live prompt, status, expandable tool calls, and streamed reply text, bypassing `watched()` so `.net-slow` never fires during generation or refinement.
- [x] `web/e2e/fake-controller/a2a.ts`, `smoke.mjs`, `charts/kagent-pwa/Chart.yaml` (`0.1.44`), `README.md`.
- [x] Verified: `go test -race ./internal/titler ./internal/httpapi ./internal/metrics`, `make test vet`, `fake:typecheck`, `vite build`, `helm lint --strict`, and `make ui-test` (`all passed`, 0 console errors); inspected `phone-agent-gen-feed.png`.

Deployed 0.1.44 on linode with `upgr.sh 0.1.44` (rev 47): pod `kagent-pwa-5bf87cd8c4-jdk8w` on
`oci.spirilis.net/library/kagent-pwa:0.1.44` (`sha256:1eb0853d9ba9a26925dcd3b818469cea85d0fa556eb415293537ace3f837d5f9`),
chart `oci://oci.spirilis.net/helm/kagent-pwa:0.1.44` (`sha256:14246d08c213fd888adf5847676817a0f6140d5ef0f2f824188454f7f298a7f9`),
1/1 ready, 0 restarts, titler Lease held (`10.42.0.203`), `Agent/kagent-pwa-titler` (`gen=5 obs=5 Ready=True`),
`/healthz` (`version: 0.1.44`), `/api/v1/info` (`titlerAgent: kagent-pwa-titler`), and `/ui/` all 200.
