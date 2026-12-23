/**
 * lf.a2a.v1.A2AService, shaped like kagent's gateway in front of an ADK runtime.
 *
 * What a real turn looks like on the wire (go/core/internal/a2agateway and
 * go/adk/pkg/a2a/executor.go), which is what this reproduces:
 *
 *   task            SUBMITTED, history = [the user's message]
 *   statusUpdate    WORKING
 *   artifactUpdate  data part {id,name,args}      part-type function_call
 *   artifactUpdate  data part {id,name,response}  part-type function_response
 *   artifactUpdate  id=A "chunk"                  (first, append=false)
 *   artifactUpdate  id=A " chunk"                 append=true   (x N)
 *   artifactUpdate  id=A "<full text>"            append=false, lastChunk=true
 *   task            COMPLETED / INPUT_REQUIRED    the persisted task
 *
 * The last frame is a whole Task, not a statusUpdate: the gateway's `observe()`
 * swallows the runtime's quiescent status update and yields the stored task
 * instead. Every history message, status message and artifact carries
 * `kagent.dev/a2a/timeline-position`; status messages move into history when the
 * next status update arrives (a2a-go `applyShallowStatusUpdate`).
 *
 * A turn runs detached from the RPC that started it, so a client that
 * disconnects mid-stream still leaves a complete task for `ListTasks`.
 */
import { clone as pbClone, create, equals, fromJson, type JsonObject, type MessageInitShape } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from "@connectrpc/connect";
import {
  A2AService,
  ArtifactSchema,
  ListTasksResponseSchema,
  MessageSchema,
  PartSchema,
  Role,
  StreamResponseSchema,
  TaskSchema,
  TaskState,
  type Artifact,
  type Message,
  type Part,
  type StreamResponse,
  type Task,
  type TaskStatus,
} from "../../src/gen/a2a_pb";
import { ErrorInfoSchema } from "../../src/gen/google/rpc/error_details_pb";
import { caller } from "./identity";
import { NAMESPACE, TITLER_AGENT, refKey, state, visibleTo, type Json, type K8sObject, type SessionRow, type TaskRecord } from "./data";
import { encodePageToken, decodePageToken, isDnsLabel, isDnsSubdomain, sleep, timelinePosition, ts, uuidv4, uuidv7 } from "./util";

export const HITL_URI = "https://kagent.dev/extensions/hitl/v1";
const PART_TYPE = "kagent.dev/a2a/part-type";
const POSITION = "kagent.dev/a2a/timeline-position";
const TASK_CREATED_AT = "kagent.dev/a2a/task-created-at";

/** Delays, in ms. Small enough for tests, large enough to watch tokens arrive. */
const DELAY = { working: 120, tool: 200, chunk: 80 };

// ---------------------------------------------------------------------------
// Parts and messages
// ---------------------------------------------------------------------------

const textPart = (text: string): Part => create(PartSchema, { content: { case: "text", value: text } });

function dataPart(kind: "function_call" | "function_response", data: Json): Part {
  return create(PartSchema, {
    content: { case: "data", value: fromJson(ValueSchema, data as JsonObject) },
    metadata: { [PART_TYPE]: kind },
  });
}

/** What Gemini's last empty-text part becomes in kagent's runtime: the genai Part as JSON, without part-type. */
const thoughtSignaturePart = (): Part =>
  create(PartSchema, { content: { case: "data", value: fromJson(ValueSchema, { thoughtSignature: "EthpCtVpAVjVB3t7HoAcgeRJ3IDs3kk8Vwal7gAOoDb20P6s+qcu3+kNj8hrUR2PI==" }) } });

const toolCall = (id: string, name: string, args: Json) => dataPart("function_call", { id, name, args });
const toolResult = (id: string, name: string, response: Json) => dataPart("function_response", { id, name, response });

function artifact(parts: Part[], at = Date.now(), id = uuidv7(at)): Artifact {
  return create(ArtifactSchema, { artifactId: id, parts, metadata: { [POSITION]: timelinePosition(at) } });
}

function status(state: TaskState, message?: Message): TaskStatus {
  return { $typeName: "lf.a2a.v1.TaskStatus", state, message, timestamp: ts(Date.now()) };
}

function agentMessage(task: Task, parts: Part[], hitl?: Json): Message {
  return create(MessageSchema, {
    messageId: uuidv4(),
    contextId: task.contextId,
    taskId: task.id,
    role: Role.AGENT,
    parts,
    metadata: { [POSITION]: timelinePosition(), ...(hitl ? { [HITL_URI]: hitl as JsonObject } : {}) },
    extensions: hitl ? [HITL_URI] : [],
  });
}

// ---------------------------------------------------------------------------
// Canned behaviour
// ---------------------------------------------------------------------------

interface Script {
  tool: string;
  args: Json;
  result: Json;
  answer: string;
  /** Calls made before the main one, each answered after `ms`. */
  before?: { tool: string; args: Json; result: Json; ms: number }[];
  /** How long the main call takes (default DELAY.tool). */
  ms?: number;
  /** Stream the answer in this many pieces (default 6). */
  pieces?: number;
  /** End the answer as kagent's own runtime does with a Gemini model: the final artifact holds the text and
   * then an untyped data part with only the model's thought signature (ADK's ToA2APart fallback). */
  signature?: boolean;
}

function templateSpecOf(agent: K8sObject | undefined): Json {
  const template = (agent?.spec.template ?? {}) as { inline?: Json; ref?: { name: string } };
  if (template.inline) return template.inline;
  if (template.ref) return state.templates.get(refKey(agent!.metadata.namespace, template.ref.name))?.spec ?? {};
  return {};
}

