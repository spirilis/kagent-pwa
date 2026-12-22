/**
 * The kagent.api.v1 services the PWA uses, over the in-memory state in data.ts.
 * Error codes follow go/core/internal/grpcserver and its services.
 */
import { clone as pbClone, create, type JsonObject } from "@bufbuild/protobuf";
import { Code, ConnectError, type ServiceImpl } from "@connectrpc/connect";
import { SystemService } from "../../src/gen/kagent/api/v1/system_pb";
import { AgentService } from "../../src/gen/kagent/api/v1/agents_pb";
import { HarnessService } from "../../src/gen/kagent/api/v1/harnesses_pb";
import { ModelService } from "../../src/gen/kagent/api/v1/models_pb";
import { AgentTemplateService } from "../../src/gen/kagent/api/v1/agent_templates_pb";
import { SessionService } from "../../src/gen/kagent/api/v1/sessions_pb";
import { RuntimeOperation, RuntimeState } from "../../src/gen/kagent/api/v1/runtime_pb";
import {
  ScheduledRunExecutionSchema,
  ScheduledRunExecutionState,
  ScheduledRunSchema,
  ScheduledRunService,
  type ScheduledRun,
  type ScheduledRunConfig,
  type ScheduledRunExecution,
} from "../../src/gen/kagent/api/v1/scheduled_runs_pb";
import { ToolService } from "../../src/gen/kagent/api/v1/tools_pb";
import { EgressPolicyService } from "../../src/gen/kagent/api/v1/egress_policies_pb";
import { caller } from "./identity";
import {
  HARNESS,
  MODEL_CONFIG,
  NAMESPACE,
  NAMESPACES,
  SEEDED,
  egressCondition,
  nextResourceVersion,
  refKey,
  remoteMcpServer,
  reportedCreator,
  state,
  visibleTo,
  type Json,
  type K8sObject,
  type SessionRow,
} from "./data";
import { createSessionRow, openTaskState, seedConversation } from "./a2a";
import { TaskState } from "../../src/gen/a2a_pb";
import { KAGENT_API_VERSION, clone, invalid, isUuid, json, nextCronTime, notFound, page, requireRef, sleep, structured, ts, uuidv7 } from "./util";

export const START = new Date();

// ---------------------------------------------------------------------------
// System
// ---------------------------------------------------------------------------

export const systemService: Partial<ServiceImpl<typeof SystemService>> = {
  getVersion: () => ({ kagentVersion: "fake-controller", gitCommit: "fake", buildDate: START.toISOString() }),
  getCurrentUser: (_request, context) => ({ claims: json(caller(context).claims) }),
  listNamespaces: (_request, context) => {
    caller(context);
    return { namespaces: NAMESPACES };
  },
};

// ---------------------------------------------------------------------------
// Agents and templates
// ---------------------------------------------------------------------------

const agentMessage = (a: K8sObject) => ({
  ref: { namespace: a.metadata.namespace, name: a.metadata.name },
  resource: structured("Agent", a),
});

function valueOf(resource: { value?: JsonObject } | undefined, what: string): K8sObject {
  if (!resource?.value) throw invalid(`A ${what} resource is required`);
  return clone(resource.value) as unknown as K8sObject;
}

function stableHash(text: string): string {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/** What the create calls refuse of a resource, before its spec: metadata that disagrees, and a bad or taken name. */
function admitNew(kind: string, ref: { namespace: string; name: string }, value: K8sObject, taken: Map<string, K8sObject>): void {
  if (value.metadata?.name !== ref.name || (value.metadata.namespace ?? ref.namespace) !== ref.namespace) {
    throw invalid(`${kind} reference does not match resource metadata`);
  }
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(ref.name)) throw invalid(`${kind} name is invalid`);
  if (taken.has(refKey(ref.namespace, ref.name))) throw new ConnectError(`${kind} already exists`, Code.AlreadyExists);
}

