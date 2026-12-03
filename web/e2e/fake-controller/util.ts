/**
 * Small helpers shared by the fake controller: ids, timestamps, envelopes, errors.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { JsonObject } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";

/** The group/version the controller wraps kagent custom resources in. */
export const KAGENT_API_VERSION = "api.kagent.dev/v1alpha3";

export const uuidv4 = (): string => randomUUID();

/**
 * A UUIDv7, so ids sort by creation time the way the controller's do
 * (sessions, tasks and artifacts are listed `ORDER BY id`).
 */
export function uuidv7(at: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ms = BigInt(at);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** Protobuf timestamp for a JS date / epoch ms / ISO string. */
export function ts(value: Date | number | string) {
  return timestampFromDate(value instanceof Date ? value : new Date(value));
}

/**
 * Timeline positions (`kagent.dev/a2a/timeline-position`).
 *
 * The runtime writes `time.RFC3339Nano`, and the UI orders entries with
 * `localeCompare`. Go trims trailing zeros from the fraction, which would break a
 * lexical sort, so every position here carries nine digits whose last digit is
 * non-zero: exactly what Go prints for such an instant, and fixed-width.
 * Strictly increasing, even inside one millisecond.
 */
let lastNanos = 0n;
export function timelinePosition(at: number = Date.now()): string {
  let nanos = BigInt(at) * 1_000_000n + 1n;
  if (nanos <= lastNanos) nanos = lastNanos + 1n;
  if (nanos % 10n === 0n) nanos += 1n;
  lastNanos = nanos;
  const ms = Number(nanos / 1_000_000n);
  const fraction = (nanos % 1_000_000_000n).toString().padStart(9, "0");
  return new Date(ms).toISOString().slice(0, 19) + "." + fraction + "Z";
}

/** Plain JSON, safe to put in a `google.protobuf.Struct` (no undefined, no Dates). */
export function json<T>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

export function structured(kind: string, value: unknown, apiVersion = KAGENT_API_VERSION) {
  return { apiVersion, kind, value: json(value) };
}

export const clone = <T>(value: T): T => structuredClone(value);

export const notFound = (what: string) => new ConnectError(`${what} not found`, Code.NotFound);
export const invalid = (message: string) => new ConnectError(message, Code.InvalidArgument);

/** Page tokens are base64url of the last id, as the controller writes them. */
export const encodePageToken = (id: string) => Buffer.from(id).toString("base64url");
export function decodePageToken(token: string): string {
  if (!token) return "";
  try {
    return Buffer.from(token, "base64url").toString("utf8");
  } catch {
    throw invalid("Invalid page token");
  }
}

/** Pages rows already ordered by id, the way the controller's stores do. */
export function page<T>(
  rows: readonly T[],
  idOf: (row: T) => string,
  request: { limit?: number; pageToken?: string } | undefined,
  defaultSize = 50,
): { rows: T[]; nextPageToken: string } {
  const limit = request?.limit || defaultSize;
  if (limit < 1 || limit > 100) throw invalid("Invalid page size");
  const after = decodePageToken(request?.pageToken ?? "");
  const start = after ? rows.findIndex((row) => idOf(row) > after) : 0;
  const from = start === -1 ? rows.length : start;
  const slice = rows.slice(from, from + limit);
  const more = from + limit < rows.length;
  return { rows: slice, nextPageToken: more && slice.length ? encodePageToken(idOf(slice[slice.length - 1])) : "" };
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** A `ResourceReference`, validated the way the proto's buf.validate rules do. */
export function requireRef(ref: { namespace: string; name: string } | undefined, what: string) {
  const namespace = ref?.namespace ?? "";
  const name = ref?.name ?? "";
  if (!DNS_LABEL.test(namespace) || namespace.length > 63) throw invalid(`${what} namespace is invalid`);
  if (!DNS_SUBDOMAIN.test(name) || name.length > 253) throw invalid(`${what} name is invalid`);
  return { namespace, name };
}

export const isDnsLabel = (value: string) => DNS_LABEL.test(value) && value.length <= 63;
export const isDnsSubdomain = (value: string) => DNS_SUBDOMAIN.test(value) && value.length <= 253;

/**
 * The next time a five-field cron expression fires, in an IANA time zone.
 * Supports `*`, numbers, lists, ranges and steps. Good enough for demo data.
 */
export function nextCronTime(expr: string, timeZone: string, after: Date = new Date()): Date | undefined {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const bounds: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const sets = fields.map((field, i) => expand(field, bounds[i][0], bounds[i][1]));
  if (sets.some((set) => set === undefined)) return undefined;
  const [minutes, hours, days, months, weekdays] = sets as Set<number>[];
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || "UTC", hourCycle: "h23",
      minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short",
    });
  } catch {
    return undefined;
  }
  const weekdayIndex: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  let t = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < 60 * 24 * 32; i += 1, t += 60_000) {
    const parts = Object.fromEntries(format.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    if (
      minutes.has(Number(parts.minute)) && hours.has(Number(parts.hour)) &&
      days.has(Number(parts.day)) && months.has(Number(parts.month)) &&
      weekdays.has(weekdayIndex[parts.weekday] ?? -1)
    ) return new Date(t);
  }
  return undefined;
}

function expand(field: string, min: number, max: number): Set<number> | undefined {
  const out = new Set<number>();
  for (const piece of field.split(",")) {
    const [range, stepText] = piece.split("/");
    const step = stepText ? Number(stepText) : 1;
    let lo = min;
    let hi = max;
    if (range !== "*") {
      const [a, b] = range.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepText ? max : lo) : Number(b);
    }
    if (![lo, hi, step].every(Number.isFinite) || step < 1) return undefined;
    for (let v = lo; v <= hi; v += step) out.add(max === 6 && v === 7 ? 0 : v);
  }
  return out;
}