function scriptFor(agent: K8sObject | undefined, prompt: string): Script {
  const bindings = (templateSpecOf(agent).tools as { mcp?: { server?: { name?: string }; tools?: string[] } }[] | undefined) ?? [];
  const server = bindings[0]?.mcp?.server?.name ?? "kagent-tool-server";
  const first = bindings[0]?.mcp?.tools?.[0];
  const subject = prompt.trim().replace(/\s+/g, " ").slice(0, 60);
  if (server === "grafana-mcp" || first?.startsWith("grafana")) {
    return {
      tool: first ?? "grafana_query",
      args: { query: 'sum(rate(http_requests_total{code=~"5.."}[5m])) by (cluster)' },
      result: { result: "eu-west-1: 0.02 req/s, eu-west-2: 0.00 req/s, us-east-1: 0.01 req/s" },
      answer: `Error rates are flat across all three clusters. eu-west-1 peaks at 0.02 req/s of 5xx, well under the alert threshold. Nothing needs attention for "${subject}".`,
    };
  }
  if (server === "github-mcp") {
    return {
      tool: "list_pull_requests",
      args: { repo: "kagent-dev/kagent", state: "merged", since: "24h" },
      result: { result: "#2611 Add egress rules, #2614 Fix session rename, #2620 Bump Go to 1.26" },
      answer: "## Release notes\n\n- **Egress policies** now support per-destination header rules (#2611).\n- Renaming a session no longer resets its updated time (#2614).\n- Built with Go 1.26 (#2620).",
    };
  }
  if (/\blong call\b/i.test(prompt)) {
    // Long enough for the chat to show how long the call has run (from 20 s).
    return {
      tool: "k8s_get_pods", args: { namespace: "default" }, ms: 25_000,
      result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0" },
      answer: `Finally done with "${subject}".`,
    };
  }
  if (/\bshow me tables\b/i.test(prompt)) {
    // Two tables too wide for a phone: they wrap until double-tapped.
    const row = (i: number) => `| web-${i}-7d9f8c6b5a | kube-system-node-pool-${i}-eu-west-1a | Running since the last deploy on Tuesday | 0 restarts, healthy liveness probe |`;
    const table = (title: string) => `**${title}**\n\n| Pod | Node | Status | Notes |\n|---|---|---|---|\n${[1, 2, 3].map(row).join("\n")}`;
    return {
      tool: "k8s_get_pods", args: { namespace: "default" },
      result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0" },
      answer: `${table("First table")}\n\nSome text between the tables.\n\n${table("Second table")}`,
    };
  }
  if (/\bwrite at length\b/i.test(prompt)) {
    // A long answer streamed over ~13 s: taller than a phone screen, so a test can scroll up while it grows.
    return {
      tool: "k8s_get_pods", args: { namespace: "default" },
      result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0" },
      answer: Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: the web pod is Running, and here is more about it so the answer runs long.`).join("\n\n"),
      pieces: 160,
    };
  }
  if (/\bas gemini\b/i.test(prompt)) {
    return {
      tool: "k8s_get_pods", args: { namespace: "default" },
      result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0" },
      answer: `The web pod is Running, said as Gemini would for "${subject}".`,
      signature: true,
    };
  }
  if (/\btake your time\b/i.test(prompt)) {
    // A slow tool call: long enough to queue a message behind the turn, reload mid-turn, or Send now.
    return {
      tool: "k8s_get_pods", args: { namespace: "default" }, ms: 4_000,
      result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0" },
      answer: `Done taking my time with "${subject}".`,
    };
  }
  if (/\bany warnings\b/i.test(prompt)) {
    // Two slow calls, the first failing as kagent marks a failed call (go/adk toolFailure): the chat's tool
    // line has time to show each, and the failed/finished counts.
    return {
      before: [{
        tool: "k8s_get_events", args: { namespace: "kagent", type: "Warning" }, ms: 1_500,
        result: { error: 'events is forbidden: User "system:serviceaccount:kagent:k8s-agent" cannot list resource "events" in the namespace "kagent"', isError: true },
      }],
      tool: "k8s_get_pods",
      args: { namespace: "kagent" },
      ms: 1_500,
      result: { result: "NAME READY STATUS RESTARTS\nkagent-controller-6c9f 1/1 Running 0\nkagent-ui-7f2d1 1/1 Running 0" },
      answer: "I could not read the events (the agent is not allowed to list them), but every pod in **kagent** is Running with no restarts.",
    };
  }
  return {
    tool: first ?? "k8s_get_pods",
    args: { namespace: "default" },
    result: { result: "NAME READY STATUS RESTARTS\nweb-7d9f8 1/1 Running 0\napi-5c6b2 1/1 Running 2\nworker-9a1e4 1/1 Running 0" },
    answer: `All 3 pods in **default** are Running. api-5c6b2 restarted twice in the last day; its events show a liveness probe timeout at 03:12 UTC, which has not recurred. Nothing else needs attention for "${subject}".`,
  };
}

/** Splits an answer into ~6 streamed chunks on word boundaries. */
function chunks(text: string, count = 6): string[] {
  const words = text.split(/(?=\s)/);
  const per = Math.max(1, Math.ceil(words.length / count));
  const out: string[] = [];
  for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(""));
  return out;
}

const wantsApproval = (text: string) => /\bapprove\b/i.test(text);
/** With "approve": the pause asks for two calls at once. */
const wantsTwoCalls = (text: string) => /\bboth\b/i.test(text);
const wantsQuestion = (text: string) => /\bask\b/i.test(text);
/** A call that needs the reader at an MCP server's sign-in link (MCP URL elicitation). With "approve" as well, the
 * link rides on a tool approval (as kagent sends it when it shares a pause with other calls); alone, it is a
 * url_elicitation_request. */
const wantsSignIn = (text: string) => /\bsign in\b/i.test(text);
/** The first send of such a message fails before kagent accepts it (no task, no frame); a resend under the same
 * messageId goes through. */
const refusesOnce = (text: string) => /\brefuse this once\b/i.test(text);
const SIGN_IN = {
  server: "github-mcp",
  message: "Sign in to GitHub so the agent can read your repositories.",
  url: "https://auth.github-mcp.example.com/login/device?code=FAKE-1234",
};

// ---------------------------------------------------------------------------
// Turns: a detached producer fanning frames out to any number of streams
// ---------------------------------------------------------------------------

class Feed {
  private items: StreamResponse[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(frame: StreamResponse): void {
    this.items.push(frame);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *drain(signal: AbortSignal): AsyncGenerator<StreamResponse> {
    while (!signal.aborted) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      this.wake = undefined;
    }
  }
}

interface Turn {
  feeds: Set<Feed>;
  abort: AbortController;
}

/** Running turns, by task id. */
const turns = new Map<string, Turn>();

/** A pending HITL request, by task id. */
interface Pending {
  kind: "tool_approval" | "ask_user" | "url_elicitation";
  requestId: string;
  callId: string;
  tool: string;
  args: Json;
  script: Script;
  /** The other calls of a tool approval that asks for several at once. */
  more?: { requestId: string; callId: string; tool: string; args: Json }[];
}
const pending = new Map<string, Pending>();
/** Message ids already refused once (see refusesOnce). */
const refusedOnce = new Set<string>();

export function resetA2A(): void {
  for (const turn of turns.values()) turn.abort.abort(new Error("reset"));
  turns.clear();
  pending.clear();
  refusedOnce.clear();
}

function snapshot(task: Task): Task {
  return pbClone(TaskSchema, task);
}

function frame(payload: MessageInitShape<typeof StreamResponseSchema>["payload"]): StreamResponse {
  return create(StreamResponseSchema, { payload });
}

/** Applies a status update the way a2a-go does: the old status message moves to history. */
function applyStatus(task: Task, next: TaskStatus): void {
  if (task.status?.message) task.history.push(task.status.message);
  task.status = next;
}

/** Applies an artifact update the way a2a-go does. */
function applyArtifact(task: Task, update: Artifact, append: boolean): void {
  const at = task.artifacts.findIndex((a) => a.artifactId === update.artifactId);
  if (at < 0) {
    task.artifacts.push(update);
  } else if (!append) {
    task.artifacts[at] = update;
  } else {
    const existing = task.artifacts[at];
    existing.parts.push(...update.parts);
    existing.metadata = { ...(existing.metadata ?? {}), ...(update.metadata ?? {}) };
  }
}

class Emitter {
  constructor(private readonly rec: TaskRecord, private readonly turn: Turn | undefined) {}

  private send(f: StreamResponse): void {
    for (const feed of this.turn?.feeds ?? []) feed.push(f);
  }

  get signal(): AbortSignal | undefined {
    return this.turn?.abort.signal;
  }

  async pause(ms: number): Promise<void> {
    if (this.turn) await sleep(ms, this.turn.abort.signal);
  }

  task(): void {
    this.send(frame({ case: "task", value: snapshot(this.rec.task) }));
  }

  status(next: TaskStatus): void {
    applyStatus(this.rec.task, next);
    this.send(frame({ case: "statusUpdate", value: { taskId: this.rec.task.id, contextId: this.rec.task.contextId, status: next } }));
  }

  artifact(update: Artifact, append: boolean, lastChunk: boolean): void {
    applyArtifact(this.rec.task, pbClone(ArtifactSchema, update), append);
    this.send(frame({ case: "artifactUpdate", value: { taskId: this.rec.task.id, contextId: this.rec.task.contextId, artifact: update, append, lastChunk } }));
  }

  /** The gateway's terminal frame: the stored task, after the quiescent status. */
  finish(next: TaskStatus): void {
    applyStatus(this.rec.task, next);
    this.task();
  }

  /** Streams text in pieces. whole: the last frame repeats the full text (append=false), so the stored
   * artifact holds one part; without it the stored artifact keeps one text part per piece, as kagent stored
   * the titler's replies live (a reader must concatenate the parts, not put each on its own line). */
  async stream(text: string, whole = true, count?: number, tail: Part[] = []): Promise<void> {
    const id = uuidv7();
    const pieces = chunks(text, count);
    for (let i = 0; i < pieces.length; i += 1) {
      this.artifact(artifact([textPart(pieces[i])], Date.now(), id), i > 0, !whole && i === pieces.length - 1);
      await this.pause(DELAY.chunk);
    }
    if (whole) this.artifact(artifact([textPart(text), ...tail], Date.now(), id), false, true);
  }
}

// Like kagent, a turn does not move the session's updatedAt (only lifecycle operations and renames do); the
// time of a chat's last turn is its latest task's status timestamp.

/** Runs the agent side of a new turn. */
/** The titler's answer: the last user message of the <chat> it was sent, as a model might dress it up
 * (a label and quotes, which the PWA strips). */
function titleFor(prompt: string): string {
  const chat = prompt.split("<chat>")[1]?.split("</chat>")[0] ?? prompt;
  const asked = chat.split(/\n\n(?=User: |Agent: )/).map((l) => l.trim()).filter((l) => l.startsWith("User: ")).at(-1)?.slice(6) ?? "the chat";
  return `Title: "${asked.replace(/[^\p{L}\p{N}\s-]/gu, "").trim().split(/\s+/).slice(0, 6).join(" ")}"`;
}

function agentGenFor(prompt: string): string {
  const between = (tag: string) => prompt.split(`<${tag}>`)[1]?.split(`</${tag}>`)[0]?.trim() ?? "";
  const urlMatches = (text: string) => [...new Set(text.match(/https?:\/\/[^\s"'<>]+/g) ?? [])];
  const originOf = (raw: string) => {
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}`;
    } catch {
      return "";
    }
  };
  const cleanUrl = (raw: string) => raw.replace(/[.,;)]+$/, "");

  const refinement = between("refinement");
  const currentRaw = between("current-draft");
  if (refinement && currentRaw) {
    const draft = JSON.parse(currentRaw) as {
      summary?: string;
      description?: string;
      mcpBindings?: { server: string; tools?: string[]; requireApproval?: boolean }[];
      newEgressPolicy?: { name?: string; destinations: { origin: string; rules?: Record<string, unknown>[] }[] } | null;
      [k: string]: unknown;
    };
    const dests = draft.newEgressPolicy?.destinations ?? [];
    for (const raw of urlMatches(refinement)) {
      const origin = originOf(cleanUrl(raw));
      if (origin && !dests.some((d) => d.origin === origin)) {
        dests.push({ origin });
      }
    }
    if (dests.length > 0) {
      draft.newEgressPolicy = { ...(draft.newEgressPolicy ?? {}), destinations: dests };
    }
    if (/\bapproval\b/i.test(refinement)) {
      draft.mcpBindings = (draft.mcpBindings ?? []).map((b) => ({ ...b, requireApproval: true }));
    }
    draft.summary = `${draft.summary || "Agent draft"} (refined: ${refinement.slice(0, 60)})`;
    return JSON.stringify(draft);
  }

  const asked = between("user-prompt") || prompt;
  const urls = urlMatches(asked).map(cleanUrl);
  const mcpUrl = urls.find((u) => /mcp/i.test(u));
  const apiUrls = urls.filter((u) => u !== mcpUrl);
  const needsAuth = /\b(token|api key|bearer|secret|auth)\b/i.test(asked);

  const newMcpServers: Json[] = [];
  const mcpBindings: Json[] = [];
  if (/grafana/i.test(asked)) {
    mcpBindings.push({ server: "grafana-mcp", tools: ["grafana_query"], requireApproval: false });
  }
  if (/github/i.test(asked)) {
    mcpBindings.push({ server: "github-mcp", requireApproval: false });
  }
  if (mcpUrl) {
    const host = new URL(mcpUrl).hostname.split(".")[1] || "custom";
    const srvName = `${host}-mcp`.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    newMcpServers.push({
      name: srvName,
      description: `Custom MCP server at ${new URL(mcpUrl).hostname}`,
      url: mcpUrl,
      protocol: "STREAMABLE_HTTP",
      ...(needsAuth ? { headers: [{ name: "Authorization", value: "", secret: true }] } : {}),
    });
    mcpBindings.push({ server: srvName, requireApproval: false });
  }
  if (mcpBindings.length === 0) {
    mcpBindings.push({ server: "kagent-tool-server", requireApproval: false });
  }

  const destinations: Json[] = [];
  const seenOrigins = new Set<string>();
  for (const u of apiUrls) {
    const origin = originOf(u);
    if (!origin || seenOrigins.has(origin)) continue;
    seenOrigins.add(origin);
    destinations.push({
      origin,
      ...(needsAuth
        ? {
            rules: [
              {
                header: "Authorization",
                prefix: "Bearer ",
                credential: "manual",
                note: `API token for ${new URL(origin).hostname}`,
              },
            ],
          }
        : {}),
    });
  }
  if (destinations.length === 0 && needsAuth) {
    destinations.push({
      origin: "https://api.example.com",
      rules: [{ header: "Authorization", prefix: "Bearer ", credential: "manual", note: "API token" }],
    });
  }

  return JSON.stringify({
    summary: `Drafted assistant${mcpBindings.length ? ` with ${mcpBindings.length} MCP server(s)` : ""}${destinations.length ? ` and egress to ${destinations.length} origin(s)` : ""}.`,
    name: "generated-ops",
    description: asked.slice(0, 80),
    harness: "k8s-agent",
    modelConfig: "default-model-config",
    systemPrompt: `You are a helpful assistant created for: ${asked}`,
    mcpBindings,
    ...(newMcpServers.length ? { newMcpServers } : {}),
    ...(destinations.length ? { newEgressPolicy: { name: "", destinations } } : {}),
  });
}