/** The CRD's rules for an AgentTemplate's spec (an agent's inline one too). */
function admitTemplateSpec(spec: Json): void {
  if (!(spec.modelConfig as Json | undefined)?.name) throw invalid("spec.modelConfig.name: Required value");
  if (spec.systemPrompt !== undefined && spec.systemPromptFrom !== undefined) throw invalid("spec: at most one of systemPrompt, systemPromptFrom may be set");
  const source = (at: string, s: Json | undefined) => {
    const git = s?.git as Json | undefined;
    const s3 = (s?.bucket as Json | undefined)?.s3 as Json | undefined;
    if (!s || [s.oci, s.git, s.bucket].filter((x) => x !== undefined).length !== 1) throw invalid(`${at}.source: exactly one of oci, git or bucket`);
    if (s.oci !== undefined && !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(String(s.oci))) throw invalid(`${at}.source.oci: not pinned to a digest`);
    if (git && (!/^https?:\/\//.test(String(git.url)) || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(String(git.commit)))) throw invalid(`${at}.source.git: Invalid value`);
    if (s.bucket !== undefined && !(s3?.endpoint && s3.bucket && s3.key && s3.versionId)) throw invalid(`${at}.source.bucket.s3: Required value`);
  };
  const names = ((spec.skills as Json[] | undefined) ?? []).map((s, i) => {
    source(`spec.skills[${i}]`, s.source as Json | undefined);
    return String(s.name ?? "");
  });
  ((spec.plugins as Json[] | undefined) ?? []).forEach((p, i) => {
    source(`spec.plugins[${i}]`, p.source as Json | undefined);
    names.push(...((p.skills as string[] | undefined) ?? []));
  });
  if (names.some((n) => !n) || new Set(names).size !== names.length) throw invalid("spec.skills: every skill needs a name of its own");
}

/** How long a new agent takes to become ready. */
const READY_MS = 2000;

export const agentService: Partial<ServiceImpl<typeof AgentService>> = {
  listAgents(request, context) {
    caller(context);
    const agents = [...state.agents.values()]
      .filter((a) => !request.namespace || a.metadata.namespace === request.namespace)
      .sort((x, y) => refKey(x.metadata.namespace, x.metadata.name).localeCompare(refKey(y.metadata.namespace, y.metadata.name)));
    return { agents: agents.map(agentMessage), page: {} };
  },
  getAgent(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "Agent");
    const found = state.agents.get(refKey(ref.namespace, ref.name));
    if (!found) throw notFound(`Agent ${ref.namespace}/${ref.name}`);
    return { agent: agentMessage(found) };
  },
  createAgent(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "Agent");
    const value = valueOf(request.resource, "Agent");
    admitNew("Agent", ref, value, state.agents);
    const spec = value.spec ?? {};
    const template = (spec.template ?? {}) as Json;
    if (Number(template.inline !== undefined) + Number(template.ref !== undefined) !== 1 || !(spec.harnessRef as Json | undefined)?.name) {
      throw invalid("Choose exactly one inline or ref template source and a Harness reference");
    }
    if (template.inline !== undefined) admitTemplateSpec(template.inline as Json);
    const now = new Date().toISOString();
    const ready = (status: string, reason: string): Json => ({ type: "Ready", status, reason, message: reason, observedGeneration: 1, lastTransitionTime: new Date().toISOString() });
    const made = json({
      apiVersion: KAGENT_API_VERSION, kind: "Agent",
      metadata: { name: ref.name, namespace: ref.namespace, uid: crypto.randomUUID(), generation: 1, resourceVersion: nextResourceVersion(), creationTimestamp: now },
      spec, status: { observedGeneration: 1, conditions: [ready("False", "ActorTemplatePending"), ...egressCondition(spec, ref.namespace, 1)] },
    }) as unknown as K8sObject;
    const key = refKey(ref.namespace, ref.name);
    state.agents.set(key, made);
    setTimeout(() => {
      const cur = state.agents.get(key);
      if (!cur || cur.metadata.uid !== made.metadata.uid) return;
      const conditions = (cur.status?.conditions as Json[]).filter((c) => c.type !== "Ready");
      state.agents.set(key, { ...cur, status: { ...cur.status, latestSuccessfulRevision: `rev-${ref.name}-1`, conditions: [...conditions, ready("True", "Ready")] } });
    }, READY_MS).unref();
    return { agent: agentMessage(made) };
  },
  deleteAgent(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "Agent");
    if (!state.agents.delete(refKey(ref.namespace, ref.name))) throw notFound(`Agent ${ref.namespace}/${ref.name}`);
    return {};
  },
  updateAgent(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "Agent");
    const previous = state.agents.get(refKey(ref.namespace, ref.name));
    if (!previous) throw notFound(`Agent ${ref.namespace}/${ref.name}`);
    const next = valueOf(request.resource, "Agent");
    const spec = next.spec ?? {};
    const template = (spec.template ?? {}) as Json;
    if (!spec.template || Number(template.inline !== undefined) + Number(template.ref !== undefined) !== 1 || !(spec.harnessRef as Json | undefined)?.name) {
      throw invalid("Choose exactly one inline or ref template source and a Harness reference");
    }
    // kagent's CRD: harnessRef is immutable.
    if ((spec.harnessRef as Json).name !== ((previous.spec as Json).harnessRef as Json | undefined)?.name) throw invalid("spec.harnessRef: Invalid value: harnessRef is immutable");
    if (template.inline !== undefined) admitTemplateSpec(template.inline as Json);
    const generation = (previous.metadata.generation ?? 1) + 1;
    const revision = `rev-${stableHash(JSON.stringify(spec))}`;
    const conditions = ((previous.status?.conditions as Json[] | undefined) ?? [])
      .filter((c) => c.type !== "EgressPoliciesApplied")
      .map((c): Json => ({ ...c, observedGeneration: generation }));
    const wasReady = conditions.some((c) => c.type === "Ready" && c.status === "True");
    const updated: K8sObject = {
      apiVersion: KAGENT_API_VERSION,
      kind: "Agent",
      metadata: { ...previous.metadata, labels: next.metadata?.labels ?? previous.metadata.labels, generation, resourceVersion: nextResourceVersion() },
      spec,
      status: {
        ...previous.status,
        observedGeneration: generation,
        desiredRevision: revision,
        ...(wasReady ? { latestSuccessfulRevision: revision } : {}),
        conditions: [...conditions, ...egressCondition(spec, ref.namespace, generation)],
      },
    };
    state.agents.set(refKey(ref.namespace, ref.name), json(updated) as unknown as K8sObject);
    return { agent: agentMessage(updated) };
  },
};

