# kagent-pwa

A phone-first web app for [kagent](https://kagent.dev), installable from Chrome on Android. The bottom bar holds
**Chats** and **Schedules**; the ☰ menu holds the rest:

- **Chats**: chat with your agents, with streamed answers, tool calls, tool approvals and questions from the agent.
  Swipe left or right to step through an agent's chats, or through a schedule's runs.
- **Schedules**: pause, run now, and edit the prompt and the timing.
- **Tools**: RemoteMCPServers, and binding them to agents and agent templates.
- **Egress**: EgressPolicies, including credentials typed straight into the form (see below).
- **Me**: who you are, and the theme (System, Light or Dark, saved per device).

Everything happens in one namespace, `kagent` by default (`namespace` in the config).

One Go binary serves the UI at `/ui/` and brokers the controller's gRPC-Web API under `/api`. There is no nginx and
no sidecar.

```
phone ──HTTPS──▶ kagent-pwa ─────────────────────────────▶ kagent-controller :8083
                  /ui/              the embedded React app
                  /api/v1/…         info, login, whoami, egress-secrets (its own)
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

The JWT is HMAC-signed with a random per-process key. The controller does not verify it in trusted-proxy mode,
because it trusts the network path. So the controller must be reachable only from trusted proxies; enforce that
with a NetworkPolicy. For the same reason, an MCP server that verifies passed-through tokens against the IdP will
reject this one (see Limitations).

**Future RBAC.** A RoleBinding subject `kind: User` must use `apiGroup: rbac.authorization.k8s.io`. So
`auth.kagent.dev/User` is this app's own type, and its `name` and `groups` are what would go to the API server.
That would happen either through a SubjectAccessReview (`user=name`, `groups=groups`) or through impersonation.
The proxy already passes each RPC through an `Authorizer` hook (`internal/grpcproxy`). The allowlist gives every
RPC a verb and a resource (`internal/grpcproxy/methods.go`), so plugging in a SubjectAccessReview is a single
change.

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

The value is write-only. The API returns only the names of the keys that hold a value (the form shows "Value ·
stored"), and nothing logs it. Typing a new value replaces it, and keys that no rule uses any more are removed
when the policy is saved. kagent-pwa refuses to touch a Secret of that name that it did not create.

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

## Configuration

`kagent-pwa serve --config /etc/kagent-pwa/config.yaml` (or `KAGENT_PWA_CONFIG`):

```yaml
listen: ":8080"
metricsListen: ":9090"
namespace: kagent                # the one namespace the app works in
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
    storage: { dbPath: /var/lib/kagent-pwa/oauth.db }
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
`_USER_ID_CLAIM`, `_LOCAL_USERS_FILE`, `_SESSION_KEY_FILE`, `_NAMESPACE` and `_KUBE_URL`. `KAGENT_PWA_DEV_NO_AUTH=true` is for local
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
| `postgres` | 1 or more | Shared by every replica. A PodDisruptionBudget (`minAvailable: 1`) renders when more than one replica runs |

**linode** (Gateway `spirilis/nginx`, PostgreSQL on the kagent CNPG cluster `db`, two replicas):

1. Run `deploy/postgres/setup.sql` once on the CNPG cluster `db` (database `kagent`), as the superuser. It makes
   the `kagent_pwa` schema, the NOLOGIN roles `kagent_pwa_owner` and `kagent_pwa_readwrite`, and their login
   users; the usage line is at the top of the file.
2. Create a GitHub OAuth app with callback e.g. `https://kagent-pwa.example.com/callback` (in general
   `https://<host>/callback`).
3. Create the Secret the values file names (`existingSecret: kagent-pwa-credentials`). Its keys are
   `github-client-id`, `github-client-secret`, `postgres-dsn` and `postgres-owner-dsn` (plus `session-key` and
   `users` if you turn on local sign-in):

   ```sh
   kubectl -n kagent create secret generic kagent-pwa-credentials \
     --from-literal=github-client-id='Ov23li...' --from-literal=github-client-secret='...' \
     --from-literal=postgres-dsn='postgresql://kagent_pwa_readwrite_user:PW@db-rw.kagent:5432/kagent?sslmode=verify-full&sslrootcert=/run/postgres-ca/ca.crt' \
     --from-literal=postgres-owner-dsn='postgresql://kagent_pwa_owner_user:PW@db-rw.kagent:5432/kagent?sslmode=verify-full&sslrootcert=/run/postgres-ca/ca.crt'
   ```

   The chart mounts only `ca.crt` of CNPG's `db-server-tls` at `/run/postgres-ca`. After changing this Secret,
   `kubectl -n kagent rollout restart deployment/kagent-pwa`: the chart can't checksum a Secret it doesn't own.
4. Set the admitted GitHub users (`oauth.access.rules`) in `deploy/values-linode.yaml`, then install:

   ```sh
   helm install kagent-pwa ./charts/kagent-pwa -n kagent -f deploy/values-linode.yaml
   ```

5. Once the Certificate is Ready, append `kagent-pwa-tls` (namespace `kagent`) to the Gateway's `https`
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
| `make test vet` | Go tests, the typed-in key check (`npm run egress:check`), and vet |
| `make test-postgres` | The PostgreSQL OAuth store in a throwaway `postgres:17-alpine` on :25432. `deploy/postgres/setup.sql` makes the roles. It runs generic-go-mcp's storage conformance suite, then a two-replica sign-in that crosses replicas at every hop, a store outage, and a BoltDB control that must fail. `TEST_FLAGS=-race` passes flags through |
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
clients (`web/src/gen`) are vendored from kagent by `scripts/sync-kagent.py`, which also records the upstream
commit; don't edit them here. The small hand-written shims next to them (`transport.ts`, `shareToken.ts`,
`runtimeConfig.ts`, `conversation/index.ts`) adapt that code to this app.

## Limitations

- Local sessions don't refresh: they last `sessionTTL`, and a password change ends them.
- The controller has no update RPC for MCP servers, so editing one deletes and recreates it.
- The asserted JWT can't be verified downstream, so MCP servers that use `tokenPassthrough` to verify the
  user's token against the IdP will reject it.
- Failed-login throttling is per username and per replica.
- Typed-in credentials are written with the server's ServiceAccount, not as the user (see Future RBAC).
- The namespace focus filters what the screens list; it is not isolation. A link to another namespace's
  agent or chat still opens, as far as the controller allows.
- A chat that was streaming while the phone slept reloads its transcript when the app is visible again. It
  does not re-attach to the live stream.