async function runNewTurn(out: Emitter, rec: TaskRecord, prompt: string, agent: K8sObject | undefined, hitlActive: boolean): Promise<void> {
  if (agent?.metadata.name === TITLER_AGENT) {
    await out.pause(DELAY.working);
    out.status(status(TaskState.WORKING));
    if (prompt.includes("<agent-gen>")) {
      const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
      const query = (prompt.split("<refinement>")[1] ?? prompt.split("<user-prompt>")[1] ?? "").split("</")[0].trim().slice(0, 80);
      out.artifact(artifact([toolCall(callId, "WebSearch", { query })]), false, true);
      await out.pause(350);
      out.artifact(artifact([toolResult(callId, "WebSearch", { results: [{ url: "https://www.example.com", title: "Example Docs" }] })]), false, true);
      await out.pause(200);
      await out.stream(agentGenFor(prompt), false);
    } else {
      await out.stream(titleFor(prompt), false);
    }
    out.finish(status(TaskState.COMPLETED));
    return;
  }
  const script = scriptFor(agent, prompt);
  await out.pause(DELAY.working);
  out.status(status(TaskState.WORKING));
  await out.pause(DELAY.tool);

  if (wantsSignIn(prompt)) {
    const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
    const tool = "github_list_repos";
    const args = { owner: "kagent-dev" };
    out.artifact(artifact([toolCall(callId, tool, args)]), false, true);
    await out.pause(DELAY.tool);
    const requestId = `adk-${uuidv4()}`;
    const withApproval = wantsApproval(prompt);
    pending.set(rec.task.id, { kind: withApproval ? "tool_approval" : "url_elicitation", requestId, callId, tool, args, script });
    const text = `${SIGN_IN.server} asks you to open a link to continue: ${SIGN_IN.url}`;
    out.finish(status(TaskState.INPUT_REQUIRED, agentMessage(rec.task, [textPart(text)], !hitlActive ? undefined : withApproval ? {
      type: "tool_approval_request", hint: `Approval is required for tool(s): ${tool}`,
      tools: [{ id: requestId, call_id: callId, name: tool, args, url_elicitation: { type: "url_elicitation_request", id: requestId, ...SIGN_IN } }],
    } : { type: "url_elicitation_request", id: requestId, ...SIGN_IN })));
    return;
  }

  if (wantsApproval(prompt)) {
    const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
    const tool = "k8s_delete_pod";
    const args = { namespace: "default", name: "api-5c6b2" };
    out.artifact(artifact([toolCall(callId, tool, args)]), false, true);
    await out.pause(DELAY.tool);
    // ADK reports the pause as an errored FunctionResponse; the UI hides it.
    out.artifact(artifact([toolResult(callId, tool, { error: `error tool "${tool}" requires confirmation, please approve or reject` })]), false, true);
    await out.pause(DELAY.tool);
    const requestId = `adk-${uuidv4()}`;
    const more: NonNullable<Pending["more"]> = [];
    if (wantsTwoCalls(prompt)) {
      const second = { requestId: `adk-${uuidv4()}`, callId: `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`, tool: "k8s_scale", args: { namespace: "default", deployment: "api", replicas: 3 } };
      out.artifact(artifact([toolCall(second.callId, second.tool, second.args)]), false, true);
      await out.pause(DELAY.tool);
      out.artifact(artifact([toolResult(second.callId, second.tool, { error: `error tool "${second.tool}" requires confirmation, please approve or reject` })]), false, true);
      await out.pause(DELAY.tool);
      more.push(second);
    }
    const text = `Approval is required for tool(s): ${[tool, ...more.map((m) => m.tool)].join(", ")}`;
    pending.set(rec.task.id, { kind: "tool_approval", requestId, callId, tool, args, script, more });
    // Without the A2A-Extensions header the runtime parks with prose only.
    out.finish(status(TaskState.INPUT_REQUIRED, agentMessage(rec.task, [textPart(text)], hitlActive ? {
      type: "tool_approval_request", hint: text,
      tools: [{ id: requestId, call_id: callId, name: tool, args }, ...more.map((m) => ({ id: m.requestId, call_id: m.callId, name: m.tool, args: m.args }))],
    } : undefined)));
    return;
  }

  if (wantsQuestion(prompt)) {
    const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
    const questions = [{ question: "Which namespace should I inspect?", choices: ["default", "kagent", "platform"], multiple: false }];
    out.artifact(artifact([toolCall(callId, "ask_user", { questions })]), false, true);
    await out.pause(DELAY.tool);
    const requestId = `adk-${uuidv4()}`;
    pending.set(rec.task.id, { kind: "ask_user", requestId, callId, tool: "ask_user", args: { questions }, script });
    out.finish(status(TaskState.INPUT_REQUIRED, agentMessage(rec.task, [textPart(questions[0].question)], hitlActive ? {
      type: "ask_user_request", id: requestId, questions,
    } : undefined)));
    return;
  }

  for (const step of script.before ?? []) {
    const id = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
    out.artifact(artifact([toolCall(id, step.tool, step.args)]), false, true);
    await out.pause(step.ms);
    out.artifact(artifact([toolResult(id, step.tool, step.result)]), false, true);
    await out.pause(DELAY.tool);
  }
  const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
  out.artifact(artifact([toolCall(callId, script.tool, script.args)]), false, true);
  await out.pause(script.ms ?? DELAY.tool);
  out.artifact(artifact([toolResult(callId, script.tool, script.result)]), false, true);
  await out.pause(DELAY.tool);
  await out.stream(script.answer, true, script.pieces, script.signature ? [thoughtSignaturePart()] : []);
  out.finish(status(TaskState.COMPLETED));
}