function templateMessage(t: K8sObject) {
  const model = (t.spec.modelConfig ?? {}) as { name?: string; namespace?: string };
  return {
    ref: { namespace: t.metadata.namespace, name: t.metadata.name },
    resource: structured("AgentTemplate", t),
    modelConfigRef: model.name ? { namespace: model.namespace || t.metadata.namespace, name: model.name } : undefined,
    description: String(t.spec.description ?? ""),
  };
}

export const agentTemplateService: Partial<ServiceImpl<typeof AgentTemplateService>> = {
  listAgentTemplates(request, context) {
    caller(context);
    const rows = [...state.templates.values()]
      .filter((t) => !request.namespace || t.metadata.namespace === request.namespace)
      .sort((x, y) => x.metadata.name.localeCompare(y.metadata.name));
    return { agentTemplates: rows.map(templateMessage), page: {} };
  },
  getAgentTemplate(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "AgentTemplate");
    const found = state.templates.get(refKey(ref.namespace, ref.name));
    if (!found) throw notFound(`AgentTemplate ${ref.namespace}/${ref.name}`);
    return { agentTemplate: templateMessage(found) };
  },
  createAgentTemplate(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "AgentTemplate");
    const value = valueOf(request.resource, "AgentTemplate");
    admitNew("AgentTemplate", ref, value, state.templates);
    admitTemplateSpec(value.spec ?? {});
    const made = json({
      apiVersion: KAGENT_API_VERSION, kind: "AgentTemplate",
      metadata: { name: ref.name, namespace: ref.namespace, uid: crypto.randomUUID(), generation: 1, resourceVersion: nextResourceVersion(), creationTimestamp: new Date().toISOString() },
      spec: value.spec,
    }) as unknown as K8sObject;
    state.templates.set(refKey(ref.namespace, ref.name), made);
    return { agentTemplate: templateMessage(made) };
  },
  deleteAgentTemplate(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "AgentTemplate");
    if (!state.templates.delete(refKey(ref.namespace, ref.name))) throw notFound(`AgentTemplate ${ref.namespace}/${ref.name}`);
    return {};
  },
  updateAgentTemplate(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "AgentTemplate");
    const previous = state.templates.get(refKey(ref.namespace, ref.name));
    if (!previous) throw notFound(`AgentTemplate ${ref.namespace}/${ref.name}`);
    const next = valueOf(request.resource, "AgentTemplate");
    admitTemplateSpec(next.spec ?? {});
    const updated: K8sObject = {
      apiVersion: KAGENT_API_VERSION,
      kind: "AgentTemplate",
      metadata: {
        ...previous.metadata,
        labels: next.metadata?.labels ?? previous.metadata.labels,
        generation: (previous.metadata.generation ?? 1) + 1,
        resourceVersion: nextResourceVersion(),
      },
      spec: next.spec ?? {},
    };
    state.templates.set(refKey(ref.namespace, ref.name), json(updated) as unknown as K8sObject);
    return { agentTemplate: templateMessage(updated) };
  },
};

// What a new agent chooses from.
export const harnessService: Partial<ServiceImpl<typeof HarnessService>> = {
  listHarnesses(request, context) {
    caller(context);
    const all = [{ ref: { namespace: NAMESPACE, name: HARNESS }, runtime: "claude" }, { ref: { namespace: "platform", name: "elsewhere" }, runtime: "claude" }];
    return { harnesses: all.filter((h) => !request.namespace || h.ref.namespace === request.namespace) };
  },
};

