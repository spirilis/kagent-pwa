/**
 * Self-test for a running fake controller.
 *
 *   FAKE_URL=http://127.0.0.1:18083 npm run fake:selftest
 *
 * Talks gRPC-Web over HTTP/1.1 exactly as the kagent-pwa proxy does, and exits
 * non-zero on the first failed check.
 */
import { toJson, type JsonObject } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { ErrorInfoSchema } from "../../src/gen/google/rpc/error_details_pb";
import { Code, ConnectError, createClient, type Client } from "@connectrpc/connect";
import type { DescService } from "@bufbuild/protobuf";
import { createGrpcWebTransport } from "@connectrpc/connect-node";
import { A2AService, Role, TaskState, type StreamResponse, type Task } from "../../src/gen/a2a_pb";
import { SystemService } from "../../src/gen/kagent/api/v1/system_pb";
import { AgentService } from "../../src/gen/kagent/api/v1/agents_pb";
import { SessionService } from "../../src/gen/kagent/api/v1/sessions_pb";
import { ScheduledRunExecutionState, ScheduledRunService } from "../../src/gen/kagent/api/v1/scheduled_runs_pb";
import { ToolService } from "../../src/gen/kagent/api/v1/tools_pb";
import { EgressPolicyService } from "../../src/gen/kagent/api/v1/egress_policies_pb";
import { AgentTemplateService } from "../../src/gen/kagent/api/v1/agent_templates_pb";

const FAKE_URL = (process.env.FAKE_URL ?? "http://127.0.0.1:18083").replace(/\/$/, "");
const HITL = "https://kagent.dev/extensions/hitl/v1";
const POSITION = "kagent.dev/a2a/timeline-position";
const transport = createGrpcWebTransport({ baseUrl: `${FAKE_URL}/api`, httpVersion: "1.1" });
const client = <S extends DescService>(service: S): Client<S> => createClient(service, transport);

const alice = { headers: { "x-user-id": "alice@example.com", "A2A-Extensions": HITL } };
const bob = { headers: { "x-user-id": "bob@example.com" } };
const jwt = (claims: object) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

let passed = 0;
function check(condition: unknown, what: string): void {
  if (!condition) throw new Error(`FAIL: ${what}`);
  passed += 1;
  console.log(`  ok  ${what}`);
}
async function expectCode(promise: Promise<unknown>, code: Code, what: string): Promise<ConnectError> {
  try {
    await promise;
  } catch (error) {
    const e = ConnectError.from(error);
    check(e.code === code, `${what} -> ${Code[e.code]}`);
    return e;
  }
  throw new Error(`FAIL: ${what} unexpectedly succeeded`);
}

function kind(f: StreamResponse): string {
  const p = f.payload;
  switch (p.case) {
    case "task": return `task(${TaskState[p.value.status?.state ?? 0]})`;
    case "statusUpdate": return `status(${TaskState[p.value.status?.state ?? 0]})`;
    case "artifactUpdate": {
      const part = p.value.artifact?.parts[0];
      const type = part?.metadata?.["kagent.dev/a2a/part-type"];
      if (type) return `artifact(${String(type)})`;
      return p.value.append ? "artifact(+text)" : p.value.lastChunk ? "artifact(final text)" : "artifact(text)";
    }
    case "message": return "message";
    default: return "?";
  }
}

async function stream(tenant: string, contextId: string, text: string, extra: { taskId?: string; metadata?: JsonObject } = {}) {
  const frames: StreamResponse[] = [];
  for await (const f of client(A2AService).sendStreamingMessage({
    tenant,
    message: {
      messageId: crypto.randomUUID(), role: Role.USER, contextId, taskId: extra.taskId ?? "",
      parts: [{ content: { case: "text", value: text } }],
      metadata: extra.metadata, extensions: extra.metadata ? [HITL] : [],
    },
  }, alice)) frames.push(f);
  const last = frames.at(-1)!;
  if (last.payload.case !== "task") throw new Error("FAIL: stream did not end with a task frame");
  return { frames, kinds: frames.map(kind), task: last.payload.value as Task };
}

function allPositioned(task: Task): boolean {
  return [...task.history, ...(task.status?.message ? [task.status.message] : []), ...task.artifacts]
    .every((entry) => typeof entry.metadata?.[POSITION] === "string");
}

