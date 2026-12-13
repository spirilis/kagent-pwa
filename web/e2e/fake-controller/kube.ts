/**
 * Just enough of the Kubernetes API for kagent-pwa's typed-in egress secrets (kagent-pwa's `kube.url` points
 * here in dev and tests):
 *
 *   GET  /apis/api.kagent.dev/v1alpha3/namespaces/{ns}/egresspolicies/{name}   (from the fake's own policies)
 *   GET  /api/v1/namespaces/{ns}/secrets/{name}
 *   POST /api/v1/namespaces/{ns}/secrets
 *   PUT  /api/v1/namespaces/{ns}/secrets/{name}                                 (resourceVersion checked)
 *   GET, POST, PUT .../apis/coordination.k8s.io/v1/namespaces/{ns}/leases[/{name}]  (the titling election;
 *        acquireTime/renewTime must be MicroTime, exactly as the API server parses them)
 *
 * Test hooks: GET /fake/secrets → every Secret with its data decoded, so a test can see what was written;
 * GET /fake/leases → every Lease; GET /fake/{agents|agenttemplates}/{ns}/{name} → the stored object; POST to the
 * same path → a change made elsewhere (kubectl edit): its generation is bumped (and a ready agent gets a new revision).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { refKey, state } from "./data";

interface Secret {
  apiVersion?: string;
  kind?: string;
  metadata: { name: string; namespace: string; resourceVersion?: string; [k: string]: unknown };
  type?: string;
  data?: Record<string, string>;
}

const secrets = new Map<string, Secret>();
let rv = 5000;

export function resetKube(): void {
  secrets.clear();
}

// Leases are not reset with the demo data: the server's election holds one for its whole run.
const leases = new Map<string, Secret & { spec?: Record<string, unknown> }>();
// metav1.MicroTime: RFC 3339 with exactly six fractional digits; anything else is a 400 from the API server.
const MICRO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}(Z|[+-]\d\d:\d\d)$/;
const badTime = (spec: Record<string, unknown> = {}) =>
  ["acquireTime", "renewTime"].find((k) => spec[k] != null && !MICRO.test(String(spec[k])));

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function status(res: ServerResponse, code: number, reason: string, message: string): void {
  send(res, code, { kind: "Status", apiVersion: "v1", status: "Failure", code, reason, message });
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const POLICY = /^\/apis\/api\.kagent\.dev\/v1alpha3\/namespaces\/([^/]+)\/egresspolicies\/([^/]+)$/;
const SECRETS = /^\/api\/v1\/namespaces\/([^/]+)\/secrets(?:\/([^/]+))?$/;
const LEASES = /^\/apis\/coordination\.k8s\.io\/v1\/namespaces\/([^/]+)\/leases(?:\/([^/]+))?$/;

/** Handles a Kubernetes API path; false when the path is not one. */
export function handleKube(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  if (path === "/fake/secrets" && req.method === "GET") {
    send(res, 200, [...secrets.values()].map((s) => ({
      ...s,
      data: Object.fromEntries(Object.entries(s.data ?? {}).map(([k, v]) => [k, Buffer.from(v, "base64").toString("utf8")])),
    })));
    return true;
  }
  if (path === "/fake/leases" && req.method === "GET") {
    send(res, 200, [...leases.values()]);
    return true;
  }
  const obj = /^\/fake\/(agents|agenttemplates)\/([^/]+)\/([^/]+)$/.exec(path);
  if (obj) {
    const store = obj[1] === "agents" ? state.agents : state.templates;
    const k = refKey(decodeURIComponent(obj[2]), decodeURIComponent(obj[3]));
    const o = store.get(k);
    if (!o) status(res, 404, "NotFound", `${obj[1]} "${obj[3]}" not found`);
    else if (req.method === "POST") {
      o.metadata.generation = (o.metadata.generation ?? 1) + 1;
      // An agent that is ready gets a new revision, as an edit does once kagent has prepared it: its chats are
      // then offered an update.
      if (obj[1] === "agents" && o.status?.latestSuccessfulRevision) {
        o.status = { ...o.status, desiredRevision: `rev-edited-${o.metadata.generation}`, latestSuccessfulRevision: `rev-edited-${o.metadata.generation}` };
      }
      send(res, 200, o);
    } else send(res, 200, o);
    return true;
  }
  let m = LEASES.exec(path);
  if (m) {
    const ns = decodeURIComponent(m[1]);
    const name = m[2] ? decodeURIComponent(m[2]) : undefined;
    void (async () => {
      if (req.method === "GET" && name) {
        const l = leases.get(`${ns}/${name}`);
        return l ? send(res, 200, l) : status(res, 404, "NotFound", `leases.coordination.k8s.io "${name}" not found`);
      }
      const l = (await body(req)) as Secret & { spec?: Record<string, unknown> };
      const bad = badTime(l.spec);
      if (bad) return status(res, 400, "BadRequest", `spec.${bad}: not a MicroTime: ${String(l.spec?.[bad])}`);
      const k = `${ns}/${l.metadata.name}`;
      if (req.method === "POST" && !name) {
        if (leases.has(k)) return status(res, 409, "AlreadyExists", `leases.coordination.k8s.io "${l.metadata.name}" already exists`);
      } else if (req.method === "PUT" && name === l.metadata.name) {
        const cur = leases.get(k);
        if (!cur) return status(res, 404, "NotFound", `leases.coordination.k8s.io "${name}" not found`);
        if (l.metadata.resourceVersion !== cur.metadata.resourceVersion) return status(res, 409, "Conflict", "the object has been modified");
      } else {
        return status(res, 405, "MethodNotAllowed", `${req.method} ${path}`);
      }
      l.metadata.resourceVersion = String(++rv);
      leases.set(k, l);
      return send(res, req.method === "POST" ? 201 : 200, l);
    })();
    return true;
  }
  m = POLICY.exec(path);
  if (m && req.method === "GET") {
    const p = state.egressPolicies.get(refKey(decodeURIComponent(m[1]), decodeURIComponent(m[2])));
    if (!p) status(res, 404, "NotFound", `egresspolicies.api.kagent.dev "${m[2]}" not found`);
    else send(res, 200, { ...p, metadata: { ...p.metadata, uid: p.metadata.uid ?? `fake-uid-${p.metadata.name}` } });
    return true;
  }
  m = SECRETS.exec(path);
  if (!m) return false;
  const ns = decodeURIComponent(m[1]);
  const name = m[2] ? decodeURIComponent(m[2]) : undefined;
  const key = (n: string) => `${ns}/${n}`;
  void (async () => {
    if (req.method === "GET" && name) {
      const s = secrets.get(key(name));
      return s ? send(res, 200, s) : status(res, 404, "NotFound", `secrets "${name}" not found`);
    }
    if (req.method === "POST" && !name) {
      const s = (await body(req)) as Secret;
      if (secrets.has(key(s.metadata.name))) return status(res, 409, "AlreadyExists", `secrets "${s.metadata.name}" already exists`);
      s.metadata.resourceVersion = String(++rv);
      secrets.set(key(s.metadata.name), s);
      return send(res, 201, s);
    }
    if (req.method === "PUT" && name) {
      const s = (await body(req)) as Secret;
      const cur = secrets.get(key(name));
      if (!cur) return status(res, 404, "NotFound", `secrets "${name}" not found`);
      if (s.metadata.resourceVersion !== cur.metadata.resourceVersion) return status(res, 409, "Conflict", "the object has been modified");
      s.metadata.resourceVersion = String(++rv);
      secrets.set(key(name), s);
      return send(res, 200, s);
    }
    status(res, 405, "MethodNotAllowed", `${req.method} not supported here`);
  })().catch((e) => status(res, 400, "BadRequest", String(e)));
  return true;
}