export const modelService: Partial<ServiceImpl<typeof ModelService>> = {
  listModelConfigs(_request, context) {
    caller(context);
    return { modelConfigs: [
      { ref: { namespace: NAMESPACE, name: "another-model-config" } },
      { ref: { namespace: NAMESPACE, name: MODEL_CONFIG } },
      { ref: { namespace: "platform", name: "elsewhere" } },
    ] };
  },
};

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** How long the fake takes to move a chat to a new revision: long enough to see "Updating…". */
const UPGRADE_MS = 600;

/** The agent's latest successful revision, when it differs from the one the chat was prepared with. */
function availableRevision(row: SessionRow): string {
  const agent = state.agents.get(refKey(row.agent.namespace, row.agent.name));
  const latest = String((agent?.status as Json | undefined)?.latestSuccessfulRevision ?? "");
  return latest && latest !== row.preparedRevision ? latest : "";
}

function sessionMessage(row: SessionRow, user: string) {
  return {
    availableRevision: availableRevision(row),
    id: row.id,
    contextId: row.id,
    creator: reportedCreator(row.creator, user),
    agent: { ref: { namespace: row.agent.namespace, name: row.agent.name }, uid: row.agentUid },
    preparedRevision: row.preparedRevision,
    a2aAuthority: row.a2aAuthority,
    state: RuntimeState.READY,
    operation: RuntimeOperation.NONE,
    name: row.name,
    createdAt: ts(row.createdAt),
    updatedAt: ts(row.updatedAt),
  };
}

function ownedSession(id: string, user: string): SessionRow {
  if (!isUuid(id)) throw invalid("session_id must be a UUID");
  const row = state.sessions.get(id);
  if (!row || !visibleTo(row.creator, user)) throw notFound("Session");
  return row;
}

const NAME_RULE = /^(?:$|[^\p{Z}\p{Cc}](?:[^\p{Cc}]*[^\p{Z}\p{Cc}])?)$/u;
function requireName(name: string): string {
  if (name.length > 200 || !NAME_RULE.test(name)) throw invalid("name must be at most 200 characters without surrounding whitespace");
  return name;
}

export const sessionService: Partial<ServiceImpl<typeof SessionService>> = {
  createSession(request, context) {
    const user = caller(context).user;
    const ref = requireRef(request.agent, "Agent");
    if (!request.requestId || request.requestId.length > 128) throw invalid("request_id must be 1-128 characters");
    const name = requireName(request.name);
    const prior = state.sessionRequests.get(`${user}\u0000${request.requestId}`);
    if (prior && state.sessions.has(prior)) return { session: sessionMessage(state.sessions.get(prior)!, user) };
    const agent = state.agents.get(refKey(ref.namespace, ref.name));
    if (!agent) throw notFound(`Agent ${ref.namespace}/${ref.name}`);
    if (!(agent.status as Json | undefined)?.latestSuccessfulRevision) {
      throw new ConnectError(`no ready prepared revision for ${ref.name}`, Code.FailedPrecondition);
    }
    const row = createSessionRow(agent, user, name);
    state.sessionRequests.set(`${user}\u0000${request.requestId}`, row.id);
    return { session: sessionMessage(row, user) };
  },
  getSession(request, context) {
    const user = caller(context).user;
    return { session: sessionMessage(ownedSession(request.sessionId, user), user) };
  },
  listSessions(request, context) {
    const user = caller(context).user;
    const agent = request.agent ? requireRef(request.agent, "Agent") : undefined;
    const rows = [...state.sessions.values()]
      .filter((row) => request.allCreators || visibleTo(row.creator, user))
      .filter((row) => !agent || (row.agent.namespace === agent.namespace && row.agent.name === agent.name))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const result = page(rows, (row) => row.id, request.page, 50);
    return { sessions: result.rows.map((row) => sessionMessage(row, user)), page: { nextPageToken: result.nextPageToken } };
  },
  updateSessionName(request, context) {
    const user = caller(context).user;
    const row = ownedSession(request.sessionId, user);
    row.name = requireName(request.name);
    row.updatedAt = Date.now();
    return { session: sessionMessage(row, user) };
  },
  // kagent's UpgradeSession (service/session/upgrade.go): refused while a turn runs or waits for an answer; a chat
  // already on the latest revision comes back unchanged; otherwise it moves to that revision (a short pause
  // stands in for the runtime being prepared).
  async upgradeSession(request, context) {
    const user = caller(context).user;
    const row = ownedSession(request.sessionId, user);
    const open = openTaskState(row.id);
    if (open === TaskState.INPUT_REQUIRED || open === TaskState.AUTH_REQUIRED) {
      throw new ConnectError("session is waiting for input or approval; answer or cancel it first", Code.FailedPrecondition);
    }
    if (open !== undefined) throw new ConnectError("session has a turn in progress", Code.FailedPrecondition);
    const latest = availableRevision(row);
    if (latest) {
      await sleep(UPGRADE_MS, context.signal);
      row.preparedRevision = latest;
      row.updatedAt = Date.now();
    }
    return { session: sessionMessage(row, user) };
  },
  deleteSession(request, context) {
    const user = caller(context).user;
    const row = ownedSession(request.sessionId, user);
    state.sessions.delete(row.id);
    for (const [id, rec] of state.tasks) if (rec.sessionId === row.id) state.tasks.delete(id);
    return { session: { ...sessionMessage(row, user), state: RuntimeState.DELETED, operation: RuntimeOperation.NONE } };
  },
};

