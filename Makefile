# The UI must be built before `go build` (go:embed picks up web/dist/app; without it /ui/ answers 503).
VERSION ?= dev
PLAYWRIGHT_IMAGE := mcr.microsoft.com/playwright:v1.58.2-noble
TMP := .tmp
SMOKE_USER := smoke
SMOKE_PASS := smoke-test-password-0123

.PHONY: ui build test vet sync fake dev phone ui-test test-postgres

ui:
	npm --prefix web ci && npm --prefix web run build

build: ui
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o kagent-pwa ./cmd/kagent-pwa

test:
	go test ./...
	npm --prefix web run -s egress:check

vet:
	go vet ./...

# The PostgreSQL OAuth store's tests against a throwaway postgres:17 on :$(PG_PORT). deploy/postgres/setup.sql makes
# the roles and the schema, as on a real cluster, and the tests connect as its unprivileged logins: the owner
# migrates, the read/write login does the rest. -p 1: the packages share the one schema.
PG_IMAGE := postgres:17-alpine
PG_PORT = 25432
PG_URL = postgres://$(1):$(2)@127.0.0.1:$(PG_PORT)/postgres?sslmode=disable
test-postgres:
	cid=$$(docker run -d --rm -e POSTGRES_PASSWORD=admin-test -p 127.0.0.1:$(PG_PORT):5432 $(PG_IMAGE)) || exit 1; \
	  trap 'docker stop $$cid >/dev/null' EXIT INT TERM; \
	  for i in $$(seq 60); do docker exec $$cid pg_isready -q -h 127.0.0.1 -U postgres && break; \
	    [ $$i = 60 ] && { echo "postgres did not start"; exit 1; }; sleep 0.5; done; \
	  docker exec -i $$cid psql -q -U postgres --no-psqlrc --set=ON_ERROR_STOP=1 --single-transaction \
	    --set=kagent_pwa_schema=kagent_pwa \
	    --set=kagent_pwa_owner_role=kagent_pwa_owner --set=kagent_pwa_owner_user=kagent_pwa_owner_user \
	    --set=kagent_pwa_owner_password=owner-test \
	    --set=kagent_pwa_readwrite_role=kagent_pwa_readwrite --set=kagent_pwa_readwrite_user=kagent_pwa_readwrite_user \
	    --set=kagent_pwa_readwrite_password=readwrite-test --file=- < deploy/postgres/setup.sql || exit 1; \
	  KAGENT_PWA_TEST_POSTGRES='$(call PG_URL,kagent_pwa_readwrite_user,readwrite-test)' \
	  KAGENT_PWA_TEST_POSTGRES_OWNER='$(call PG_URL,kagent_pwa_owner_user,owner-test)' \
	    go test -count=1 -p 1 $(TEST_FLAGS) ./internal/oauthstore/... ./internal/authn/...

# Re-vendor kagent's generated clients and conversation layer (KAGENT_SRC defaults to ../kagent/kagent).
sync:
	python3 -I scripts/sync-kagent.py $(if $(KAGENT_SRC),--src $(KAGENT_SRC))

$(TMP)/users: kagent-pwa
	mkdir -p $(TMP)
	printf '%s\n' '$(SMOKE_PASS)' | ./kagent-pwa hash-password | sed 's/^/$(SMOKE_USER):/' > $@

# The fake controller (demo data, says so on screen, plus just enough of the Kubernetes API for typed-in egress
# secrets). The recipes below run it in its own process group (setsid) so the whole npx → tsx → node tree stops
# with the recipe, on exit or Ctrl-C. dev and phone use 18080/18083/19090; ui-test has its own ports, so it can
# run while `make dev` is up.
APP_PORT = 18080
FAKE_PORT = 18083
METRICS_PORT = 19090
FAKE = setsid sh -c 'cd web && FAKE_LISTEN=127.0.0.1:$(FAKE_PORT) exec npx tsx e2e/fake-controller/main.ts'
DEV_ENV = KAGENT_PWA_CONTROLLER_URL=http://127.0.0.1:$(FAKE_PORT) KAGENT_PWA_KUBE_URL=http://127.0.0.1:$(FAKE_PORT) \
  KAGENT_PWA_USER_ID_CLAIM=email KAGENT_PWA_LOCAL_USERS_FILE=$(TMP)/users \
  KAGENT_PWA_LISTEN=127.0.0.1:$(APP_PORT) KAGENT_PWA_METRICS_LISTEN=127.0.0.1:$(METRICS_PORT)