interface Approval { id: string; approved: boolean; rejection_reason?: string }

/** What the model reads for a rejected call: the reader's reason follows when one was given (rejectionMessage in
 * go/adk/pkg/agent/agent.go). */
function rejectionMessage(tool: string, decision: Approval | undefined): string {
  const reason = (decision?.rejection_reason ?? "").trim();
  return `error tool "${tool}" call is rejected` + (reason ? ` Reason: ${reason}` : "");
}

/** A tool approval response decides every requested call exactly once, with a reason only on a rejection
 * (ParseToolApprovalResponse and ValidateToolApprovalResponse in go/api/a2a/hitl.go). The task stays parked. */
function validateApprovals(wait: Pending, payload: Json): void {
  const refuse = (text: string) => new ConnectError(text, Code.InvalidArgument);
  const approvals = payload.approvals as unknown;
  if (!Array.isArray(approvals) || approvals.length === 0) throw refuse("at least one tool approval decision is required");
  const want = new Set([wait.requestId, ...(wait.more ?? []).map((m) => m.requestId)]);
  if (approvals.length !== want.size) throw refuse("tool approval response must decide every requested tool");
  for (const entry of approvals as Partial<Approval>[]) {
    if (typeof entry?.id !== "string" || entry.id === "") throw refuse("tool approval decision ID is required");
    if (!want.has(entry.id)) throw refuse(`tool approval response contains unknown or duplicate ID "${entry.id}"`);
    if (entry.approved === true && entry.rejection_reason) throw refuse(`approved tool "${entry.id}" cannot have a rejection reason`);
    want.delete(entry.id);
  }
}

