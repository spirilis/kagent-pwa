/**
 * Just enough of the Kubernetes API for kagent-pwa's typed-in egress secrets (kagent-pwa's `kube.url` points
 * here in dev and tests):
 *
 *   GET  /apis/api.kagent.dev/v1alpha3/namespaces/{ns}/egresspolicies/{name}   (from the fake's own policies)
 *   GET  /api/v1/namespaces/{ns}/secrets/{name}
 *   POST /api/v1/namespaces/{ns}/secrets
 *   PUT  /api/v1/namespaces/{ns}/secrets/{name}                                 (resourceVersion checked)
 *
 * Test hook: GET /fake/secrets → every Secret with its data decoded, so a test can see what was written.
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

/** Handles a Kubernetes API path; false when the path is not one. */
export function handleKube(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  if (path === "/fake/secrets" && req.method === "GET") {
    send(res, 200, [...secrets.values()].map((s) => ({
      ...s,
      data: Object.fromEntries(Object.entries(s.data ?? {}).map(([k, v]) => [k, Buffer.from(v, "base64").toString("utf8")])),
    })));
    return true;
  }
  let m = POLICY.exec(path);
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