async function main(): Promise<void> {
  await fetch(`${FAKE_URL}/fake/reset`, { method: "POST" });
  console.log(`fake controller at ${FAKE_URL}`);

  console.log("identity");
  const version = await client(SystemService).getVersion({});
  check(version.kagentVersion === "fake-controller", "GetVersion without identity");
  await expectCode(client(AgentService).listAgents({}), Code.Unauthenticated, "ListAgents without identity");
  const agents = await client(AgentService).listAgents({}, alice);
  check(agents.agents.length >= 4, `ListAgents with x-user-id (${agents.agents.map((a) => a.ref?.name).join(", ")})`);
  const seen = (await (await fetch(`${FAKE_URL}/fake/last-identity`)).json()) as { xUserId: string; method: string };
  check(seen.xUserId === "alice@example.com" && seen.method.endsWith("/ListAgents"), "/fake/last-identity records x-user-id");
  const me = await client(SystemService).getCurrentUser({}, { headers: { authorization: `Bearer ${jwt({ iss: "kagent-pwa", sub: "u-1", email: "carol@example.com", groups: ["ops"] })}` } });
  check(me.claims?.email === "carol@example.com", "GetCurrentUser with a Bearer JWT reports its claims");
  const ready = agents.agents.filter((a) => (a.resource?.value?.status as { latestSuccessfulRevision?: string })?.latestSuccessfulRevision);
  check(ready.length === agents.agents.length - 1, "exactly one agent is not ready");
  check((await client(AgentTemplateService).listAgentTemplates({}, alice)).agentTemplates.length >= 3, "ListAgentTemplates");
  check((await client(ToolService).listToolServers({}, alice)).toolServers.length === 3, "ListToolServers");
  check((await client(EgressPolicyService).listEgressPolicies({ namespace: "kagent" }, alice)).egressPolicies.length === 4, "ListEgressPolicies(kagent)");

  console.log("creating and deleting");
  const object = (kind: string, name: string, spec: JsonObject) =>
    ({ ref: { namespace: "kagent", name }, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind, value: { metadata: { name, namespace: "kagent" }, spec } } });
  const tplSpec = { modelConfig: { name: "m" }, skills: [{ name: "s", source: { git: { url: "https://x", commit: "a".repeat(40) } } }] };
  await client(AgentTemplateService).createAgentTemplate(object("AgentTemplate", "t1", tplSpec), alice);
  await expectCode(client(AgentTemplateService).createAgentTemplate(object("AgentTemplate", "t1", tplSpec), alice), Code.AlreadyExists, "a template name already taken");
  await expectCode(client(AgentTemplateService).createAgentTemplate(object("AgentTemplate", "t2", {}), alice), Code.InvalidArgument, "a template without a model");
  await expectCode(client(AgentTemplateService).createAgentTemplate(object("AgentTemplate", "t2", { ...tplSpec, plugins: [{ source: { oci: "x:latest" }, skills: ["p"] }] }), alice), Code.InvalidArgument, "a plugin not pinned to a digest");
  await expectCode(client(AgentTemplateService).createAgentTemplate(object("AgentTemplate", "t2", { ...tplSpec, plugins: [{ source: { oci: `x@sha256:${"a".repeat(64)}` }, skills: ["s"] }] }), alice), Code.InvalidArgument, "a skill named twice");
  const agentSpec = { template: { ref: { name: "t1" } }, harnessRef: { name: "k8s-agent" } };
  await client(AgentService).createAgent(object("Agent", "a1", agentSpec), alice);
  await expectCode(client(AgentService).createAgent(object("Agent", "a1", agentSpec), alice), Code.AlreadyExists, "an agent name already taken");
  await expectCode(client(AgentService).createAgent(object("Agent", "A2", agentSpec), alice), Code.InvalidArgument, "a bad agent name");
  await expectCode(client(AgentService).createAgent(object("Agent", "a2", { ...agentSpec, harnessRef: {} }), alice), Code.InvalidArgument, "an agent without a harness");
  await expectCode(client(AgentService).createAgent(object("Agent", "a2", { ...agentSpec, template: { ...agentSpec.template, inline: tplSpec } }), alice), Code.InvalidArgument, "both a template and an inline one");
  await client(AgentService).deleteAgent({ ref: { namespace: "kagent", name: "a1" } }, alice);
  await expectCode(client(AgentService).getAgent({ ref: { namespace: "kagent", name: "a1" } }, alice), Code.NotFound, "a deleted agent");
  await client(AgentTemplateService).deleteAgentTemplate({ ref: { namespace: "kagent", name: "t1" } }, alice);
  await expectCode(client(AgentTemplateService).getAgentTemplate({ ref: { namespace: "kagent", name: "t1" } }, alice), Code.NotFound, "a deleted template");

  console.log("session + streaming turn");
  const tenant = "kagent/k8s-agent";
  const session = (await client(SessionService).createSession({ agent: { namespace: "kagent", name: "k8s-agent" }, requestId: crypto.randomUUID(), name: "" }, alice)).session!;
  check(session.id && session.contextId === session.id, `CreateSession ${session.id}`);
  const turn = await stream(tenant, session.id, "Are my pods healthy?");
  console.log(`      events: ${turn.kinds.join(" → ")}`);
  check(turn.kinds[0] === "task(SUBMITTED)" && turn.kinds[1] === "status(WORKING)", "opens with task SUBMITTED then WORKING");
  check(turn.kinds.includes("artifact(function_call)") && turn.kinds.includes("artifact(function_response)"), "tool call + result artifacts");
  check(turn.kinds.filter((k) => k === "artifact(+text)").length >= 4, "answer streamed in append chunks");
  check(turn.kinds.at(-2) === "artifact(final text)" && turn.task.status?.state === TaskState.COMPLETED, "final full artifact, then task COMPLETED");
  const call = turn.frames.find((f) => kind(f) === "artifact(function_call)")!;
  const data = call.payload.case === "artifactUpdate" && call.payload.value.artifact!.parts[0].content;
  check(data && data.case === "data" && typeof (toJson(ValueSchema, data.value) as { name?: string }).name === "string", "function_call data is a Value {id,name,args}");

  const listed = await client(A2AService).listTasks({ tenant, contextId: session.id, includeArtifacts: true }, alice);
  const stored = listed.tasks[0];
  check(listed.tasks.length === 1 && stored.history.length === 1 && stored.artifacts.length === 3, "ListTasks: 1 task, 1 history message, 3 artifacts");
  const answer = stored.artifacts[2].parts;
  check(answer.length === 1 && answer[0].content.case === "text", "stored answer is one full text part");
  check(allPositioned(stored), "every stored entry carries a timeline position");
  const noArtifacts = await client(A2AService).listTasks({ tenant, contextId: session.id }, alice);
  check(noArtifacts.tasks[0].artifacts.length === 0, "ListTasks without includeArtifacts omits them");

  console.log("HITL approval");
  const parked = await stream(tenant, session.id, "Please approve deleting the flaky pod");
  console.log(`      events: ${parked.kinds.join(" → ")}`);
  const request = parked.task.status?.message;
  const payload = request?.metadata?.[HITL] as { type?: string; tools?: { id: string; name: string }[] } | undefined;
  check(parked.task.status?.state === TaskState.INPUT_REQUIRED && payload?.type === "tool_approval_request" && request?.extensions.includes(HITL), "parks INPUT_REQUIRED with tool_approval_request");
  const blocked = await expectCode(stream(tenant, session.id, "hello?"), Code.FailedPrecondition, "a new message while parked is refused");
  check(blocked.findDetails(ErrorInfoSchema)[0]?.metadata.reason === "KAGENT_TURN_ACTIVE", "refusal carries ErrorInfo reason KAGENT_TURN_ACTIVE");
  const resumed = await stream(tenant, session.id, "Approved: k8s_delete_pod", {
    taskId: parked.task.id,
    metadata: { [HITL]: { type: "tool_approval_response", approvals: [{ id: payload!.tools![0].id, approved: true }] } },
  });
  console.log(`      events: ${resumed.kinds.join(" → ")}`);
  check(resumed.task.status?.state === TaskState.COMPLETED && resumed.task.id === parked.task.id, "approval resumes the same task to COMPLETED");
  const replay = (await client(A2AService).listTasks({ tenant, contextId: session.id, includeArtifacts: true }, alice)).tasks[1];
  const types = replay.history.map((m) => (m.metadata?.[HITL] as { type?: string } | undefined)?.type ?? Role[m.role]);
  check(types.join(",") === "USER,tool_approval_request,tool_approval_response", `history replays request then decision (${types.join(",")})`);
  check(allPositioned(replay), "HITL task fully positioned");

  console.log("HITL ask_user");
  const asked = await stream(tenant, session.id, "Ask me which namespace to check");
  const ask = asked.task.status?.message?.metadata?.[HITL] as { type?: string; id?: string; questions?: { choices: string[] }[] };
  check(ask?.type === "ask_user_request" && ask.id && ask.questions?.[0].choices.length === 3, "parks with ask_user_request + choices");
  const answered = await stream(tenant, session.id, "kagent", {
    taskId: asked.task.id,
    metadata: { [HITL]: { type: "ask_user_response", id: ask.id!, answers: [{ answer: ["kagent"] }] } },
  });
  check(answered.task.status?.state === TaskState.COMPLETED, "answer resumes to COMPLETED");

  console.log("HITL sign-in link (URL elicitation)");
  for (const action of ["accept", "decline"] as const) {
    const link = await stream(tenant, session.id, "Sign in and list the repos");
    const req = link.task.status?.message?.metadata?.[HITL] as { type?: string; id?: string; server?: string; url?: string } | undefined;
    check(link.task.status?.state === TaskState.INPUT_REQUIRED && req?.type === "url_elicitation_request" && req.id && req.server === "github-mcp" &&
      req.url?.startsWith("https://"), "parks with url_elicitation_request (server, https url)");
    await expectCode(stream(tenant, session.id, "done", { taskId: link.task.id, metadata: { [HITL]: { type: "url_elicitation_response", id: "other", action } } }),
      Code.InvalidArgument, "a response to another request is refused");
    const back = await stream(tenant, session.id, action === "accept" ? "Finished at the link" : "Did not complete the link", {
      taskId: link.task.id, metadata: { [HITL]: { type: "url_elicitation_response", id: req!.id!, action } },
    });
    const said = back.task.artifacts.at(-1)?.parts[0]?.content;
    check(back.task.status?.state === TaskState.COMPLETED && said?.case === "text" && said.value.startsWith(action === "accept" ? "Signed in" : "Okay, without"),
      `${action} resumes the same task to COMPLETED`);
  }
  const linked = await stream(tenant, session.id, "Sign in, I approve");
  const linkedTools = (linked.task.status?.message?.metadata?.[HITL] as { type?: string; tools?: { id: string; url_elicitation?: { url?: string } }[] } | undefined);
  check(linked.task.status?.state === TaskState.INPUT_REQUIRED && linkedTools?.type === "tool_approval_request" && linkedTools.tools?.[0].url_elicitation?.url?.startsWith("https://"),
    "with approve, the link rides on a tool approval");
  const linkedDone = await stream(tenant, session.id, "Approved", {
    taskId: linked.task.id, metadata: { [HITL]: { type: "tool_approval_response", approvals: [{ id: linkedTools!.tools![0].id, approved: true }] } },
  });
  check(linkedDone.task.status?.state === TaskState.COMPLETED, "approving it resumes to COMPLETED");

  console.log("a send that fails before it is accepted");
  const tasksBefore = (await client(A2AService).listTasks({ tenant, contextId: session.id }, alice)).tasks.length;
  const onceId = crypto.randomUUID();
  const once = () => client(A2AService).sendStreamingMessage({ tenant, message: {
    messageId: onceId, role: Role.USER, contextId: session.id, parts: [{ content: { case: "text", value: "Hello, refuse this once" } }],
  } }, alice);
  await expectCode((async () => { for await (const _ of once()) void _; })(), Code.Internal, "the first send is refused before any frame");
  check((await client(A2AService).listTasks({ tenant, contextId: session.id }, alice)).tasks.length === tasksBefore, "and leaves no task");
  const again: StreamResponse[] = [];
  for await (const f of once()) again.push(f);
  check((again.at(-1)?.payload.value as Task | undefined)?.status?.state === TaskState.COMPLETED &&
    (await client(A2AService).listTasks({ tenant, contextId: session.id }, alice)).tasks.length === tasksBefore + 1, "the same message id goes through the second time, once");

  console.log("a message id used again");
  const landed = again.at(-1)!.payload.value as Task;
  const count = async () => (await client(A2AService).listTasks({ tenant, contextId: session.id }, alice)).tasks.length;
  const replayed: StreamResponse[] = [];
  for await (const f of once()) replayed.push(f);
  check(replayed.length === 1 && (replayed[0].payload.value as Task).id === landed.id && await count() === tasksBefore + 1,
    "an identical resend of a message that landed answers with its own task and runs nothing");
  const reused = await expectCode(client(A2AService).sendMessage({ tenant, message: {
    messageId: onceId, role: Role.USER, contextId: session.id, parts: [{ content: { case: "text", value: "Something else" } }],
  } }, alice), Code.InvalidArgument, "other text under the same message id is refused");
  check(reused.findDetails(ErrorInfoSchema)[0]?.reason === "INVALID_REQUEST" && await count() === tasksBefore + 1, "as INVALID_REQUEST, and leaves no task");

  console.log("HITL rejection, cancel, subscribe, no-extension");
  const parked2 = await stream(tenant, session.id, "approve a restart");
  const tools2 = (parked2.task.status?.message?.metadata?.[HITL] as { tools: { id: string }[] }).tools;
  const rejected = await stream(tenant, session.id, "Rejected: k8s_delete_pod", {
    taskId: parked2.task.id,
    metadata: { [HITL]: { type: "tool_approval_response", approvals: [{ id: tools2[0].id, approved: false }] } },
  });
  const rejectedResult = rejected.task.artifacts.find((a) => a.parts[0].metadata?.["kagent.dev/a2a/part-type"] === "function_response" && JSON.stringify(a.parts[0].content.case === "data" ? toJson(ValueSchema, a.parts[0].content.value) : null).includes("call is rejected"));
  check(rejected.task.status?.state === TaskState.COMPLETED && rejectedResult, "rejection completes with a rejected tool result");
  console.log("HITL two calls, one decision each, with a reason");
  const parkedTwo = await stream(tenant, session.id, "approve both changes");
  const two = (parkedTwo.task.status?.message?.metadata?.[HITL] as { tools: { id: string; name: string }[] }).tools;
  check(parkedTwo.task.status?.state === TaskState.INPUT_REQUIRED && two.length === 2 && two[0].id !== two[1].id && two[1].name === "k8s_scale",
    "a pause can ask for two calls, each with its own id");
  const answerTwo = (approvals: { id: string; approved: boolean; rejection_reason?: string }[]) => stream(tenant, session.id, "decisions", {
    taskId: parkedTwo.task.id, metadata: { [HITL]: { type: "tool_approval_response", approvals } },
  });
  await expectCode(answerTwo([{ id: two[0].id, approved: true }]), Code.InvalidArgument, "a response that leaves a call undecided is refused");
  await expectCode(answerTwo([{ id: two[0].id, approved: true }, { id: two[0].id, approved: false }]), Code.InvalidArgument, "a call decided twice is refused");
  await expectCode(answerTwo([{ id: two[0].id, approved: true, rejection_reason: "no" }, { id: two[1].id, approved: false }]), Code.InvalidArgument,
    "a reason on an approved call is refused");
  const mixed = await answerTwo([{ id: two[0].id, approved: true }, { id: two[1].id, approved: false, rejection_reason: "three is too many" }]);
  const results = mixed.task.artifacts.filter((a) => a.parts[0].metadata?.["kagent.dev/a2a/part-type"] === "function_response")
    .map((a) => JSON.stringify(a.parts[0].content.case === "data" ? toJson(ValueSchema, a.parts[0].content.value) : null));
  check(mixed.task.status?.state === TaskState.COMPLETED && mixed.task.id === parkedTwo.task.id &&
    results.some((r) => r.includes("k8s_delete_pod done")) && results.some((r) => r.includes('k8s_scale\\" call is rejected Reason: three is too many')),
    "after the refusals the pause still takes a full response: one call runs, the other is rejected with its reason");

  const parked3 = await stream(tenant, session.id, "approve it");
  const canceled = await client(A2AService).cancelTask({ tenant, id: parked3.task.id }, alice);
  check(canceled.status?.state === TaskState.CANCELED, "CancelTask on a parked task");
  const bare: StreamResponse[] = [];
  for await (const f of client(A2AService).sendStreamingMessage({ tenant, message: { messageId: crypto.randomUUID(), role: Role.USER, contextId: session.id, parts: [{ content: { case: "text", value: "approve without the header" } }] } }, { headers: { "x-user-id": "alice@example.com" } })) bare.push(f);
  const bareTask = (bare.at(-1)!.payload.value as Task);
  check(bareTask.status?.state === TaskState.INPUT_REQUIRED && !bareTask.status.message?.metadata?.[HITL] && bareTask.status.message?.extensions.length === 0, "without A2A-Extensions the pause carries prose only");
  await client(A2AService).cancelTask({ tenant, id: bareTask.id }, alice);
  const live = client(A2AService).sendStreamingMessage({ tenant, message: { messageId: crypto.randomUUID(), role: Role.USER, contextId: session.id, parts: [{ content: { case: "text", value: "status please" } }] } }, alice);
  const first = await live[Symbol.asyncIterator]().next();
  const liveTaskId = (first.value as StreamResponse).payload.value as Task;
  const watched: string[] = [];
  for await (const f of client(A2AService).subscribeToTask({ tenant, id: liveTaskId.id }, alice)) watched.push(kind(f));
  check(watched[0].startsWith("task(") && watched.at(-1) === "task(COMPLETED)" && watched.includes("artifact(+text)"), `SubscribeToTask follows a running turn (${watched.length} frames)`);

  console.log("resource writes");
  const agentRef = { namespace: "kagent", name: "k8s-agent" };
  const agentValue = (await client(AgentService).getAgent({ ref: agentRef }, alice)).agent!.resource!.value!;
  const spec = { ...(agentValue.spec as JsonObject), egressPolicyRefs: [{ name: "github-api" }] };
  await client(AgentService).updateAgent({ ref: agentRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "Agent", value: { ...agentValue, spec } } }, alice);
  const reread = (await client(AgentService).getAgent({ ref: agentRef }, alice)).agent!.resource!.value!;
  const conditions = (reread.status as { conditions: { type: string; status: string }[] }).conditions;
  check(JSON.stringify((reread.spec as JsonObject).egressPolicyRefs) === '[{"name":"github-api"}]' && conditions.some((c) => c.type === "EgressPoliciesApplied" && c.status === "True"), "UpdateAgent persists egressPolicyRefs + EgressPoliciesApplied");
  await expectCode(client(AgentService).updateAgent({ ref: agentRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "Agent", value: { ...agentValue, spec: { ...spec, harnessRef: { name: "other" } } } } }, alice), Code.InvalidArgument, "UpdateAgent refuses a new harness (immutable)");
  const templateRef = { namespace: "kagent", name: "support-triage" };
  const template = (await client(AgentTemplateService).getAgentTemplate({ ref: templateRef }, alice)).agentTemplate!.resource!.value!;
  const tools = [{ mcp: { server: { kind: "RemoteMCPServer", name: "grafana-mcp" }, tools: ["grafana_query"], requireApproval: true } }];
  await client(AgentTemplateService).updateAgentTemplate({ ref: templateRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "AgentTemplate", value: { ...template, spec: { ...(template.spec as JsonObject), tools } } } }, alice);
  const template2 = (await client(AgentTemplateService).getAgentTemplate({ ref: templateRef }, alice)).agentTemplate!.resource!.value!;
  check(JSON.stringify((template2.spec as JsonObject).tools) === JSON.stringify(tools), "UpdateAgentTemplate persists tools[] with requireApproval");
  await expectCode(client(AgentTemplateService).updateAgentTemplate({ ref: templateRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "AgentTemplate", value: { ...template, spec: { ...(template.spec as JsonObject), systemPrompt: "x" } } } }, alice), Code.InvalidArgument, "UpdateAgentTemplate refuses systemPrompt beside systemPromptFrom");
  await client(ToolService).createToolServer({ type: "RemoteMCPServer", ref: { namespace: "kagent", name: "docs-mcp" }, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "RemoteMCPServer", value: { metadata: { name: "docs-mcp" }, spec: { url: "https://docs.example.com/mcp", description: "Docs" } } } }, alice);
  const docs = (await client(ToolService).listToolServers({}, alice)).toolServers.find((t) => t.ref === "kagent/docs-mcp");
  check(docs?.discoveredTools.length === 2, "CreateToolServer then ListToolServers shows 2 discovered tools");
  await client(ToolService).deleteToolServer({ ref: { namespace: "kagent", name: "docs-mcp" } }, alice);
  check(!(await client(ToolService).listToolServers({}, alice)).toolServers.some((t) => t.ref === "kagent/docs-mcp"), "DeleteToolServer");
  const egressRef = { namespace: "kagent", name: "slack-api" };
  const egressValue = { metadata: { name: "slack-api" }, spec: { destinations: [{ origin: "https://slack.com", rules: [{ header: "Authorization", prefix: "Bearer ", secretKeyRef: { name: "slack", key: "token" } }] }] } };
  const egress = (await client(EgressPolicyService).createEgressPolicy({ ref: egressRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "EgressPolicy", value: egressValue } }, alice)).egressPolicy!;
  const rv = (egress.resource!.value!.metadata as { resourceVersion: string }).resourceVersion;
  await expectCode(client(EgressPolicyService).updateEgressPolicy({ ref: egressRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "EgressPolicy", value: { ...egressValue, metadata: { name: "slack-api", resourceVersion: "1" } } } }, alice), Code.Aborted, "UpdateEgressPolicy with a stale resourceVersion");
  await client(EgressPolicyService).updateEgressPolicy({ ref: egressRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "EgressPolicy", value: { ...egressValue, metadata: { name: "slack-api", resourceVersion: rv } } } }, alice);
  for (const [what, credential] of [
    ["a reserved credential provider", { credentialProvider: { name: "k8s.io", path: "a/b" } }],
    ["a credential provider path leaving the namespace", { credentialProvider: { name: "vault.example.com", path: "../other/token" } }],
    ["a credential provider and a Secret", { credentialProvider: { name: "vault.example.com", path: "token" }, secretKeyRef: { name: "a", key: "b" } }],
  ] as const) {
    const value = { metadata: { name: "slack-api" }, spec: { destinations: [{ origin: "https://slack.com", rules: [{ header: "Authorization", ...credential }] }] } };
    await expectCode(client(EgressPolicyService).updateEgressPolicy({ ref: egressRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "EgressPolicy", value } }, alice), Code.InvalidArgument, `UpdateEgressPolicy with ${what}`);
  }
  const tls = (hosts: number) => [{ hostnames: Array.from({ length: hosts }, (_, i) => `h${i}.example.com`), ports: { numbers: [443] } }];
  const writeSpec = (spec: JsonObject) =>
    client(EgressPolicyService).updateEgressPolicy({ ref: egressRef, resource: { apiVersion: "api.kagent.dev/v1alpha3", kind: "EgressPolicy", value: { metadata: { name: "slack-api" }, spec } } }, alice);
  const tlsOnly = (await writeSpec({ destinations: [], tlsPassthrough: tls(64) })).egressPolicy!.resource!.value!;
  check(JSON.stringify(tlsOnly.spec) === JSON.stringify({ tlsPassthrough: tls(64) }), "UpdateEgressPolicy keeps tlsPassthrough and leaves out empty destinations");
  await expectCode(writeSpec({ destinations: [{ origin: "https://slack.com" }], tlsPassthrough: tls(64) }), Code.InvalidArgument, "UpdateEgressPolicy with 65 destinations, passthrough counted");
  await expectCode(writeSpec({ destinations: [] }), Code.InvalidArgument, "UpdateEgressPolicy that grants nothing");
  await expectCode(writeSpec({ tlsPassthrough: [{ hostnames: ["cache.example.com"], ports: { numbers: [] } }] }), Code.InvalidArgument, "UpdateEgressPolicy with a passthrough entry without ports");
  await client(EgressPolicyService).deleteEgressPolicy({ ref: egressRef }, alice);
  await expectCode(client(EgressPolicyService).getEgressPolicy({ ref: egressRef }, alice), Code.NotFound, "Egress create/update/delete round trip");

  console.log("sessions");
  const mine = await client(SessionService).listSessions({ agent: { namespace: "kagent", name: "k8s-agent" } }, alice);
  check(mine.sessions.some((s) => s.id === session.id), "ListSessions(agent) includes the new session");
  const bobs = await client(SessionService).listSessions({}, bob);
  check(!bobs.sessions.some((s) => s.id === session.id) && bobs.sessions.length >= 3, "another user does not see it, but sees demo sessions");
  const renamed = await client(SessionService).updateSessionName({ sessionId: session.id, name: "Renamed chat" }, alice);
  check(renamed.session?.name === "Renamed chat", "UpdateSessionName");

  console.log("update a chat to the agent's latest revision");
  await fetch(`${FAKE_URL}/fake/agents/kagent/k8s-agent`, { method: "POST" }); // edited elsewhere: a new revision
  const latest = ((await client(AgentService).getAgent({ ref: { namespace: "kagent", name: "k8s-agent" } }, alice)).agent!.resource!.value!.status as { latestSuccessfulRevision: string }).latestSuccessfulRevision;
  const stale = (await client(SessionService).getSession({ sessionId: session.id }, alice)).session!;
  check(stale.availableRevision === latest && stale.preparedRevision !== latest, `availableRevision names the agent's new revision (${stale.preparedRevision} → ${latest})`);
  const running = client(A2AService).sendStreamingMessage({ tenant, message: { messageId: crypto.randomUUID(), role: Role.USER, contextId: session.id, parts: [{ content: { case: "text", value: "status again" } }] } }, alice)[Symbol.asyncIterator]();
  await running.next();
  const busyErr = await expectCode(client(SessionService).upgradeSession({ sessionId: session.id }, alice), Code.FailedPrecondition, "UpgradeSession during a turn");
  check(busyErr.rawMessage === "session has a turn in progress", `  says why (${busyErr.rawMessage})`);
  while (!(await running.next()).done) { /* let the turn finish */ }
  const waiting = await stream(tenant, session.id, "approve once more");
  const waitErr = await expectCode(client(SessionService).upgradeSession({ sessionId: session.id }, alice), Code.FailedPrecondition, "UpgradeSession while a question waits");
  check(waitErr.rawMessage.includes("answer or cancel it first"), `  says why (${waitErr.rawMessage})`);
  await client(A2AService).cancelTask({ tenant, id: waiting.task.id }, alice);
  const upgraded = (await client(SessionService).upgradeSession({ sessionId: session.id }, alice)).session!;
  check(upgraded.preparedRevision === latest && upgraded.availableRevision === "", "UpgradeSession moves preparedRevision and clears availableRevision");
  const again2 = (await client(SessionService).upgradeSession({ sessionId: session.id }, alice)).session!;
  check(again2.preparedRevision === latest && again2.availableRevision === "", "UpgradeSession on a chat already up to date returns it unchanged");
  await expectCode(client(SessionService).upgradeSession({ sessionId: session.id }, bob), Code.NotFound, "UpgradeSession on another user's chat");

  console.log("scheduled runs");
  const schedules = await client(ScheduledRunService).listScheduledRuns({}, alice);
  check(schedules.scheduledRuns.length === 4, `ListScheduledRuns (${schedules.scheduledRuns.map((s) => s.config?.name).join(" | ")})`);
  const bobSchedules = await client(ScheduledRunService).listScheduledRuns({}, bob);
  check(bobSchedules.scheduledRuns.length === 4 && bobSchedules.scheduledRuns.every((s) => s.creator === "bob@example.com"), "seeded schedules stay visible to another user after alice read them");
  const schedule = schedules.scheduledRuns[0];
  const { execution } = await client(ScheduledRunService).triggerScheduledRun({ scheduledRunId: schedule.id, requestId: crypto.randomUUID() }, alice);
  check(!execution?.sessionId && execution?.state === ScheduledRunExecutionState.PENDING, "TriggerScheduledRun → PENDING, no session yet");
  let run = execution!;
  for (let i = 0; i < 30 && run.state !== ScheduledRunExecutionState.SUCCEEDED; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    run = (await client(ScheduledRunService).getScheduledRunExecution({ executionId: execution!.id }, alice)).execution!;
  }
  check(run.state === ScheduledRunExecutionState.SUCCEEDED && !!run.sessionId, "execution picks up a session and SUCCEEDS shortly after");
  const runTask = (await client(A2AService).listTasks({ tenant: `${schedule.agent!.namespace}/${schedule.agent!.name}`, contextId: run.sessionId, includeArtifacts: true }, alice)).tasks[0];
  const prompt = runTask.history[0].parts[0].content;
  check(runTask.status?.state === TaskState.COMPLETED && prompt.case === "text" && prompt.value === schedule.config!.prompt, "run session holds the prompt and a completed answer");
  await expectCode(
    client(ScheduledRunService).updateScheduledRun({ scheduledRunId: schedule.id, etag: "stale", config: { ...schedule.config!, name: "Renamed" } }, alice),
    Code.Aborted, "UpdateScheduledRun with a stale etag");
  const updated = await client(ScheduledRunService).updateScheduledRun({ scheduledRunId: schedule.id, etag: schedule.etag, config: { ...schedule.config!, name: "Renamed" } }, alice);
  check(updated.scheduledRun?.config?.name === "Renamed" && updated.scheduledRun.etag !== schedule.etag, "UpdateScheduledRun with the current etag");

  await client(SessionService).deleteSession({ sessionId: session.id }, alice);
  await expectCode(client(SessionService).getSession({ sessionId: session.id }, alice), Code.NotFound, "DeleteSession then GetSession");

  await fetch(`${FAKE_URL}/fake/reset`, { method: "POST" });
  console.log(`\nall ${passed} checks passed`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