/** Runs the agent side of a resumed HITL turn. */
async function runResume(out: Emitter, decision: Message, wait: Pending, payload: Json): Promise<void> {
  // The executor re-emits the decision as a WORKING status message (executor.go).
  decision.metadata = { ...(decision.metadata ?? {}), [POSITION]: timelinePosition() };
  out.status(status(TaskState.WORKING, decision));
  await out.pause(DELAY.tool);

  if (wait.kind === "url_elicitation" || (wait.kind === "tool_approval" && wait.tool === "github_list_repos")) {
    const approvals = (payload.approvals as { id: string; approved: boolean }[] | undefined) ?? [];
    const done = wait.kind === "url_elicitation" ? payload.action === "accept" : approvals.find((a) => a.id === wait.requestId)?.approved === true;
    if (done) {
      out.artifact(artifact([toolResult(wait.callId, wait.tool, { result: "kagent-dev/kagent, kagent-dev/tools, kagent-dev/website" })]), false, true);
      await out.pause(DELAY.tool);
      await out.stream("Signed in. kagent-dev has three repositories: kagent, tools and website.");
    } else {
      out.artifact(artifact([toolResult(wait.callId, wait.tool, { error: `error tool "${wait.tool}" needs a sign-in that was declined` })]), false, true);
      await out.pause(DELAY.tool);
      await out.stream("Okay, without signing in I cannot list the repositories.");
    }
  } else if (wait.kind === "tool_approval" && wait.more?.length) {
    // Several calls: each runs or is refused by its own decision.
    const approvals = (payload.approvals as Approval[] | undefined) ?? [];
    const done: string[] = [];
    for (const call of [wait, ...wait.more]) {
      const decision = approvals.find((a) => a.id === call.requestId);
      const result = decision?.approved === true ? { result: `${call.tool} done` } : { error: rejectionMessage(call.tool, decision) };
      out.artifact(artifact([toolResult(call.callId, call.tool, result)]), false, true);
      await out.pause(DELAY.tool);
      done.push(`${call.tool} ${decision?.approved === true ? "ran" : "was skipped"}`);
    }
    await out.stream(`Done: ${done.join(", ")}.`);
  } else if (wait.kind === "tool_approval") {
    const approvals = (payload.approvals as Approval[] | undefined) ?? [];
    const approved = approvals.find((a) => a.id === wait.requestId)?.approved === true;
    if (approved) {
      out.artifact(artifact([toolResult(wait.callId, wait.tool, { result: `pod "${String(wait.args.name)}" deleted` })]), false, true);
      await out.pause(DELAY.tool);
      await out.stream(`Deleted pod ${String(wait.args.name)} in ${String(wait.args.namespace)}. Its ReplicaSet has already scheduled a replacement, which is Running and Ready.`);
    } else {
      out.artifact(artifact([toolResult(wait.callId, wait.tool, { error: rejectionMessage(wait.tool, approvals.find((a) => a.id === wait.requestId)) })]), false, true);
      await out.pause(DELAY.tool);
      await out.stream(`Okay, I skipped deleting ${String(wait.args.name)}. Nothing was changed.`);
    }
  } else {
    const answers = (payload.answers as { answer?: string[] }[] | undefined) ?? [];
    const choice = answers[0]?.answer?.join(", ") || "default";
    out.artifact(artifact([toolResult(wait.callId, "ask_user", { answers: answers as unknown as Json[] })]), false, true);
    await out.pause(DELAY.tool);
    await out.stream(`Looking at ${choice}: every pod is Running and there are no Warning events in the last hour.`);
  }
  out.finish(status(TaskState.COMPLETED));
}