// ---------------------------------------------------------------------------
// Scheduled runs
// ---------------------------------------------------------------------------

function scheduleOut(row: ScheduledRun, user: string): ScheduledRun {
  const copy = pbClone(ScheduledRunSchema, row);
  copy.creator = reportedCreator(row.creator, user);
  return copy;
}

function executionOut(row: ScheduledRunExecution, user: string): ScheduledRunExecution {
  const copy = pbClone(ScheduledRunExecutionSchema, row);
  copy.creator = reportedCreator(row.creator, user);
  return copy;
}

function ownedSchedule(id: string, user: string): ScheduledRun {
  if (!isUuid(id)) throw invalid("scheduled_run_id must be a UUID");
  const row = state.schedules.get(id);
  if (!row || !visibleTo(row.creator, user)) throw notFound("Scheduled run");
  return row;
}

function normalizeConfig(config: ScheduledRunConfig | undefined): ScheduledRunConfig {
  if (!config) throw invalid("Invalid schedule inputs");
  if (!config.name || config.name.length > 256) throw invalid("Invalid schedule inputs: name");
  if (!/\S/.test(config.prompt)) throw invalid("Invalid schedule inputs: prompt");
  const timeZone = config.timeZone || "UTC";
  if (!nextCronTime(config.schedule, timeZone)) throw invalid("Invalid schedule inputs: schedule");
  return { ...config, timeZone };
}

const nextFor = (config: ScheduledRunConfig) => {
  if (config.paused) return undefined;
  const next = nextCronTime(config.schedule, config.timeZone || "UTC");
  return next ? ts(next) : undefined;
};

