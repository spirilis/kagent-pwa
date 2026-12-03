/**
 * A fake kagent controller for hermetic browser tests of the PWA.
 *
 * Serves gRPC-Web (binary protobuf, HTTP/1.1) at POST /api/<pkg>.<Service>/<Method>,
 * like `kagent-controller:8083`, with in-memory demo data reset on start.
 *
 *   npx tsx e2e/fake-controller/main.ts        (from web/; env FAKE_LISTEN=127.0.0.1:18083)
 *
 * Test hooks on the same port:
 *   GET  /fake/last-identity  → {authorization, xUserId, claims, method}
 *   POST /fake/reset          → restores the demo data
 *   GET  /fake/secrets        → Secrets written through the fake Kubernetes API (see kube.ts)
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { A2AService } from "../../src/gen/a2a_pb";
import { SystemService } from "../../src/gen/kagent/api/v1/system_pb";
import { AgentService } from "../../src/gen/kagent/api/v1/agents_pb";
import { AgentTemplateService } from "../../src/gen/kagent/api/v1/agent_templates_pb";
import { SessionService } from "../../src/gen/kagent/api/v1/sessions_pb";
import { ScheduledRunService } from "../../src/gen/kagent/api/v1/scheduled_runs_pb";
import { ToolService } from "../../src/gen/kagent/api/v1/tools_pb";
import { EgressPolicyService } from "../../src/gen/kagent/api/v1/egress_policies_pb";
import { lastIdentity, requestGate, resetIdentity } from "./identity";
import { resetState } from "./data";
import { handleKube, resetKube } from "./kube";
import { a2aService, resetA2A, seedConversations } from "./a2a";
import {
  agentService,
  agentTemplateService,
  egressPolicyService,
  scheduledRunService,
  sessionService,
  systemService,
  toolService,
} from "./services";

function reset(): void {
  resetA2A();
  resetState();
  seedConversations();
  resetIdentity();
  resetKube();
}

function routes(router: ConnectRouter): void {
  router.service(SystemService, systemService);
  router.service(AgentService, agentService);
  router.service(AgentTemplateService, agentTemplateService);
  router.service(SessionService, sessionService);
  router.service(ScheduledRunService, scheduledRunService);
  router.service(ToolService, toolService);
  router.service(EgressPolicyService, egressPolicyService);
  router.service(A2AService, a2aService);
}

const rpc = connectNodeAdapter({
  routes,
  requestPathPrefix: "/api",
  grpcWeb: true,
  grpc: false,
  connect: true,
  requestGate,
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/fake/last-identity" && req.method === "GET") return sendJson(res, 200, lastIdentity());
  if (path === "/fake/reset" && req.method === "POST") {
    reset();
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/healthz") return sendJson(res, 200, { ok: true });
  const started = Date.now();
  res.on("finish", () => {
    if (process.env.FAKE_QUIET) return;
    console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`);
  });
  if (handleKube(req, res, path)) return;
  rpc(req, res);
}

const listen = process.env.FAKE_LISTEN ?? "127.0.0.1:18083";
const colon = listen.lastIndexOf(":");
const host = colon > 0 ? listen.slice(0, colon) : "127.0.0.1";
const port = Number(colon >= 0 ? listen.slice(colon + 1) : listen);

reset();
const server = createServer(handle);
server.listen(port, host, () => {
  console.log(`fake kagent controller listening on http://${host}:${port} (gRPC-Web under /api)`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