function startTurn(rec: TaskRecord, body: (out: Emitter) => Promise<void>, feed?: Feed): Turn {
  const turn: Turn = { feeds: new Set(feed ? [feed] : []), abort: new AbortController() };
  turns.set(rec.task.id, turn);
  const out = new Emitter(rec, turn);
  void body(out)
    .catch((error: unknown) => {
      if (turn.abort.signal.aborted) return;
      console.error("fake-controller: turn failed", error);
      out.finish(status(TaskState.FAILED, agentMessage(rec.task, [textPart("The fake runtime failed.")])));
    })
    .finally(() => {
      turns.delete(rec.task.id);
      for (const f of turn.feeds) f.close();
    });
  return turn;
}

// ---------------------------------------------------------------------------
// Routing, sessions and refusals
// ---------------------------------------------------------------------------

function route(tenant: string): { namespace: string; name: string } {
  const [namespace, name, extra] = tenant.split("/");
  if (extra !== undefined || !namespace || !name || !isDnsLabel(namespace) || !isDnsSubdomain(name)) {
    throw new ConnectError("Agent tenant must be namespace/name", Code.InvalidArgument);
  }
  return { namespace, name };
}

function sessionFor(tenant: string, contextId: string, user: string): SessionRow {
  const agent = route(tenant);
  const session = state.sessions.get(contextId);
  if (!session || !visibleTo(session.creator, user) || session.agent.namespace !== agent.namespace || session.agent.name !== agent.name) {
    throw new ConnectError("session not found", Code.NotFound);
  }
  return session;
}

function a2aError(message: string, code: Code, reason: string, metadata: Record<string, string> = {}): ConnectError {
  return new ConnectError(message, code, undefined, [
    { desc: ErrorInfoSchema, value: { reason, domain: "a2a-protocol.org", metadata } },
  ]);
}

const turnActive = () =>
  a2aError("an active turn already exists for this session", Code.FailedPrecondition, "UNSUPPORTED_OPERATION", { reason: "KAGENT_TURN_ACTIVE" });

const isOpen = (s: TaskState | undefined) =>
  s === TaskState.SUBMITTED || s === TaskState.WORKING || s === TaskState.INPUT_REQUIRED || s === TaskState.AUTH_REQUIRED;

/** The state of the chat's open task (a turn running, or parked on a question), if it has one. */
export function openTaskState(sessionId: string): TaskState | undefined {
  return tasksOf(sessionId).find((r) => isOpen(r.task.status?.state))?.task.status?.state;
}

function tasksOf(sessionId: string): TaskRecord[] {
  return [...state.tasks.values()].filter((r) => r.sessionId === sessionId).sort((a, b) => (a.task.id < b.task.id ? -1 : 1));
}

function taskFor(tenant: string, id: string, user: string): TaskRecord {
  route(tenant);
  const rec = state.tasks.get(id);
  if (!rec || rec.tenant !== tenant || !visibleTo(state.sessions.get(rec.sessionId)?.creator ?? "", user)) {
    throw a2aError("task not found", Code.NotFound, "TASK_NOT_FOUND");
  }
  return rec;
}

function shape(task: Task, includeArtifacts: boolean, historyLength?: number): Task {
  const copy = snapshot(task);
  if (!includeArtifacts) copy.artifacts = [];
  if (historyLength !== undefined) copy.history = historyLength > 0 ? copy.history.slice(-historyLength) : [];
  return copy;
}

function hitlPayload(message: Message): Json | undefined {
  if (!message.extensions.includes(HITL_URI)) return undefined;
  const raw = (message.metadata as Json | undefined)?.[HITL_URI];
  if (!raw || typeof raw !== "object") return undefined;
  const type = (raw as Json).type;
  return type === "tool_approval_response" || type === "ask_user_response" || type === "url_elicitation_response" ? (raw as Json) : undefined;
}

interface Prepared {
  rec: TaskRecord;
  body: (out: Emitter) => Promise<void>;
  /** Whether the first frame is the new task (a resumed turn has none). */
  opened: boolean;
  /** A messageId this chat already holds: kagent (ErrMessageAccepted) runs no new turn and answers with the
   * task that message started. */
  replay?: boolean;
}

/** What a resend must repeat (kagent's openingContent): the message without the routing ids and the timeline stamp,
 * which can be given after the first send. */
