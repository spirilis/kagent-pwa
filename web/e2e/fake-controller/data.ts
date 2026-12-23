/**
 * Demo fixtures and the in-memory state they seed.
 *
 * Shapes follow kagent's own UI mock (ui/src/mocks/fixtures.ts) and the Go
 * controller: resources travel as the full Kubernetes object inside a
 * `StructuredObject{apiVersion, kind, value}`.
 *
 * Ownership rule: rows seeded here have creator "*" — visible to every caller
 * and reported with the caller's own id as creator — so the demo data shows up
 * whatever identity the proxy forwards. Rows created through the API belong to
 * the caller that created them.
 */
import { create } from "@bufbuild/protobuf";
import { durationFromMs } from "@bufbuild/protobuf/wkt";
import {
  ScheduledRunExecutionSchema,
  ScheduledRunExecutionState,
  ScheduledRunSchema,
  type ScheduledRun,
  type ScheduledRunExecution,
} from "../../src/gen/kagent/api/v1/scheduled_runs_pb";
import type { Task } from "../../src/gen/a2a_pb";
import { KAGENT_API_VERSION, clone, nextCronTime, ts } from "./util";

export const SEEDED = "*";
export const NAMESPACE = "kagent";
export const MODEL_CONFIG = "default-model-config";
export const HARNESS = "k8s-agent";

export type Json = Record<string, unknown>;

export interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    resourceVersion?: string;
    creationTimestamp?: string;
    labels?: Record<string, string>;
    [key: string]: unknown;
  };
  spec: Json;
  status?: Json;
}

export interface ToolServerRow {
  ref: string;
  groupKind: string;
  discoveredTools: { name: string; description: string }[];
  resource: K8sObject;
}

