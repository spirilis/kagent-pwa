// The controller's own gRPC-Web API, brokered by the Go server under /api. The browser uses kagent's
// generated clients (src/gen, vendored by scripts/sync-kagent.py), so there is no second API to keep in step;
// the Go server swaps the browser's bearer token for the user's identity before the call reaches the controller.
import { Code, ConnectError, createClient, type Client, type Interceptor, type Transport } from '@connectrpc/connect'
import { createGrpcWebTransport } from '@connectrpc/connect-web'
import type { DescService } from '@bufbuild/protobuf'
import { A2AService } from './gen/a2a_pb'
import { authorizedFetch } from './auth'
import { track } from './net'

// Server streams (an agent's turn) legitimately stay open for minutes; the "waiting for the server" banner
// is for calls that should answer at once.
const STREAMING = /\/(SendStreamingMessage|SubscribeToTask)$/

const rpcFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (STREAMING.test(url)) return authorizedFetch(url, init)
  const t = track()
  try {
    const res = await authorizedFetch(url, init)
    // The proxy answers UNAVAILABLE (14) when the controller is down: that is "server unreachable" too.
    t.end(res.headers.get('grpc-status') === '14' ? 503 : res.status)
    return res
  } catch (e) {
    t.end(e instanceof TypeError ? 'network' : 0)
    throw e
  }
}

// Generated A2A v1 clients do not negotiate the protocol version themselves; the gateway requires it.
const a2aVersion: Interceptor = (next) => (req) => {
  if (req.service.typeName === A2AService.typeName) req.header.set('A2A-Version', '1.0')
  return next(req)
}

const grpcWeb = createGrpcWebTransport({ baseUrl: '/api', fetch: rpcFetch, interceptors: [a2aVersion] })

/** How long a unary call may take. Streams have no deadline, as in kagent's own UI (api/transport.ts): a turn
 * runs as long as the agent works, and a grpc-timeout on it made the controller end long turns after 30 s
 * ("context deadline exceeded"). */
export const UNARY_TIMEOUT_MS = 30_000

export const transport: Transport = {
  unary: (method, signal, timeoutMs, header, input, contextValues) =>
    grpcWeb.unary(method, signal, timeoutMs ?? UNARY_TIMEOUT_MS, header, input, contextValues),
  stream: (method, signal, timeoutMs, header, input, contextValues) =>
    grpcWeb.stream(method, signal, timeoutMs, header, input, contextValues),
}

const clients = new Map<string, unknown>()

/** A memoised client for one controller service. */
export function rpc<T extends DescService>(service: T): Client<T> {
  let c = clients.get(service.typeName) as Client<T> | undefined
  if (!c) {
    c = createClient(service, transport)
    clients.set(service.typeName, c)
  }
  return c
}

export const isRpcUnauthenticated = (e: unknown) => ConnectError.from(e).code === Code.Unauthenticated
