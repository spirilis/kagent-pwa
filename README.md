# kagent-pwa

A phone-first web app for [kagent](https://kagent.dev), installable from Chrome on Android. The bottom bar holds
**Chats** and **Schedules**; the ☰ menu holds the rest:

- **Chats**: chat with your agents, with streamed answers, tool calls, tool approvals and questions from the agent. A message sent while the agent is still working is queued (a dashed bubble, kept in the browser) and goes when the turn ends; Send now stops the turn and sends it at once. A message stays in the browser until kagent has taken it, so one on its way when the page reloads or the app closes goes when the chat is next opened. A message kagent does not take goes back to the front of the queue: one refused because another tab's turn is running waits quietly while the page follows that turn, and one that failed shows the error and goes again on Retry. When an MCP server needs you to sign in, the chat shows its link (it opens in a new tab, with the host shown in full) with I've finished and Decline; a tool approval that carries such a link shows it above Approve. A tool approval that asks for several calls at once takes Approve or Reject for each, then Submit decisions; "Decide each tool call separately" on Me (on by default, kept in the browser) turns that into one answer for all. Add a reason opens a field whose text goes to the agent with a rejection and stays in the transcript. A chat whose agent waits for you (an approval, a question or a sign-in link) is marked Waiting for you in Recent and in the agent's chats; a scheduled run that pauses is marked too. kagent sends scheduled prompts without the approval extension: an agent on the Claude or Codex harness still pauses with an approval the chat can answer, while one on kagent's own (ADK) runtime pauses with a sentence only, so its chat shows no Approve and a reply in words starts a new turn that leaves the paused call behind. When the agent has changed since a chat started, a line under the chat's title says so, with Update chat (kagent's UpgradeSession). It is disabled, with the reason, while a turn runs, a question waits or the queue is sending, and the queue waits while the update runs. A chat opened or reloaded mid-turn, or shown again after the phone slept, follows the running turn, and a tool call running 20 s or more shows how long it has run. A streaming answer keeps its newest words in view until you scroll up to read; then a round ↓ over the message box says more has arrived, and tapping it (or scrolling back to the bottom) follows the answer again. Tables in a reply wrap to fit the screen; double-tap one to stop it wrapping and scroll it sideways, and double-tap it again to wrap it. Only one table runs wide at a time: double-tapping another wraps the first. Tapping an agent's name on its chats page opens a read-only card with its details: system prompt, model config, template, MCP servers and egress policies.
  Swipe left or right to step through the list you opened the chat from: an agent's chats, Recent (every agent's,
  most recently used first) or a schedule's runs. How many chats Recent holds (1–100, 20 by default) is typed on Me and
  kept in the browser.
  **+ New**, under the agents, makes an agent or an agent template (see [New agents](#new-agents-and-templates-and-editing-them)). A
  row's ⋮ edits an agent or (on Tools) agent template, and deletes a chat, agent or template.
- **Schedules**: pause, run now, and edit the prompt and the timing. The cron expression is said in plain words, also
  while you type it ("Weekdays, every 15 minutes from 09:00 to 17:45", "Quarterly on the 1st at 09:00"). Where no short
  words say exactly when it runs, the expression itself is shown: `*/7 * * * *` starts over each hour, and
  `0 9 1 * 1` runs on the 1st and on every Monday.
- **Tools**: RemoteMCPServers, and binding them to agents and agent templates.
- **Egress**: EgressPolicies. A rule's credential is a Secret, an Actor JWT, an external
  [credential provider](#credential-providers), or a value typed straight into the form (see below).
- **Me**: who you are, and the theme (System, Light or Dark, saved per device).
- **The kagent tape** (top left) opens an About card: the version, who is signed in, and for an OAuth sign-in how
  old it and its access token are and when the token is next refreshed.

Chats are titled for you after each turn (see [Chat titles](#chat-titles)); tap a chat's title to rename it.

Everything happens in one namespace, `kagent` by default (`namespace` in the config).

One Go binary serves the UI at `/ui/` and brokers the controller's gRPC-Web API under `/api`. There is no nginx and
no sidecar.

```
phone ──HTTPS──▶ kagent-pwa ─────────────────────────────▶ kagent-controller :8083
                  /ui/              the embedded React app
                  /api/v1/…         info, login, whoami, agents, egress-secrets, … (its own)
                  /api/<svc>/<rpc>  gRPC-Web: allowlisted RPCs; the browser's
                                    token is swapped for an asserted identity
                  /authorize, /token, /callback …   OAuth (generic-go-mcp)
                  :9090/metrics
                       └──────────────────────────────────▶ Kubernetes API (only the
                                                            Secrets of typed-in credentials)
```

## Identity

Users sign in with GitHub, a generic OIDC provider, or an optional local username and password. Every user
becomes one internal record. It is built so it can become a Kubernetes RBAC subject later, though nothing is
authorized with it yet: anyone who can sign in can use the cluster.

```yaml
apiGroup: auth.kagent.dev
kind: User
name: github:12345          # <provider>:<stable id>; never system:*
groups: [auth.kagent.dev:authenticated, github:my-org, github:my-org/platform]
```

The proxy never forwards the browser's credentials. For each call it removes every identity header the browser
sent and asserts the user to the controller itself, the same way the controller's own UI does (through
oauth2-proxy):

| Controller `server.auth.mode` | What kagent-pwa sends |
|---|---|
| `trusted-proxy` | `Authorization: Bearer <JWT>` with `iss` = the IdP's issuer, `sub` = the IdP's subject, plus `email` (verified only), `preferred_username`, `name`, `groups` and `kagent.dev/user` |
| `insecure` | `X-User-Id: <user id>` |

**Set `controller.identity.userIdClaim` to the controller's `server.auth.userIdClaim`.** When both use the same
IdP, a user's sessions and schedules then match the ones they own in kagent's own UI. Local users get
`iss: kagent-pwa` (`controller.identity.localIssuer`) and `sub: <username>`.

**A kagent UI that sends no user id** (insecure mode with no `X-User-Id`, as on linode) files everything under
the controller's fallback user, `admin@kagent.dev`. kagent lists chats and schedules per user, so kagent-pwa would
see none of them. Translate users with `controller.identity.userIdMap`. Each key is a kagent-pwa user name
(`github:<login>`, `<oidc provider>:<sub>`, `local:<username>`) and its value the `X-User-Id` sent for them, e.g.
`github:spirilis: admin@kagent.dev`. Users not listed keep their own id. This works in insecure mode only, and the
Me page says when a user is translated.

The JWT is HMAC-signed with a random per-process key. The controller does not verify it in trusted-proxy mode,
because it trusts the network path. So the controller must be reachable only from trusted proxies; enforce that
with a NetworkPolicy. For the same reason, an MCP server that verifies passed-through tokens against the IdP will
reject this one (see Limitations).

**Future RBAC.** A RoleBinding subject `kind: User` must use `apiGroup: rbac.authorization.k8s.io`. So
`auth.kagent.dev/User` is this app's own type, and its `name` and `groups` are what would go to the API server.
That would happen either through a SubjectAccessReview (`user=name`, `groups=groups`) or through impersonation.
The proxy already passes each RPC through an `Authorizer` hook (`internal/grpcproxy`). The allowlist gives every
RPC a verb and a resource (`internal/grpcproxy/methods.go`), so plugging in a SubjectAccessReview is a single
change. Of the session lifecycle RPCs it lets through `UpgradeSession` (update, sessions: Update chat) and
not `RevertSession`, which the app does not offer.

## New agents and templates, and editing them

An agent uses an agent template, or is set up with the same fields of its own: description, system prompt, model,
MCP servers, skills and plugins. Skills and plugins come from Git, an OCI image or S3, pinned to one version (a full
commit ID, a digest, an object version), as kagent requires. The harness can't be changed after an agent is made.

An agent can get a new egress policy along with it. The browser sends both to `POST /api/v1/agents`, and the server
makes the policy, the Secret for any [typed-in credentials](#typed-in-egress-credentials), then the agent; if the
agent is refused, it deletes the policy again. A policy left without a name gets the agent's, or `<agent>-1`,
`<agent>-2`… when that is taken: the server tries each name by creating it, so two requests never get the same one.

| Answer | When |
|---|---|
| 201 `{namespace, name, egressPolicy?, mcpServers?}` | created |
| 400 `invalid` | kagent (or this server) refuses it, with the reason |
| 403 `forbidden` | kagent says you may not |
| 409 `agent_exists`, `policy_exists` | the agent's name, or the policy name you typed, is taken |
| 413 `too_large` | the request is over 2 MiB |
| 501 `not_configured` | the server cannot call the controller (its URL is not plain `http://`), or has no Kubernetes API for typed-in credentials |
| 502, 503, 504 | the controller failed, could not be reached, or took too long |

Deleting an agent leaves its chats and egress policies. Deleting a template leaves its agents running as they are.

**Editing** (⋮ → Edit, the pencil on an agent's card, or "edit" on a template's Tools page) opens the same form,
filled in. The name can't be changed, nor the harness (kagent's CRD makes it immutable). An agent can move to another
template, or to fields of its own: those start as a copy of the template it used, which is left alone. A new egress
policy can only be made with a new agent.

kagent's Update replaces the whole spec, so a save fetches the object again and lays the form's fields over it:
what the form doesn't show (output schema, prompt template, workspace, unknown fields, a model's namespace) is kept,
and so is anything left as it was loaded, byte for byte. A prompt kept in a ConfigMap is shown as such, with "Write it
here instead". kagent doesn't check versions on Update, so the browser does: if the object's `generation` changed
since the form opened (kubectl, another tab, a tool change on the Tools page), the save is refused and the form keeps
what was typed. `npx tsx e2e/roundtrip-live.check.ts <(kubectl get agents.api.kagent.dev,agenttemplates.api.kagent.dev -A -o json)`
(from `web/`) checks, read-only, that a cluster's objects load and save back unchanged.

## Typed-in egress credentials

An EgressPolicy rule can inject a header from a Secret. Besides picking an existing Secret ("Existing Secret"),
the rule editor offers **Enter value**. You paste the credential and kagent-pwa writes it to a Secret for you,
then fills in the rule's Secret name and key:

| | |
|---|---|
| Secret | `<policy>-userui-manual`, in the app's namespace, labelled `app.kubernetes.io/managed-by: kagent-pwa` |
| Key | one per rule: `<host>.<header>`, for example `api.github.com.authorization` and `api.github.com.x-api-key` |
| Owner | the EgressPolicy, so the Secret is deleted with it |

A destination can have several rules (one per header), and a policy several destinations, so each typed-in
rule has its own key in that one Secret. A port or plain `http` is part of the key (`h_8443.authorization`,
`http_h.authorization`), because destinations are told apart by their whole origin. A rule keeps the key its
value is stored under until you type a new value, even if you edit its origin or header. One policy holds at
most 64 typed-in values.

A policy's name may contain dots, as kagent allows (`api.github`); with typed-in values it can be 239
characters at most, so the Secret's name still fits in 253. A typed-in value cannot contain a control
character (a line break, a tab): the egress gateway refuses to send such a credential and fails the agent's
request instead, so the form and the server refuse it when it is typed. A rule's **Prefix** is joined to the
value exactly as typed: `Bearer ` needs its space, and the form says so until the prefix ends in one.

The value is write-only. The API returns only the names of the keys that hold a value (the form shows "Value ·
stored"), and nothing logs it. Typing a new value replaces it, and keys that no rule uses any more are removed
when the policy is saved: after the policy itself, so a save that fails leaves the Secret every key the policy
in the cluster still points at. kagent-pwa refuses to touch a Secret of that name that it did not create.

The controller's EgressPolicy RPCs carry no secret material, so kagent-pwa writes the Secret itself, through
the Kubernetes API with its own ServiceAccount. It needs this Role in the namespace:

```yaml
rules:
  - apiGroups: [""]
    resources: [secrets]
    verbs: [get, create, update]
  - apiGroups: [api.kagent.dev]
    resources: [egresspolicies]
    verbs: [get]
```

Outside a cluster, or without that access, the "Enter value" choice is hidden and the rest of the app works as
before.

**Future RBAC.** Today any signed-in user can write these Secrets through the server's ServiceAccount. This is
the first action that should need the user's own RoleBinding: a SubjectAccessReview (`create`/`update` on
`secrets` in the namespace, as the user) before the write. The endpoint already goes through the same
`Authorizer` hook as the RPCs.

## Credential providers

A rule can take its credential from a provider outside Kubernetes (kagent's `credentialProvider`): choose
**Credential provider** and enter its name and a path. The gateway asks that provider for
`<policy namespace>/<path>`. An administrator registers providers with the Substrate egress gateway; neither
kagent nor kagent-pwa checks that one exists, so a wrong name shows up as failed requests. It needs a kagent
whose EgressPolicy CRD has the field (upstream #3967); an older one refuses the save.

The name is typed, unless `credentialProviders` (the chart's value of that name) lists the names to choose from;
then it is a dropdown. A rule that already names another provider keeps it, marked "(not listed)". The list is a
convenience, not a security control: a request naming another provider is not refused, so the providers themselves
must authorize. Only signed-in users can read it.

## TLS passthrough

A policy can also list hosts whose TLS the egress gateway forwards without decrypting (kagent's `tlsPassthrough`,
upstream #4076, after 1.1.0). A policy's page shows them read-only, and a save keeps them; change them with kubectl.
Each hostname on each port counts toward the 64 destinations a policy may grant, and a policy with passthrough needs
no destination.

## Chat titles

kagent stores one display name per chat (`Session.name`, in its database) and never fills it in, so every chat
would say "Untitled chat". kagent-pwa names them with a **titler agent**: an ordinary kagent Agent with no tools,
so its model, credentials and egress are kagent's own.

- The **server** does the titling; the browser only asks. When a turn finishes, and for chats with no name
  (older ones, scheduled runs) a list shows (three per list view), the browser calls
  `POST /api/v1/chats/{id}/title` and carries on: nothing waits on it.
- The server reads the chat's last 3 exchanges back from kagent (text only, about 4 KB at most; reading a chat
  never wakes its runtime) and sends them to the titler, which titles the chat from that text alone (it is never
  shown the current title, and is told to ignore its own earlier turns). It saves the reply,
  cleaned to one line of at most 10 words, with `UpdateSessionName`. Every call is made **as the chat's owner**:
  a chat that isn't yours answers 404, exactly like a missing one.
- Every call to an agent is a turn in some chat, and a new chat starts a runtime. So the server keeps one titler
  chat ("Chat titles") per user, owned by that user, with a turn per title. After `titler.rotateAfter` (10)
  turns it starts a new one, so the titler's history (and token use) stays short. It keeps
  `titler.keepRetired` (1; 0 keeps none) full ones and deletes older and failed ones, after each rotation and
  every `titler.gcInterval` (10m).
- Requests queue in memory, one queue per user (a titler chat takes one turn at a time). A user may have
  `titler.maxQueuedPerUser` (5) queued or running; `titler.maxConcurrent` (10) turns run at once across all users.
  A restart drops the queues; the browser asks again on a later view.
- One replica does all the titling, elected with a Lease (`<release>-titler`); the others pass title requests
  to it, with the caller's own sign-in. The Lease needs the Kubernetes API (`rbac.create`): the chart refuses
  the titler with several replicas and `rbac.create: false`, where every replica would title on its own.
- The titler agent and its chats are hidden from the app's lists. **Show the titler agent** on Me (per device)
  lists them. kagent's own UI shows them as usual.

| Route (signed in) | Answers |
|---|---|
| `POST /api/v1/chats/{id}/title` | 202 queued (with `Location`), 409 already underway, 200 `{state:"current", name}` already titled for its latest turn, 404 not your chat, 422 the titler's own chat, 429 your queue is full, 503 no leader (with `Retry-After`) or titling off (without: it is a setting, not a wait) |
| `GET /api/v1/titles?chat=…` (≤ 20) | `{"<id>": {state: queued\|running\|done\|failed\|none, name?, error?}}`, only your own requests |
| `GET /api/v1/titler/stats` | counts only: queued, running, users, totals, titler chats rotated/deleted, last cleanup |

The browser polls `/api/v1/titles` in the background every `titler.pollIntervalMs` (2000) while it has requests
outstanding, pauses while the tab is hidden, and swaps the title in place when it lands.

- The **titler agent** also powers the **AI agent generator** (**+ New → Generate with AI**). From a plain-English
  description it drafts an individual Agent CRD (`spec.template.inline`), connects existing RemoteMCPServers (and
  proposes new ones when the prompt includes an MCP URL), and builds an EgressPolicy. A dedicated review/refine
  screen lets you tweak every field, enter any credentials (never sent back to the LLM on refinement), run follow-up
  refinements, and create all resources in one click (`POST /api/v1/agents/generate` drafts/refines, streaming live
  chat progress — prompt, status phases, expandable tool calls like `WebSearch`, and output text — over SSE when
  `Accept: text/event-stream` is sent into a 90% overlay dialog instead of the slow-server banner;
  `POST /api/v1/agents` accepts optional `mcpServers` and rolls back created MCP servers and the egress policy if a
  later step fails). Generator turns run in a separate `"Agent generator"` chat per user on the titler agent so they
  run concurrently with `"Chat titles"`, while sharing `titler.maxConcurrent`, rotation (by `titler.rotateAfter` turns
  or ~24 KB of prompt+reply text), `titler.keepRetired`, `titler.gcInterval`, and leader election. When using
  `titler.create: false`, update your titler agent's system prompt to handle both `<chat>…</chat>` and
  `<agent-gen>…</agent-gen>` tags (see `charts/kagent-pwa/templates/titler.yaml`). In `<agent-gen>` mode the helper
  agent may use its harness's built-in `WebSearch` (when running on `claude`) to verify official domains, `www.`
  redirects, and API hosts, while `<chat>` titling forbids tool calls.

Metrics (`:9090/metrics`): `kagent_pwa_titler_requests_total{result}`, `_jobs_total{outcome}`,
`_job_duration_seconds`, `_running` (turns running now), `_queue_depth{user}` (each user's queue, labelled with
their kagent user id; a series goes away when its queue empties), `_queued`, `_chats_rotated_total`,
`_chats_deleted_total`, `_gc_runs_total{result}`, `kagent_pwa_leader`, plus for the AI agent generator:
`kagent_pwa_agent_gen_requests_total{result}`, `_duration_seconds`, `_running`, `_chats_rotated_total`, and
`_chats_deleted_total`. `requests_total` counts title
requests (the POST), on the replica that took them: a follower counts `forwarded`, the leader the outcome. The
chart can make a PodMonitor (`metrics.podMonitor.enabled`, off by default: it needs the Prometheus Operator
CRDs). `/metrics` needs no sign-in, so the chart's Service carries the port only as a ClusterIP; with
`service.type` NodePort or LoadBalancer, scrape the pods.

Turn it on in the chart (`titler.enabled`, `titler.harness`, and a ModelConfig: `titler.modelConfig`, or
`titler.model.create` to make a cheaper one just for titles). Without the chart, name an existing Agent in the
app's namespace with `titler.agent` (or `KAGENT_PWA_TITLER_AGENT`); empty turns titling off.

## Configuration

`kagent-pwa --config /etc/kagent-pwa/config.yaml` (or `KAGENT_PWA_CONFIG`; there is no `serve` word, and
a stray argument is refused rather than starting without the config):

```yaml
listen: ":8080"
metricsListen: ":9090"
namespace: kagent                # the one namespace the app works in
credentialProviders: []          # optional: provider names the egress form offers (see Credential providers)
titler:
  agent: kagent-pwa-titler       # optional: the agent that titles chats (see Chat titles)
  maxConcurrent: 10              # titler turns at once, all users
  maxQueuedPerUser: 5            # a user's queued or running title requests
  pollIntervalMs: 2000           # the browser's background status poll
  rotateAfter: 10                # turns per titler chat
  keepRetired: 1                 # full titler chats kept per user (0: none)
  gcInterval: 10m
  leaseName: kagent-pwa-titler   # the Lease electing the titling replica
controller:
  url: http://kagent-controller.kagent:8083
  identity:
    mode: trusted-proxy          # the controller's server.auth.mode
    userIdClaim: email           # the controller's server.auth.userIdClaim
auth:
  local:                         # optional
    usersFile: /etc/kagent-pwa/users          # name:<bcrypt> lines, from `kagent-pwa hash-password`
    sessionKeyFile: /etc/kagent-pwa/session-key  # 32+ random bytes; share it across replicas
    sessionTTL: 168h
  oauth:                         # optional; generic-go-mcp's AuthConfig
    enabled: true
    issuer: https://kagent.example.com
    storage: { dbPath: /var/lib/kagent-pwa/oauth.db }  # or { type: file, dir: /var/lib/kagent-pwa/oauth }
    providers:
      - name: github
        type: github
        clientIdFile: /etc/kagent-pwa/github/client-id
        clientSecretFile: /etc/kagent-pwa/github/client-secret
      - name: corp
        type: oidc
        displayName: Corp SSO
        issuerURL: https://sso.example.com/realms/corp
        clientIdFile: /etc/kagent-pwa/oidc/client-id
        clientSecretFile: /etc/kagent-pwa/oidc/client-secret
    access:
      rules:
        - { provider: github, orgs: [my-org] }        # GitHub needs a real allowlist; `anyone` is refused
        - { provider: corp, emailDomains: [example.com] }
```

In a pod, the Kubernetes API is found from the ServiceAccount. Elsewhere, set `kube.url` (with optional
`kube.tokenFile` and `kube.caFile`); `kube.disabled: true` turns typed-in credentials off.

The OAuth apps' callback is `<issuer>/callback`. The UI registers itself as the public PKCE client
`kagent-pwa-ui` with redirect `<issuer>/ui/callback`.

Environment overrides: `KAGENT_PWA_LISTEN`, `_METRICS_LISTEN`, `_CONTROLLER_URL`, `_IDENTITY_MODE`,
`_USER_ID_CLAIM`, `_LOCAL_USERS_FILE`, `_SESSION_KEY_FILE`, `_NAMESPACE`, `_KUBE_URL`, `_TITLER_AGENT`, `_TITLER_MAX_CONCURRENT`, `_TITLER_MAX_QUEUED_PER_USER`,
`_TITLER_POLL_INTERVAL_MS`, `_TITLER_ROTATE_AFTER`, `_TITLER_KEEP_RETIRED`, `_TITLER_GC_INTERVAL`, `_TITLER_LEASE_NAME`,
and `_POD_NAME`/`_POD_IP` (set by the chart from the downward API). `KAGENT_PWA_DEV_NO_AUTH=true` is for local
development only.

To add a local user (the password needs at least 12 characters):

```sh
printf '%s\n' 'a long password' | kagent-pwa hash-password | sed 's/^/alice:/' >> users
```

## Deployment

**Image.** The Dockerfile builds linux/amd64 and linux/arm64 without QEMU: the UI is built once and Go
cross-compiles on the build platform onto distroless `nonroot` (uid 65532). `REGISTRY=<registry>
./deploy-assets-oci.sh` builds and pushes `<registry>/library/kagent-pwa:<appVersion>` (and `:latest`) and the chart
to `oci://<registry>/helm`. `REGISTRY` defaults to `myoci.example.com`; `REPOSITORY`, `HELM_REPOSITORY`, `PLATFORMS`
and `BUILDER` override the rest, and `PUSH=0` builds and packages without pushing. Install with
`--set image.repository=<registry>/library/kagent-pwa`.

```sh
docker build --platform linux/amd64,linux/arm64 --build-arg VERSION=0.1.0 -t myoci.example.com/library/kagent-pwa:0.1.0 .
# Run it like a pod: read-only root, no capabilities; config.yaml and its secret files mounted
docker run --rm -p 8080:8080 --read-only --cap-drop ALL --tmpfs /tmp:mode=1777 --tmpfs /var/lib/kagent-pwa:mode=1777 \
  -v "$PWD/config:/etc/kagent-pwa/config:ro" -v "$PWD/secret:/etc/kagent-pwa/secret:ro" \
  -e KAGENT_PWA_CONFIG=/etc/kagent-pwa/config/config.yaml myoci.example.com/library/kagent-pwa:0.1.0
```

**Chart** (`charts/kagent-pwa`). It renders `config.yaml` into a ConfigMap and the credentials into a Secret
mounted as files at `/etc/kagent-pwa/secret/`, with a ServiceAccount and a Role for typed-in egress credentials
(`rbac.create`, on by default; off sets `kube.disabled`). Exposure is Service-only by default, or an Ingress, or
a Gateway API HTTPRoute with an HTTP→HTTPS redirect route and a ReferenceGrant, plus one cert-manager Certificate
and an optional ExternalDNS DNSEndpoint. A sign-in method is required: `local.enabled` (with `local.users` and
`local.sessionKey`) and/or `oauth.enabled` (with `oauth.providers`), or the render fails.

The OAuth store (`oauth.store`) decides how far it scales:

| `oauth.store` | Replicas | Notes |
|---|---|---|
| `bolt` (default) | 1 | A BoltDB file on an emptyDir (everyone signs in again after a restart), or on a PVC with `persistence.enabled` (Recreate) |
| `file` | 1 or more | generic-go-mcp's file store at `oauth.file.dir`: one small JSON file per record, written to a temporary file and renamed into place, so every replica can open the directory at once with no locks and no database. More than one replica needs `persistence.enabled`, so that they all mount one volume. A PodDisruptionBudget (`minAvailable: 1`) renders when more than one replica runs |

The volume for `file` with several replicas:

- `ReadWriteMany` (NFS, CephFS, EFS) works across nodes. On NFS, mount with `lookupcache=positive` (the
  StorageClass's `mountOptions`). The default also caches "no such file", so one replica can miss a record that
  another just wrote for up to a minute; in practice that means a consent screen shown a second time.
- `ReadWriteOnce` works only while every pod runs on the volume's node. That holds on a single-node cluster, and
  with `local-path`, whose volumes pin pods to their node.
- Every replica must run as the same UID (the chart pins 65532): the files are `0600` in `0700` directories.
- With any access mode but `ReadWriteMany` the Deployment uses Recreate, so a rollout never waits for a volume
  that won't attach to a second node.

Switching stores starts empty: there is no migration, so OAuth clients register again and users sign in once
more.

Moving an existing release from RollingUpdate to Recreate (for example by turning on `persistence`) fails
with `spec.strategy.rollingUpdate: Forbidden`. Helm applies server-side, and the API server's defaulted
`rollingUpdate` belongs to no field manager, so the apply never removes it. Clear it once, then upgrade:

```sh
kubectl -n kagent patch deployment kagent-pwa --type=json \
  -p '[{"op":"replace","path":"/spec/strategy","value":{"type":"Recreate"}}]'
```

**linode** (Gateway `spirilis/nginx`, the file store on a `local-path` PVC, one replica):

1. Create a GitHub OAuth app with callback e.g. `https://kagent-pwa.example.com/callback` (in general
   `https://<host>/callback`).
2. Create the Secret the values file names (`existingSecret: kagent-pwa-credentials`). Its keys are
   `github-client-id` and `github-client-secret` (plus `session-key` and `users` if you turn on local sign-in):

   ```sh
   kubectl -n kagent create secret generic kagent-pwa-credentials \
     --from-literal=github-client-id='Ov23li...' --from-literal=github-client-secret='...'
   ```

   After changing this Secret, `kubectl -n kagent rollout restart deployment/kagent-pwa`: the chart can't
   checksum a Secret it doesn't own.
3. Set the admitted GitHub users (`oauth.access.rules`) in `deploy/values-linode.yaml`, then install:

   ```sh
   helm install kagent-pwa ./charts/kagent-pwa -n kagent -f deploy/values-linode.yaml
   ```

4. Once the Certificate is Ready, append `kagent-pwa-tls` (namespace `kagent`) to the Gateway's `https`
   listener. NOTES prints the JSON patch (the same one as `~/k8s/kagent-linode/expose-gateway.sh`, plus the
   Secret's namespace, which the ReferenceGrant allows).

**apollo** (nginx Ingress, local sign-in on a single replica):

```sh
helm install kagent-pwa ./charts/kagent-pwa -n kagent --set host=HOST \
  --set ingress.enabled=true --set certManager.enabled=true --set dnsEndpoint.enabled=true \
  --set local.enabled=true --set-string local.sessionKey="$(openssl rand -base64 48)" \
  --set-file local.users=./users
```

Keep the session key: a new one signs everyone out. The Ingress keeps streamed chats open for 30 minutes
(`ingress.annotations`); the HTTPRoute does the same with `gateway.timeouts.request: 1800s`.

**Known limits with several replicas.**
- Failed-login throttling is per replica, so an attacker spread across N replicas gets N times the attempts.
- The cap on dynamically registered OAuth clients is soft across replicas: they can overshoot it slightly.

## Development

| Command | What it does |
|---|---|
| `make dev` | Runs the fake controller plus the server at http://127.0.0.1:18080/ui/; sign in as `smoke` / `smoke-test-password-0123` |
| `make phone` | `make dev`, published on your LAN for a real phone (below) |
| `make ui-test` | The browser smoke test: Galaxy S26 Ultra, 1440 px and 2560 px, run against the real server and the fake controller in the Playwright image, on their own ports (28080/28083), so it works while `make dev` is up. Screenshots, light and dark, land in `web/e2e-shots/` |
| `make test vet` | Go tests, the egress rule check (`npm run egress:check`), the edit-form check (`npm run agents:check`), the sign-in check (`npm run auth:check`: what a 401 does to an OAuth or local session, with `fetch` stood in for; the only test of the OAuth refresh paths in the browser), the cron wording check (`npm run cron:check`), the transcript layout check (`npm run transcript:check`: tool runs, and Gemini's thought signature left out), and vet. The Go tests include two replicas on one file-store directory: a sign-in that crosses replicas at every hop, a store outage, and a BoltDB control that must fail |
| `npm --prefix web run fake:selftest` | Checks the fake controller against a running instance |
| `make sync` | Re-vendors kagent's generated clients and its conversation layer from `../kagent/kagent` (`KAGENT_SRC=…`) |

The fake controller (`web/e2e/fake-controller`) implements the controller's gRPC-Web services with demo data,
plus the few Kubernetes API calls behind typed-in credentials (`GET /fake/secrets` shows what was written).
Whenever it is in use, the UI shows "Demo data — not a real cluster".

**On a real phone.** `make phone` runs `make dev` and opens `ssh -R` to `spirilis@apollo.lan`, where `socat`
publishes it on http://192.168.1.116:18080/ui/ for as long as the tunnel lasts (apollo's sshd has
`GatewayPorts no`, so nothing there changes). Override `PHONE_SSH`, `PHONE_ADDR`, `PHONE_PORT` or `TUNNEL_PORT`
as needed. Plain HTTP on a LAN address is not a secure context, so Chrome hides Install and blocks dictation.
To test those, add the URL under `chrome://flags/#unsafely-treat-insecure-origin-as-secure` on the phone.

The A2A conversation code (`web/src/kagent/conversation`, `hooks/useConversation.ts`) and the generated
clients (`web/src/gen`) are vendored from kagent by `scripts/sync-kagent.py` (`make sync`), which also records the
upstream commit; don't edit them here. The script re-applies two local edits, each by exact replacement with a
count check: `refreshTranscript` also follows a running turn (a woken phone, another tab's turn), and an artifact
read from history takes its time from its timeline position (a running tool call's timer after a reload). If
upstream moves either anchor, the script stops before writing anything and says to update it. It refuses a kagent
tree with changes under `ui/src` or `go/api/gen`, and warns when its HEAD is on no remote branch. The small
hand-written shims next to them (`transport.ts`, `shareToken.ts`,
`runtimeConfig.ts`, `conversation/index.ts`) adapt that code to this app.

## Limitations

- Local sessions don't refresh: they last `sessionTTL`, and a password change ends them.
- The controller has no update RPC for MCP servers, so editing one deletes and recreates it.
- The asserted JWT can't be verified downstream, so MCP servers that use `tokenPassthrough` to verify the
  user's token against the IdP will reject it.
- Failed-login throttling is per username and per replica: 10 wrong passwords for a name within 15 minutes lock
  that name for the rest of the window. A replica remembers at most 10,000 names. While that many are inside
  the window (someone is spraying made-up names), it refuses every local sign-in with 429, real users with the
  right password included, until the oldest names age out; it neither empties the table nor treats known
  names differently, since either would help the attacker. People already signed in, and OAuth sign-in, are
  not affected.
- Typed-in credentials are written with the server's ServiceAccount, not as the user (see Future RBAC).
- The namespace focus filters what the screens list; it is not isolation. A link to another namespace's
  agent, chat or egress policy still opens, as far as the controller allows.
- Typed-in credentials exist only for policies in the app's namespace. Another namespace's policy opens and
  saves, but offers no **Enter value**, and a rule of its own that points at `<policy>-userui-manual` cannot be
  given a value here. The page sends the policy's namespace with `/api/v1/egress-secrets/<policy>` and the
  server answers 400 for any but its own, so a policy elsewhere never reads or replaces the Secret of the
  same-named policy here.
- After a rollback to 0.1.27 or earlier, reload the app before saving typed-in values: a page from 0.1.28 sends
  that namespace, which an older server refuses as an unknown field.
- Titles follow each chat's latest turn, so a name typed by hand (here or in kagent's UI) is replaced after the
  next finished turn. kagent has nowhere to record that a name was chosen by hand.
- A chat that was streaming while the phone slept reloads its transcript when the app is visible again. It
  does not re-attach to the live stream.