export const scheduledRunService: Partial<ServiceImpl<typeof ScheduledRunService>> = {
  createScheduledRun(request, context) {
    const user = caller(context).user;
    const ref = requireRef(request.agent, "Agent");
    if (!request.requestId) throw invalid("request_id is required");
    const key = `${user}\u0000${request.requestId}`;
    const prior = state.scheduleRequests.get(key);
    if (prior) return { scheduledRun: scheduleOut(state.schedules.get(prior)!, user) };
    if (!state.agents.has(refKey(ref.namespace, ref.name))) throw new ConnectError("Agent does not exist", Code.FailedPrecondition);
    const config = normalizeConfig(request.config);
    const now = Date.now();
    const row = create(ScheduledRunSchema, {
      id: uuidv7(now), creator: user, agent: ref, config, etag: crypto.randomUUID(),
      nextExecutionTime: nextFor(config), createdAt: ts(now), updatedAt: ts(now),
    });
    state.schedules.set(row.id, row);
    state.scheduleRequests.set(key, row.id);
    return { scheduledRun: scheduleOut(row, user) };
  },
  getScheduledRun(request, context) {
    const user = caller(context).user;
    return { scheduledRun: scheduleOut(ownedSchedule(request.scheduledRunId, user), user) };
  },
  listScheduledRuns(request, context) {
    const user = caller(context).user;
    const rows = [...state.schedules.values()]
      .filter((row) => visibleTo(row.creator, user) && !row.deletedAt)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const result = page(rows, (row) => row.id, request.page, 50);
    return { scheduledRuns: result.rows.map((row) => scheduleOut(row, user)), page: { nextPageToken: result.nextPageToken } };
  },
  updateScheduledRun(request, context) {
    const user = caller(context).user;
    const row = ownedSchedule(request.scheduledRunId, user);
    const config = normalizeConfig(request.config);
    if (row.deletedAt) throw new ConnectError(`ScheduledRun ${row.id} was deleted`, Code.FailedPrecondition);
    if (row.etag !== request.etag) throw new ConnectError(`ScheduledRun ${row.id} changed; reload before updating`, Code.Aborted);
    const previous = row.config!;
    row.config = config;
    row.etag = crypto.randomUUID();
    row.updatedAt = ts(Date.now());
    if (config.schedule !== previous.schedule || config.timeZone !== previous.timeZone || config.paused !== previous.paused) {
      row.nextExecutionTime = nextFor(config);
    }
    return { scheduledRun: scheduleOut(row, user) };
  },
  deleteScheduledRun(request, context) {
    const user = caller(context).user;
    const row = ownedSchedule(request.scheduledRunId, user);
    if (!row.deletedAt) {
      row.deletedAt = ts(Date.now());
      row.updatedAt = row.deletedAt;
      row.etag = crypto.randomUUID();
      row.nextExecutionTime = undefined;
    }
    return { scheduledRun: scheduleOut(row, user) };
  },
  triggerScheduledRun(request, context) {
    const user = caller(context).user;
    const row = ownedSchedule(request.scheduledRunId, user);
    if (!request.requestId) throw invalid("request_id is required");
    const key = `${row.id}\u0000${request.requestId}`;
    const prior = state.triggerRequests.get(key);
    if (prior) return { execution: executionOut(state.executions.get(prior)!, user) };
    if (row.deletedAt) throw new ConnectError(`ScheduledRun ${row.id} was deleted`, Code.FailedPrecondition);

    const agent = state.agents.get(refKey(row.agent!.namespace, row.agent!.name));
    const now = Date.now();
    const execution = create(ScheduledRunExecutionSchema, {
      id: uuidv7(now), scheduledRunId: row.id, creator: row.creator === SEEDED ? user : row.creator,
      trigger: { case: "manualRequestId", value: request.requestId },
      prompt: row.config!.prompt, createdAt: ts(now),
      deadline: ts(now + Number(row.config!.executionTimeout?.seconds ?? 900n) * 1000),
      state: ScheduledRunExecutionState.PENDING,
    });
    if (!agent || !(agent.status as Json | undefined)?.latestSuccessfulRevision) {
      execution.state = ScheduledRunExecutionState.FAILED;
      execution.failureReason = agent ? `no ready prepared revision for ${agent.metadata.name}` : "Agent does not exist";
      execution.completedAt = ts(now);
    } else {
      // Like the controller: the run is answered PENDING with no session; the dispatcher picks it up a
      // moment later (RUNNING, with its session), and the agent finishes after a while.
      setTimeout(() => {
        const live = state.executions.get(execution.id);
        if (!live || live.state !== ScheduledRunExecutionState.PENDING) return;
        const session = createSessionRow(agent, live.creator, row.config!.name.slice(0, 200));
        live.sessionId = session.id;
        live.taskId = seedConversation(session, row.config!.prompt, Date.now(), 400);
        live.state = ScheduledRunExecutionState.RUNNING;
      }, 300);
      setTimeout(() => {
        const live = state.executions.get(execution.id);
        if (!live || live.state !== ScheduledRunExecutionState.RUNNING) return;
        live.state = ScheduledRunExecutionState.SUCCEEDED;
        live.completedAt = ts(Date.now());
      }, 1500);
    }
    state.executions.set(execution.id, execution);
    state.triggerRequests.set(key, execution.id);
    return { execution: executionOut(execution, user) };
  },
  getScheduledRunExecution(request, context) {
    const user = caller(context).user;
    if (!isUuid(request.executionId)) throw invalid("execution_id must be a UUID");
    const row = state.executions.get(request.executionId);
    if (!row || !visibleTo(row.creator, user)) throw notFound("Scheduled run");
    return { execution: executionOut(row, user) };
  },
  listScheduledRunExecutions(request, context) {
    const user = caller(context).user;
    const schedule = ownedSchedule(request.scheduledRunId, user);
    // Newest first, as the executions page reads them.
    const rows = [...state.executions.values()]
      .filter((row) => row.scheduledRunId === schedule.id && visibleTo(row.creator, user))
      .sort((a, b) => (a.id < b.id ? 1 : -1));
    const limit = request.page?.limit || 50;
    const after = request.page?.pageToken ? Buffer.from(request.page.pageToken, "base64url").toString("utf8") : "";
    const from = after ? rows.findIndex((row) => row.id < after) : 0;
    const start = from === -1 ? rows.length : from;
    const slice = rows.slice(start, start + limit);
    const more = start + limit < rows.length;
    return {
      executions: slice.map((row) => executionOut(row, user)),
      page: { nextPageToken: more ? Buffer.from(slice[slice.length - 1].id).toString("base64url") : "" },
    };
  },
};

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export const toolService: Partial<ServiceImpl<typeof ToolService>> = {
  listTools(_request, context) {
    caller(context);
    const tools = [...state.toolServers.values()].flatMap((server) =>
      server.discoveredTools.map((tool) => ({
        resource: structured("Tool", {
          id: tool.name, server_name: server.ref, group_kind: server.groupKind,
          created_at: "2026-10-01T09:00:00Z", updated_at: "2026-10-01T09:00:00Z", description: tool.description,
        }, "kagent.api/v1"),
      })),
    );
    return { tools };
  },
  listToolServers(_request, context) {
    caller(context);
    return {
      toolServers: [...state.toolServers.values()]
        .sort((a, b) => a.ref.localeCompare(b.ref))
        .map((s) => ({ ref: s.ref, groupKind: s.groupKind, discoveredTools: s.discoveredTools })),
    };
  },
  createToolServer(request, context) {
    caller(context);
    if (request.type !== "RemoteMCPServer") throw invalid("Invalid tool server type");
    if (!request.ref?.name) throw invalid("ToolServer name is required");
    const namespace = request.ref.namespace || "kagent";
    const name = request.ref.name;
    const value = valueOf(request.resource, "ToolServer");
    if (value.metadata?.name && value.metadata.name !== name) throw invalid("ToolServer reference does not match resource metadata");
    if (state.toolServers.has(refKey(namespace, name))) throw new ConnectError(`remotemcpservers.kagent.dev "${name}" already exists`, Code.AlreadyExists);
    const spec = (value.spec ?? {}) as Json;
    if (typeof spec.url !== "string" || !spec.url) throw invalid("Invalid ToolServer resource: spec.url is required");
    const prefix = name.replace(/[^a-z0-9]+/g, "_");
    const row = remoteMcpServer(namespace, name, spec.url, String(spec.description ?? ""), [
      { name: `${prefix}_search`, description: `Search ${name}.` },
      { name: `${prefix}_fetch`, description: `Fetch a document from ${name}.` },
    ]);
    row.resource.spec = { ...spec };
    row.resource.metadata = { ...row.resource.metadata, ...(value.metadata ?? {}), name, namespace, creationTimestamp: new Date().toISOString(), resourceVersion: nextResourceVersion() };
    state.toolServers.set(row.ref, row);
    // The RPC answers with the created resource, before the controller has reconciled it.
    const { status: _status, ...created } = row.resource;
    void _status;
    return { resource: structured("RemoteMCPServer", created) };
  },
  deleteToolServer(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "ToolServer");
    if (!state.toolServers.delete(refKey(ref.namespace, ref.name))) throw notFound(`ToolServer ${ref.namespace}/${ref.name}`);
    return {};
  },
  listToolServerTypes(_request, context) {
    caller(context);
    return { types: ["RemoteMCPServer"] };
  },
};

