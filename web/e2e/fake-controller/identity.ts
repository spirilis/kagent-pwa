/**
 * Who is calling.
 *
 * The kagent-pwa proxy replaces the browser's identity before forwarding:
 * `authorization: Bearer <JWT>` in trusted-proxy mode, `x-user-id` in insecure
 * mode. The fake decodes the JWT payload without verifying it (it is a test
 * double for the controller, not a security boundary) and records what it saw
 * so a browser test can assert on it via `GET /fake/last-identity`.
 */
import { createContextKey, Code, ConnectError, type HandlerContext } from "@connectrpc/connect";

export interface Identity {
  /** The principal id: JWT `email`, else `sub`; or the `x-user-id` value. */
  user: string;
  /** Claims, as `GetCurrentUser` reports them. */
  claims: Record<string, unknown>;
}

export const identityKey = createContextKey<Identity | undefined>(undefined, {
  description: "fake-controller identity",
});

export interface LastIdentity {
  authorization: string | null;
  xUserId: string | null;
  claims: Record<string, unknown> | null;
  method: string | null;
}

let last: LastIdentity = { authorization: null, xUserId: null, claims: null, method: null };

export const lastIdentity = (): LastIdentity => last;
export function resetIdentity(): void {
  last = { authorization: null, xUserId: null, claims: null, method: null };
}

/** RPCs that answer without an identity. */
const ANONYMOUS = new Set(["kagent.api.v1.SystemService/GetVersion"]);

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as unknown;
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Runs before any request message is read: the cheap place to refuse. */
export function requestGate(context: HandlerContext): void {
  const rpc = `${context.service.typeName}/${context.method.name}`;
  if (ANONYMOUS.has(rpc)) return;

  const authorization = context.requestHeader.get("authorization");
  const xUserId = context.requestHeader.get("x-user-id");
  let identity: Identity | undefined;
  let claims: Record<string, unknown> | null = null;

  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) {
    const payload = decodeJwtPayload(bearer.trim());
    if (payload) {
      claims = payload;
      const user = typeof payload.email === "string" && payload.email
        ? payload.email
        : typeof payload.sub === "string" ? payload.sub : "";
      if (user) identity = { user, claims: payload };
    }
  } else if (xUserId) {
    claims = { sub: xUserId };
    identity = { user: xUserId, claims };
  }

  last = { authorization, xUserId, claims, method: rpc };

  if (!identity) {
    throw new ConnectError("Authentication is required", Code.Unauthenticated);
  }
  context.values.set(identityKey, identity);
}

/** The caller, as established by `requestGate`. */
export function caller(context: HandlerContext): Identity {
  const identity = context.values.get(identityKey);
  if (!identity) throw new ConnectError("Authentication is required", Code.Unauthenticated);
  return identity;
}