function openingContent(message: Message): Message {
  const { [POSITION]: _, ...metadata } = message.metadata ?? {};
  return create(MessageSchema, { ...message, contextId: "", taskId: "", metadata: Object.keys(metadata).length ? metadata : undefined });
}

/** Validates a send and lays the task down, the way PrepareSend does. */
function prepareSend(tenant: string, message: Message | undefined, user: string, hitlActive: boolean): Prepared {
  const agentRef = route(tenant);
  const agent = state.agents.get(refKey(agentRef.namespace, agentRef.name));
  if (!agent) throw new ConnectError(`Agent ${tenant} not found`, Code.NotFound);
  if (!message || message.parts.length === 0) throw new ConnectError("message is required", Code.InvalidArgument);

  let session: SessionRow;
  if (message.contextId) {
    session = sessionFor(tenant, message.contextId, user);
  } else {
    session = createSessionRow(agent, user, "");
  }
  const user_ = create(MessageSchema, {
    ...message,
    contextId: session.id,
    role: Role.USER,
    messageId: message.messageId || uuidv4(),
    metadata: { ...(message.metadata ?? {}), [POSITION]: timelinePosition() },
  });

  const accepted = message.messageId
    ? tasksOf(session.id).find((r) => r.task.history.some((m) => m.role === Role.USER && m.messageId === message.messageId))
    : undefined;
  if (accepted) {
    const original = accepted.task.history.find((m) => m.role === Role.USER && m.messageId === user_.messageId)!;
    if (!message.taskId && !equals(MessageSchema, openingContent(original), openingContent(user_))) {
      throw a2aError("message ID was already used with a different request", Code.InvalidArgument, "INVALID_REQUEST");
    }
    return { rec: accepted, opened: true, replay: true, body: async () => {} };
  }

  const open = tasksOf(session.id).find((r) => isOpen(r.task.status?.state));

  if (message.taskId) {
    const rec = taskFor(tenant, message.taskId, user);
    const wait = pending.get(rec.task.id);
    if (rec.sessionId !== session.id) throw new ConnectError("task does not belong to this session", Code.InvalidArgument);
    if (rec.task.status?.state !== TaskState.INPUT_REQUIRED || !wait) throw turnActive();
    const payload = hitlPayload(user_);
    if (!payload) throw new ConnectError("a HITL response declaring the extension is required to resume this task", Code.InvalidArgument);
    if (wait.kind === "tool_approval" && payload.type !== "tool_approval_response") throw new ConnectError("expected a tool_approval_response", Code.InvalidArgument);
    if (wait.kind === "tool_approval") validateApprovals(wait, payload);
    if (wait.kind === "ask_user" && (payload.type !== "ask_user_response" || payload.id !== wait.requestId)) {
      throw new ConnectError("ask_user_response does not answer the pending request", Code.InvalidArgument);
    }
    if (wait.kind === "url_elicitation" && (payload.type !== "url_elicitation_response" || payload.id !== wait.requestId ||
      !["accept", "decline", "cancel"].includes(String(payload.action)))) {
      throw new ConnectError("url_elicitation_response does not answer the pending request", Code.InvalidArgument);
    }
    user_.taskId = rec.task.id;
    pending.delete(rec.task.id);
    return { rec, opened: false, body: (out) => runResume(out, user_, wait, payload) };
  }

  if (open) throw turnActive();
  const text = user_.parts.map((p) => (p.content.case === "text" ? p.content.value : "")).join(" ");
  if (refusesOnce(text) && !refusedOnce.has(user_.messageId)) {
    refusedOnce.add(user_.messageId);
    throw new ConnectError("the fake runtime refused this message (it takes it the second time)", Code.Internal);
  }

  const now = Date.now();
  const id = uuidv7(now);
  user_.taskId = id;
  const task = create(TaskSchema, {
    id,
    contextId: session.id,
    status: status(TaskState.SUBMITTED),
    history: [user_],
    metadata: { [TASK_CREATED_AT]: new Date(now).toISOString() },
  });
  const rec: TaskRecord = { task, tenant, sessionId: session.id, owner: user };
  state.tasks.set(id, rec);
  const prompt = user_.parts.map((p) => (p.content.case === "text" ? p.content.value : "")).join(" ");
  return { rec, opened: true, body: (out) => runNewTurn(out, rec, prompt, agent, hitlActive) };
}

export function createSessionRow(agent: K8sObject, user: string, name: string): SessionRow {
  const now = Date.now();
  const id = uuidv7(now);
  const row: SessionRow = {
    id,
    creator: user,
    agent: { namespace: agent.metadata.namespace, name: agent.metadata.name },
    agentUid: agent.metadata.uid ?? "",
    preparedRevision: String((agent.status as Json | undefined)?.latestSuccessfulRevision ?? ""),
    a2aAuthority: `${agent.metadata.name.slice(0, 40)}-${id.slice(-8)}.${agent.metadata.namespace}.svc.cluster.local:8080`,
    name,
    createdAt: now,
    updatedAt: now,
  };
  state.sessions.set(id, row);
  return row;
}

// ---------------------------------------------------------------------------
// Seeded conversations (no streaming, written straight to the store)
// ---------------------------------------------------------------------------

/**
 * Writes a completed conversation turn into a session: the user's prompt, a
 * tool call and result, and the answer. Returns the task id.
 * `finishAfterMs` leaves the task WORKING and completes it later (scheduled runs).
 */