// ---------------------------------------------------------------------------
// Egress policies
// ---------------------------------------------------------------------------

const egressMessage = (p: K8sObject) => ({
  ref: { namespace: p.metadata.namespace, name: p.metadata.name },
  resource: structured("EgressPolicy", p),
});

/** The CRD's patterns and reserved names for a credential provider. */
function admitProvider(path: string, { name, path: credential }: Json) {
  if (typeof name !== "string" || name.length > 253 || !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/.test(name)) {
    throw invalid(`${path}.name: Invalid value`);
  }
  if (name === "k8s.io" || name === "kagent.dev" || name.endsWith(".kagent.dev")) throw invalid(`${path}.name: this credential provider name is reserved`);
  if (typeof credential !== "string" || credential.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(credential)) {
    throw invalid(`${path}.path: Invalid value`);
  }
}

const PASSTHROUGH_HOST = /^(\*\.([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+|([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)*)[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
const isSet = (list: unknown, max: number, valid: (v: unknown) => boolean): list is unknown[] =>
  Array.isArray(list) && list.length >= 1 && list.length <= max && new Set(list).size === list.length && list.every(valid);

/** The CRD's rules (go/api/v1alpha3/egresspolicy_types.go). An empty list is left out, as kagent stores it. */
function admitEgress(ref: { namespace: string; name: string }, value: K8sObject): Json {
  const spec = (value.spec ?? {}) as Json;
  const destinations = (spec.destinations ?? []) as Json[];
  const tlsPassthrough = (spec.tlsPassthrough ?? []) as { hostnames?: unknown; ports?: { numbers?: unknown } }[];
  const refuse = (why: string) => invalid(`EgressPolicy.api.kagent.dev "${ref.name}" is invalid: spec${why}`);
  if (!Array.isArray(destinations)) throw refuse(".destinations: Invalid value");
  if (!Array.isArray(tlsPassthrough)) throw refuse(".tlsPassthrough: Invalid value");
  let grants = destinations.length;
  for (const [i, t] of tlsPassthrough.entries()) {
    const numbers = t.ports?.numbers;
    if (!isSet(t.hostnames, 64, (h) => typeof h === "string" && h.length <= 253 && PASSTHROUGH_HOST.test(h))) throw refuse(`.tlsPassthrough[${i}].hostnames: Invalid value`);
    if (!isSet(numbers, 16, (n) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535)) throw refuse(`.tlsPassthrough[${i}].ports.numbers: Invalid value`);
    grants += t.hostnames.length * numbers.length;
  }
  if (grants === 0) throw refuse(": Invalid value: requires a destination or a tlsPassthrough entry");
  if (grants > 64) throw refuse(": Invalid value: grants at most 64 destinations, counting each tlsPassthrough hostname and port");
  for (const [i, d] of destinations.entries()) {
    if (typeof d.origin !== "string" || !/^https?:\/\//.test(d.origin)) {
      throw invalid(`EgressPolicy.api.kagent.dev "${ref.name}" is invalid: spec.destinations[${i}].origin: must be an http(s) origin`);
    }
    const rules = ((d.rules as Json[] | undefined) ?? []).map((r, j) => [`rules[${j}]`, r] as const);
    for (const [at, r] of d.authentication ? [...rules, ["authentication", d.authentication as Json] as const] : rules) {
      const path = `EgressPolicy.api.kagent.dev "${ref.name}" is invalid: spec.destinations[${i}].${at}`;
      const sources = [r.secretKeyRef, r.actorJwt, r.credentialProvider].filter((s) => s !== undefined).length;
      if (typeof r.header !== "string" || !r.header || sources !== 1) {
        throw invalid(`${path}: exactly one of the fields in [secretKeyRef actorJwt credentialProvider] must be set, and a header`);
      }
      if (r.credentialProvider) admitProvider(`${path}.credentialProvider`, r.credentialProvider as Json);
    }
  }
  return { ...(destinations.length ? { destinations } : {}), ...(tlsPassthrough.length ? { tlsPassthrough: tlsPassthrough as unknown as Json[] } : {}) };
}

export const egressPolicyService: Partial<ServiceImpl<typeof EgressPolicyService>> = {
  listEgressPolicies(request, context) {
    caller(context);
    const rows = [...state.egressPolicies.values()]
      .filter((p) => !request.namespace || p.metadata.namespace === request.namespace)
      .sort((a, b) => refKey(a.metadata.namespace, a.metadata.name).localeCompare(refKey(b.metadata.namespace, b.metadata.name)));
    return { egressPolicies: rows.map(egressMessage) };
  },
  getEgressPolicy(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "EgressPolicy");
    const found = state.egressPolicies.get(refKey(ref.namespace, ref.name));
    if (!found) throw notFound(`EgressPolicy ${ref.namespace}/${ref.name}`);
    return { egressPolicy: egressMessage(found) };
  },
  createEgressPolicy(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "EgressPolicy");
    if (state.egressPolicies.has(refKey(ref.namespace, ref.name))) throw new ConnectError(`EgressPolicy ${ref.namespace}/${ref.name} already exists`, Code.AlreadyExists);
    const value = valueOf(request.resource, "EgressPolicy");
    const policy: K8sObject = {
      apiVersion: KAGENT_API_VERSION, kind: "EgressPolicy",
      metadata: { labels: value.metadata?.labels, name: ref.name, namespace: ref.namespace, generation: 1, resourceVersion: nextResourceVersion(), creationTimestamp: new Date().toISOString() },
      spec: admitEgress(ref, value),
    };
    const stored = json(policy) as unknown as K8sObject;
    state.egressPolicies.set(refKey(ref.namespace, ref.name), stored);
    return { egressPolicy: egressMessage(stored) };
  },
  updateEgressPolicy(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "EgressPolicy");
    const previous = state.egressPolicies.get(refKey(ref.namespace, ref.name));
    if (!previous) throw notFound(`EgressPolicy ${ref.namespace}/${ref.name}`);
    const value = valueOf(request.resource, "EgressPolicy");
    const sent = value.metadata?.resourceVersion;
    if (sent && sent !== previous.metadata.resourceVersion) throw new ConnectError("EgressPolicy was modified; reload and retry", Code.Aborted);
    const updated: K8sObject = {
      ...previous,
      metadata: { ...previous.metadata, labels: value.metadata?.labels, generation: (previous.metadata.generation ?? 1) + 1, resourceVersion: nextResourceVersion() },
      spec: admitEgress(ref, value),
    };
    const stored = json(updated) as unknown as K8sObject;
    state.egressPolicies.set(refKey(ref.namespace, ref.name), stored);
    return { egressPolicy: egressMessage(stored) };
  },
  deleteEgressPolicy(request, context) {
    caller(context);
    const ref = requireRef(request.ref, "EgressPolicy");
    if (!state.egressPolicies.delete(refKey(ref.namespace, ref.name))) throw notFound(`EgressPolicy ${ref.namespace}/${ref.name}`);
    return {};
  },
};