ui-test: APP_PORT = 28080
ui-test: FAKE_PORT = 28083
ui-test: METRICS_PORT = 29090
# Waits (30 s at most) until the server and the fake answer, and fails if either process this recipe started has
# exited: a taken port makes the server exit, and the smoke would otherwise test someone else's stack.
WAIT_UP = for i in $$(seq 60); do \
	    kill -0 $$pid 2>/dev/null || { echo "kagent-pwa exited (is :$(APP_PORT) taken?)"; exit 1; }; \
	    kill -0 -$$fake 2>/dev/null || { echo "the fake controller exited (is :$(FAKE_PORT) taken? see $(TMP)/fake.log)"; exit 1; }; \
	    curl -fs -m 2 -o /dev/null http://127.0.0.1:$(APP_PORT)/healthz && curl -fs -m 2 -o /dev/null http://127.0.0.1:$(FAKE_PORT)/fake/secrets && break; \
	    [ $$i = 60 ] && { echo "the stack did not come up"; exit 1; }; sleep 0.5; done; \
	  kill -0 $$pid 2>/dev/null || { echo "kagent-pwa exited (is :$(APP_PORT) taken?)"; exit 1; }

fake:
	cd web && FAKE_LISTEN=127.0.0.1:$(FAKE_PORT) npx tsx e2e/fake-controller/main.ts

# Local development against the fake controller: http://127.0.0.1:18080/ui/ as smoke / smoke-test-password-0123.
dev: build $(TMP)/users
	$(FAKE) & fake=$$!; trap 'kill -- -$$fake 2>/dev/null' EXIT INT TERM; \
	  $(DEV_ENV) ./kagent-pwa

# `make dev` on the real phone. WSL2 is NAT'd, so the phone reaches it through apollo: ssh -R puts the server on
# apollo's loopback (:$(TUNNEL_PORT)), and socat, run by the same ssh session, publishes it on $(PHONE_ADDR):$(PHONE_PORT).
# apollo keeps GatewayPorts off and nothing is installed or left running there: socat ends with the session.
# Plain http on a LAN address is not a secure context, so dictation and Install app need Chrome on the phone
# to treat it as one: chrome://flags/#unsafely-treat-insecure-origin-as-secure → http://$(PHONE_ADDR):$(PHONE_PORT)
PHONE_SSH ?= spirilis@apollo.lan
PHONE_ADDR ?= 192.168.1.116
PHONE_PORT ?= 18080
TUNNEL_PORT ?= 38080
phone: build $(TMP)/users
	$(FAKE) >$(TMP)/fake.log 2>&1 & fake=$$!; \
	  ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -tt \
	    -R 127.0.0.1:$(TUNNEL_PORT):127.0.0.1:$(APP_PORT) $(PHONE_SSH) \
	    'exec socat TCP-LISTEN:$(PHONE_PORT),bind=$(PHONE_ADDR),reuseaddr,fork TCP:127.0.0.1:$(TUNNEL_PORT)' \
	    </dev/null >$(TMP)/tunnel.log 2>&1 & tunnel=$$!; \
	  trap 'kill $$tunnel 2>/dev/null; kill -- -$$fake 2>/dev/null' EXIT INT TERM; \
	  printf '\n  On the phone: http://$(PHONE_ADDR):$(PHONE_PORT)/ui/  (sign in as $(SMOKE_USER) / $(SMOKE_PASS))\n  Tunnel log: $(TMP)/tunnel.log\n\n'; \
	  $(DEV_ENV) ./kagent-pwa

# Browser smoke test on a hermetic stack: the fake controller, the real server (local user, trusted-proxy
# identity), and Chromium from the Playwright image (matching web/'s playwright-core), so the host needs no
# browser libraries. Screenshots land in web/e2e-shots/.
ui-test: build $(TMP)/users
	mkdir -p web/e2e-shots
	$(FAKE) >$(TMP)/fake.log 2>&1 & fake=$$!; \
	  $(DEV_ENV) ./kagent-pwa & \
	  pid=$$!; trap 'kill $$pid 2>/dev/null; kill -- -$$fake 2>/dev/null' EXIT INT TERM; \
	  $(WAIT_UP); \
	  docker run --rm --network host --user "$$(id -u):$$(id -g)" -e HOME=/tmp -e BASE_URL=http://127.0.0.1:$(APP_PORT) \
	    -e FAKE_URL=http://127.0.0.1:$(FAKE_PORT) -e SMOKE_USER=$(SMOKE_USER) -e SMOKE_PASS=$(SMOKE_PASS) \
	    -e SHOTS=/repo/web/e2e-shots -v "$$PWD:/repo" -w /repo/web $(PLAYWRIGHT_IMAGE) node e2e/smoke.mjs