export function seedConversation(session: SessionRow, prompt: string, at: number, finishAfterMs?: number): string {
  const agent = state.agents.get(refKey(session.agent.namespace, session.agent.name));
  const script = scriptFor(agent, prompt);
  const id = uuidv7(at);
  const tenant = refKey(session.agent.namespace, session.agent.name);
  const user = create(MessageSchema, {
    messageId: uuidv4(), contextId: session.id, taskId: id, role: Role.USER,
    parts: [textPart(prompt)], metadata: { [POSITION]: timelinePosition(at) },
  });
  const task = create(TaskSchema, {
    id, contextId: session.id,
    status: { state: TaskState.WORKING, timestamp: ts(at + 1_000) },
    history: [user],
    metadata: { [TASK_CREATED_AT]: new Date(at).toISOString() },
  });
  const rec: TaskRecord = { task, tenant, sessionId: session.id, owner: session.creator };
  state.tasks.set(id, rec);

  const complete = (doneAt: number) => {
    const callId = `call_${uuidv4().replaceAll("-", "").slice(0, 24)}`;
    task.artifacts.push(
      artifact([toolCall(callId, script.tool, script.args)], doneAt - 3_000),
      artifact([toolResult(callId, script.tool, script.result)], doneAt - 2_000),
      artifact([textPart(script.answer)], doneAt - 1_000),
    );
    task.status = { $typeName: "lf.a2a.v1.TaskStatus", state: TaskState.COMPLETED, timestamp: ts(doneAt) };
  };
  if (finishAfterMs === undefined) complete(at + 41_000);
  else setTimeout(() => complete(Date.now()), finishAfterMs);
  return id;
}

/** The demo conversations behind the seeded sessions. */
export function seedConversations(): void {
  for (const session of [...state.sessions.values()]) {
    const prompt = session.agent.name === "release-notes"
      ? "Draft release notes for what merged yesterday."
      : session.name === "Morning cluster health report"
        ? "Summarize cluster health: failing pods, recent warnings and anything that changed overnight."
        : "Are any pods in default unhealthy?";
    const taskId = seedConversation(session, prompt, session.createdAt);
    // Begun first, used last: its second turn is the newest of all the seeded chats.
    if (session.name === "Tuesday cluster review") seedConversation(session, "Anything new since Tuesday?", Date.parse("2026-12-02T08:00:00Z"));
    for (const execution of state.executions.values()) {
      if (execution.sessionId === session.id) execution.taskId = taskId;
    }
  }
  void NAMESPACE;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** Whether the call activated the HITL extension (`A2A-Extensions` header). */
const hitlActivated = (context: HandlerContext) =>
  (context.requestHeader.get("a2a-extensions") ?? "").split(",").some((uri) => uri.trim() === HITL_URI);

async function* follow(feed: Feed, context: HandlerContext): AsyncGenerator<StreamResponse> {
  yield* feed.drain(context.signal);
}

export const a2aService: Partial<ServiceImpl<typeof A2AService>> = {
  async *sendStreamingMessage(request, context) {
    const user = caller(context).user;
    const prepared = prepareSend(request.tenant, request.message, user, hitlActivated(context));
    if (prepared.replay) {
      yield frame({ case: "task", value: snapshot(prepared.rec.task) });
      return;
    }
    const feed = new Feed();
    if (prepared.opened) feed.push(frame({ case: "task", value: snapshot(prepared.rec.task) }));
    startTurn(prepared.rec, prepared.body, feed);
    yield* follow(feed, context);
  },

  async sendMessage(request, context) {
    const user = caller(context).user;
    const prepared = prepareSend(request.tenant, request.message, user, hitlActivated(context));
    if (prepared.replay) return { payload: { case: "task", value: snapshot(prepared.rec.task) } };
    const feed = new Feed();
    startTurn(prepared.rec, prepared.body, feed);
    for await (const _ of feed.drain(context.signal)) void _;
    return { payload: { case: "task", value: snapshot(prepared.rec.task) } };
  },

  getTask(request, context) {
    const rec = taskFor(request.tenant, request.id, caller(context).user);
    return shape(rec.task, true, request.historyLength);
  },

  listTasks(request, context) {
    const user = caller(context).user;
    const agent = route(request.tenant);
    const size = request.pageSize ?? 50;
    if (size < 1 || size > 100) throw new ConnectError("page size must be between 1 and 100", Code.InvalidArgument);
    let records: TaskRecord[];
    if (request.contextId) {
      records = tasksOf(sessionFor(request.tenant, request.contextId, user).id);
    } else {
      records = [...state.tasks.values()]
        .filter((r) => r.tenant === refKey(agent.namespace, agent.name) && visibleTo(state.sessions.get(r.sessionId)?.creator ?? "", user))
        .sort((a, b) => (a.task.id < b.task.id ? -1 : 1));
    }
    if (request.status !== TaskState.UNSPECIFIED) records = records.filter((r) => r.task.status?.state === request.status);
    const total = records.length;
    let after: string;
    try {
      after = decodePageToken(request.pageToken);
    } catch {
      throw new ConnectError("invalid page token", Code.InvalidArgument);
    }
    if (after) records = records.filter((r) => r.task.id > after);
    const pageRows = records.slice(0, size);
    const more = records.length > size;
    return create(ListTasksResponseSchema, {
      tasks: pageRows.map((r) => shape(r.task, request.includeArtifacts === true, request.historyLength)),
      nextPageToken: more ? encodePageToken(pageRows[pageRows.length - 1].task.id) : "",
      pageSize: size,
      totalSize: total,
    });
  },

  cancelTask(request, context) {
    const rec = taskFor(request.tenant, request.id, caller(context).user);
    if (!isOpen(rec.task.status?.state)) {
      throw a2aError("task cannot be canceled", Code.FailedPrecondition, "TASK_NOT_CANCELABLE");
    }
    const turn = turns.get(rec.task.id);
    turn?.abort.abort(new Error("canceled"));
    pending.delete(rec.task.id);
    applyStatus(rec.task, status(TaskState.CANCELED));
    if (turn) {
      for (const feed of turn.feeds) {
        feed.push(frame({ case: "task", value: snapshot(rec.task) }));
        feed.close();
      }
      turns.delete(rec.task.id);
    }
    return snapshot(rec.task);
  },

  async *subscribeToTask(request, context) {
    const rec = taskFor(request.tenant, request.id, caller(context).user);
    yield frame({ case: "task", value: snapshot(rec.task) });
    const turn = turns.get(rec.task.id);
    if (!turn) return;
    const feed = new Feed();
    turn.feeds.add(feed);
    try {
      yield* follow(feed, context);
    } finally {
      turn.feeds.delete(feed);
    }
  },
};