export interface SessionRow {
  id: string;
  creator: string;
  agent: { namespace: string; name: string };
  agentUid: string;
  preparedRevision: string;
  a2aAuthority: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskRecord {
  task: Task;
  tenant: string;
  sessionId: string;
  owner: string;
}

export const state = {
  agents: new Map<string, K8sObject>(),
  templates: new Map<string, K8sObject>(),
  toolServers: new Map<string, ToolServerRow>(),
  egressPolicies: new Map<string, K8sObject>(),
  sessions: new Map<string, SessionRow>(),
  schedules: new Map<string, ScheduledRun>(),
  executions: new Map<string, ScheduledRunExecution>(),
  tasks: new Map<string, TaskRecord>(),
  /** Manual trigger request ids → execution id, per schedule. */
  triggerRequests: new Map<string, string>(),
  /** Create-schedule request ids → schedule id. */
  scheduleRequests: new Map<string, string>(),
  /** Create-session request ids → session id. */
  sessionRequests: new Map<string, string>(),
  resourceVersion: 1000,
};

export const refKey = (namespace: string, name: string) => `${namespace}/${name}`;
export const nextResourceVersion = () => String(++state.resourceVersion);

// ---------------------------------------------------------------------------
// Fixed ids, so browser tests can address demo rows directly.
// ---------------------------------------------------------------------------

export const IDS = {
  scheduleMorningReport: "0193a000-0000-7000-8000-000000000001",
  scheduleReleaseNotes: "0193a000-0000-7000-8000-000000000002",
  scheduleEventSweep: "0193a000-0000-7000-8000-000000000003",
  sessionClusterReview: "0193a000-0000-7000-8000-0000000000a1",
  sessionReleaseDraft: "0193a000-0000-7000-8000-0000000000a2",
  sessionMorningReport: "0193a000-0000-7000-8000-0000000000a3",
  executionMorningReport: "0193a000-0000-7000-8000-0000000000e1",
  scheduleOtherNamespace: "0193a000-0000-7000-8000-000000000004",
  sessionOtherNamespace: "0193a000-0000-7000-8000-0000000000a4",
} as const;

/** An agent (with a chat and a schedule) outside the app's namespace: the UI must not show any of it. */
/** Writes chat titles (the server's titlerAgent in make dev / ui-test); answers with a title, no tools. */
export const TITLER_AGENT = "chat-titler";
export const OTHER_NAMESPACE = "team-b";
export const OTHER_AGENT = "team-b-agent";

/** 90 characters, with a 78-character run that has no hyphen, dot or slash to break at. */
export const LONG_AGENT_NAME =
  "incident-observabilityandincidentresponsecoordinatorformulticlusterproductionworkloads-eu";
const LONG_DESCRIPTION =
  "Correlates alerts, dashboards and recent rollouts across every production cluster. " +
  "Escalation key: ESCALATEWITHCONTEXTxCORRELATEDALERTSxDASHBOARDSxROLLOUTSxBEFOREPAGINGxONCALLxENGINEER. " +
  "Runbook: https://runbooks.example.com/observability/incident-response/multi-cluster/production/eu-west/" +
  "correlate-alerts-dashboards-and-rollouts-before-paging-the-on-call-engineer-v2-final-really-final";

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

const CREATED = "2026-10-01T09:00:00Z";

function readyConditions(generation: number): Json[] {
  return [
    { type: "Accepted", status: "True", reason: "Accepted", message: "Agent explicitly selects its template and harness", observedGeneration: generation, lastTransitionTime: CREATED },
    { type: "ResolvedRefs", status: "True", reason: "Resolved", message: "All runtime references resolved", observedGeneration: generation, lastTransitionTime: CREATED },
    { type: "Compatible", status: "True", reason: "Compatible", message: "Resolved configuration is compatible with the Harness", observedGeneration: generation, lastTransitionTime: CREATED },
    { type: "Ready", status: "True", reason: "Ready", message: "ActorTemplate golden snapshot is ready", observedGeneration: generation, lastTransitionTime: CREATED },
  ];
}

export function egressCondition(spec: Json, namespace: string, generation: number): Json[] {
  const refs = (spec.egressPolicyRefs as { name: string }[] | undefined) ?? [];
  if (refs.length === 0) return [];
  const missing = refs.filter((ref) => !state.egressPolicies.has(refKey(namespace, ref.name)));
  return [missing.length
    ? {
        type: "EgressPoliciesApplied", status: "False", reason: "EgressPolicyNotFound", observedGeneration: generation,
        message: missing.map((ref) => `${namespace}/${ref.name}: egresspolicies.api.kagent.dev "${ref.name}" not found`).join("; "),
        lastTransitionTime: new Date().toISOString(),
      }
    : {
        type: "EgressPoliciesApplied", status: "True", reason: "Applied", message: "All egress grants are admitted",
        observedGeneration: generation, lastTransitionTime: new Date().toISOString(),
      }];
}

function agent(name: string, uid: string, spec: Json, ready = true): K8sObject {
  const revision = `rev-${name.slice(0, 24)}-1`;
  return {
    apiVersion: KAGENT_API_VERSION,
    kind: "Agent",
    metadata: { name, namespace: NAMESPACE, uid, generation: 1, resourceVersion: "1001", creationTimestamp: CREATED },
    spec,
    status: ready
      ? { observedGeneration: 1, desiredRevision: revision, latestSuccessfulRevision: revision, conditions: [...readyConditions(1), ...egressConditionSeed(spec)] }
      : {
          observedGeneration: 1,
          desiredRevision: revision,
          conditions: [
            ...readyConditions(1).slice(0, 3),
            { type: "Ready", status: "False", reason: "ActorTemplatePending", message: "waiting for the ActorTemplate golden snapshot", observedGeneration: 1, lastTransitionTime: CREATED },
          ],
        },
  };
}

function egressConditionSeed(spec: Json): Json[] {
  return (spec.egressPolicyRefs as unknown[] | undefined)?.length
    ? [{ type: "EgressPoliciesApplied", status: "True", reason: "Applied", message: "All egress grants are admitted", observedGeneration: 1, lastTransitionTime: CREATED }]
    : [];
}

function template(name: string, labels: Record<string, string>, spec: Json): K8sObject {
  return {
    apiVersion: KAGENT_API_VERSION,
    kind: "AgentTemplate",
    metadata: { name, namespace: NAMESPACE, uid: `7e1d0000-0000-4000-8000-${name.length.toString().padStart(12, "0")}`, generation: 1, resourceVersion: "1001", creationTimestamp: CREATED, labels },
    spec,
  };
}

function egressPolicy(namespace: string, name: string, spec: Json): K8sObject {
  return {
    apiVersion: KAGENT_API_VERSION,
    kind: "EgressPolicy",
    metadata: { name, namespace, resourceVersion: "1", generation: 1, creationTimestamp: CREATED },
    spec,
  };
}

export function remoteMcpServer(namespace: string, name: string, url: string, description: string, tools: { name: string; description: string }[]): ToolServerRow {
  return {
    ref: refKey(namespace, name),
    groupKind: "RemoteMCPServer.api.kagent.dev",
    discoveredTools: tools,
    resource: {
      apiVersion: KAGENT_API_VERSION,
      kind: "RemoteMCPServer",
      metadata: { name, namespace, generation: 1, resourceVersion: "1001", creationTimestamp: CREATED },
      spec: { description, protocol: "STREAMABLE_HTTP", url },
      status: {
        observedGeneration: 1,
        conditions: [{ type: "Accepted", status: "True", reason: "Reconciled", message: "", lastTransitionTime: CREATED }],
        discoveredTools: tools,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Seed
// ---------------------------------------------------------------------------

export const K8S_TOOLS = [
  { name: "k8s_get_pods", description: "List pods in a namespace." },
  { name: "k8s_get_events", description: "Read recent events for a resource." },
  { name: "k8s_describe_resource", description: "Describe any cluster resource." },
  { name: "k8s_delete_pod", description: "Delete a pod so its controller recreates it." },
];

function seedResources(): void {
  for (const server of [
    remoteMcpServer(NAMESPACE, "kagent-tool-server", "http://kagent-tools.kagent:8084/mcp", "Kubernetes, Helm and Istio tools", K8S_TOOLS),
    remoteMcpServer(NAMESPACE, "grafana-mcp", "http://grafana-mcp.kagent:8000/mcp", "Grafana dashboards and PromQL", [
      { name: "grafana_query", description: "Run a PromQL query." },
      { name: "grafana_list_dashboards", description: "List dashboards." },
    ]),
    remoteMcpServer(NAMESPACE, "github-mcp", "https://api.githubcopilot.com/mcp/", "GitHub (not yet discovered)", []),
  ]) state.toolServers.set(server.ref, server);

  for (const t of [
    template("k8s-agent", { "kagent.dev/runtime": "k8s-agent" }, {
      modelConfig: { name: MODEL_CONFIG },
      description: "Answers questions about workloads in the cluster.",
      systemPrompt: "You are a Kubernetes operations assistant.",
      tools: [
        { mcp: { server: { kind: "RemoteMCPServer", name: "kagent-tool-server" }, tools: ["k8s_get_pods", "k8s_get_events", "k8s_describe_resource"] } },
        { mcp: { server: { kind: "RemoteMCPServer", name: "kagent-tool-server" }, tools: ["k8s_delete_pod"], requireApproval: true } },
      ],
      promptTemplate: { dataSources: [{ name: "kagent-builtin-prompts", alias: "builtin" }] },
    }),
    template("support-triage", { "kagent.dev/runtime": "support-triage" }, {
      modelConfig: { name: MODEL_CONFIG },
      description: "Triages inbound support conversations.",
      systemPromptFrom: { name: "support-prompts", key: "triage" },
      // Not shown by the edit form: must survive a save.
      outputSchema: { type: "object", properties: { queue: { type: "string" } }, required: ["queue"] },
    }),
    template("shared-brain", { "kagent.dev/runtime": "k8s-agent", "kagent.dev/tier": "shared" }, {
      modelConfig: { name: MODEL_CONFIG },
      description: "One configuration, run on several runtimes.",
      systemPrompt: "You are a general assistant.",
      tools: [{ mcp: { server: { kind: "RemoteMCPServer", name: "grafana-mcp" } } }],
    }),
    // Long, unbroken description: overflow tests.
    template("incident-coordinator", { "kagent.dev/runtime": "k8s-agent" }, {
      modelConfig: { name: MODEL_CONFIG },
      description: LONG_DESCRIPTION,
      systemPrompt: "You coordinate incident response across clusters.",
      tools: [
        { mcp: { server: { kind: "RemoteMCPServer", name: "grafana-mcp" }, tools: ["grafana_query"] } },
        { mcp: { server: { kind: "RemoteMCPServer", name: "kagent-tool-server" }, tools: ["k8s_get_events"] } },
      ],
    }),
  ]) state.templates.set(refKey(NAMESPACE, t.metadata.name), t);

  for (const p of [
    egressPolicy(NAMESPACE, "github-api", {
      destinations: [
        { origin: "https://api.github.com", rules: [{ header: "Authorization", prefix: "Bearer ", secretKeyRef: { name: "github-token", key: "token" } }] },
        { origin: "https://*.githubusercontent.com" },
      ],
    }),
    egressPolicy(NAMESPACE, "github-app", {
      destinations: [
        { origin: "https://git.example.com", rules: [{ header: "Authorization", prefix: "token ", credentialProvider: { name: "github-app.example.com", path: "my-org/token" } }] },
        // The deprecated single-credential form.
        { origin: "https://git-legacy.example.com", authentication: { header: "Authorization", credentialProvider: { name: "vault.example.com", path: "legacy" } } },
      ],
    }),
    egressPolicy(NAMESPACE, "internal-tools", {
      destinations: [{
        origin: "https://tools.internal.example.com",
        rules: [
          { header: "Authorization", prefix: "Bearer ", actorJwt: { audiences: ["https://tools.internal.example.com"], expirationSeconds: 900 } },
          { header: "X-API-Key", secretKeyRef: { name: "tools-api-key", key: "key" } },
        ],
      }],
    }),
    // TLS passthrough only: kagent leaves out the empty destinations.
    egressPolicy(NAMESPACE, "pinned-tls", {
      tlsPassthrough: [{ hostnames: ["cache.example.com", "*.pinned.example.com"], ports: { numbers: [443, 8443] } }],
    }),
    egressPolicy("platform", "package-mirrors", {
      destinations: [{ origin: "https://registry.npmjs.org" }, { origin: "https://pypi.org" }],
    }),
    // Another namespace's policy with the name, and the typed-in Secret name, of the one the browser smoke makes
    // in kagent: its page must leave kagent's smoke-typed-userui-manual alone.
    egressPolicy(OTHER_NAMESPACE, "smoke-typed", {
      destinations: [{
        origin: "https://api.typed.example.com",
        rules: [{ header: "Authorization", secretKeyRef: { name: "smoke-typed-userui-manual", key: "api.typed.example.com.authorization" } }],
      }],
    }),
  ]) state.egressPolicies.set(refKey(p.metadata.namespace, p.metadata.name), p);

  for (const a of [
    agent("k8s-agent", "5b0c4a1e-1d2f-4e3a-9b8c-000000000001", { template: { ref: { name: "k8s-agent" } }, harnessRef: { name: "k8s-agent" } }),
    agent("release-notes", "5b0c4a1e-1d2f-4e3a-9b8c-000000000002", {
      template: { inline: {
        modelConfig: { name: MODEL_CONFIG },
        description: "Drafts release notes from merged pull requests.",
        systemPrompt: "You write short, accurate release notes.",
        tools: [{ mcp: { server: { kind: "RemoteMCPServer", name: "github-mcp" } } }],
      } },
      harnessRef: { name: "k8s-agent" },
      egressPolicyRefs: [{ name: "github-api" }],
    }),
    agent("support-triage", "5b0c4a1e-1d2f-4e3a-9b8c-000000000003", { template: { ref: { name: "support-triage" } }, harnessRef: { name: "support-triage" } }, false),
    agent(TITLER_AGENT, "5b0c4a1e-1d2f-4e3a-9b8c-000000000006", {
      template: { inline: {
        modelConfig: { name: MODEL_CONFIG },
        description: "Names chats and drafts new agents for kagent-pwa.",
        systemPrompt: "Handle <chat> by replying with a short title under 10 words. Handle <agent-gen> by replying with a single JSON agent draft.",
      } },
      harnessRef: { name: "k8s-agent" },
    }),
    agent(LONG_AGENT_NAME, "5b0c4a1e-1d2f-4e3a-9b8c-000000000004", { template: { ref: { name: "incident-coordinator" } }, harnessRef: { name: "k8s-agent" } }),
  ]) state.agents.set(refKey(NAMESPACE, a.metadata.name), a);
  const other = agent(OTHER_AGENT, "5b0c4a1e-1d2f-4e3a-9b8c-000000000005", { template: { ref: { name: "k8s-agent" } }, harnessRef: { name: "k8s-agent" } });
  other.metadata.namespace = OTHER_NAMESPACE;
  state.agents.set(refKey(OTHER_NAMESPACE, OTHER_AGENT), other);

}

function seedSessions(): void {
  const k8s = state.agents.get(refKey(NAMESPACE, "k8s-agent"))!;
  const notes = state.agents.get(refKey(NAMESPACE, "release-notes"))!;
  const row = (id: string, a: K8sObject, name: string, at: string): SessionRow => ({
    id, creator: SEEDED, agent: { namespace: a.metadata.namespace, name: a.metadata.name }, agentUid: a.metadata.uid ?? "",
    preparedRevision: String((a.status as Json).latestSuccessfulRevision ?? ""),
    a2aAuthority: `${a.metadata.name}-${id.slice(-8)}.${a.metadata.namespace}.svc.cluster.local:8080`,
    name, createdAt: Date.parse(at), updatedAt: Date.parse(at) + 120_000,
  });
  for (const s of [
    row(IDS.sessionClusterReview, k8s, "Tuesday cluster review", "2026-11-24T09:12:00Z"),
    row(IDS.sessionReleaseDraft, notes, "", "2026-11-25T15:40:00Z"),
    row(IDS.sessionMorningReport, k8s, "Morning cluster health report", "2026-12-01T09:00:00Z"),
    row(IDS.sessionOtherNamespace, state.agents.get(refKey(OTHER_NAMESPACE, OTHER_AGENT))!, "Team B chat", "2026-12-01T10:00:00Z"),
  ]) state.sessions.set(s.id, s);
}

function seedSchedules(): void {
  const schedule = (id: string, agentName: string, name: string, cron: string, timeZone: string, prompt: string, paused: boolean, namespace = NAMESPACE) => {
    const config = { name, schedule: cron, timeZone, prompt, paused, executionTimeout: durationFromMs(15 * 60_000) };
    const next = paused ? undefined : nextCronTime(cron, timeZone);
    return create(ScheduledRunSchema, {
      id, creator: SEEDED, etag: `${id.slice(0, 24)}e7a900000001`,
      agent: { namespace, name: agentName }, config,
      nextExecutionTime: next ? ts(next) : undefined,
      createdAt: ts("2026-10-01T09:00:00Z"), updatedAt: ts("2026-10-02T09:00:00Z"),
    });
  };
  for (const s of [
    schedule(IDS.scheduleMorningReport, "k8s-agent", "Morning cluster health report", "0 9 * * *", "UTC", "Summarize cluster health: failing pods, recent warnings and anything that changed overnight.", false),
    schedule(IDS.scheduleReleaseNotes, "release-notes", "Weekday release notes", "30 16 * * 1-5", "America/Chicago", "Draft release notes for pull requests merged today.", false),
    schedule(IDS.scheduleEventSweep, "k8s-agent", "Hourly warning-event sweep", "0 * * * *", "UTC", "List Warning events from the last hour, grouped by namespace.", true),
    schedule(IDS.scheduleOtherNamespace, OTHER_AGENT, "Team B nightly check", "0 2 * * *", "UTC", "Check team B's workloads.", false, OTHER_NAMESPACE),
  ]) state.schedules.set(s.id, s);

  state.executions.set(IDS.executionMorningReport, create(ScheduledRunExecutionSchema, {
    id: IDS.executionMorningReport, scheduledRunId: IDS.scheduleMorningReport, creator: SEEDED,
    trigger: { case: "scheduledTime", value: ts("2026-12-01T09:00:00Z") },
    prompt: state.schedules.get(IDS.scheduleMorningReport)!.config!.prompt,
    createdAt: ts("2026-12-01T09:00:00Z"), deadline: ts("2026-12-01T09:15:00Z"), completedAt: ts("2026-12-01T09:00:41Z"),
    state: ScheduledRunExecutionState.SUCCEEDED, sessionId: IDS.sessionMorningReport,
    // Filled in by the conversation seeder once the task exists.
    taskId: "",
  }));
}

export function resetState(): void {
  state.agents.clear();
  state.templates.clear();
  state.toolServers.clear();
  state.egressPolicies.clear();
  state.sessions.clear();
  state.schedules.clear();
  state.executions.clear();
  state.tasks.clear();
  state.triggerRequests.clear();
  state.scheduleRequests.clear();
  state.sessionRequests.clear();
  state.resourceVersion = 1000;
  seedResources();
  seedSessions();
  seedSchedules();
}

export const NAMESPACES = [
  { name: "default", status: "Active" },
  { name: "kagent", status: "Active" },
  { name: "platform", status: "Active" },
];

/** Whether `user` may see a row with this creator; seeded rows are everyone's. */
export const visibleTo = (creator: string, user: string) => creator === SEEDED || creator === user;
/** The creator a row is reported with. */
export const reportedCreator = (creator: string, user: string) => (creator === SEEDED ? user : creator);

export { clone };
