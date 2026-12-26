import { isIP } from "net";

// API_LISTEN_HOST (dev-safety R2): the address the user API binds. Unset, no
// host is passed to listen(), today's bind; production sets no such variable,
// since cloudflared reaches the API over the Docker network. Set, it must be an
// IP address. Empty or anything else throws here, at boot, before anything
// listens: listen(port, "") would bind every interface, and a hostname that
// fails to resolve would surface as an unhandled 'error' on the server.
// The dev harness injects 127.0.0.1 for every slot (scripts/harness-slot.mjs).
export function resolveListenHost(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (raw === "") throw new Error("API_LISTEN_HOST is set but empty; unset it for the default bind, or give an IP address");
  if (isIP(raw) === 0) throw new Error(`API_LISTEN_HOST must be an IP address (net.isIP), got ${JSON.stringify(raw)}`);
  return raw;
}

// PORT, checked the same way. Number("") is 0, which binds a random port with no
// error, and a word gives NaN, which listen() throws on. Both are refused here.
export function resolveUserApiPort(raw: string | undefined): number {
  if (raw === undefined) return 3101;
  const port = /^[0-9]+$/.test(raw) ? Number(raw) : 0;
  if (port < 1 || port > 65_535) {
    throw new Error(`PORT must be a whole number from 1 to 65535, or unset for 3101; got ${JSON.stringify(raw)}`);
  }
  return port;
}

// The one line index.ts prints before it exits on a server error. Node reports
// a failed bind (a taken port, an address this machine lacks) as that event.
export function serverErrorLine(err: NodeJS.ErrnoException, port: number): string {
  return err.code === "EADDRINUSE"
    ? `[api] not started: port ${port} is already in use by another program. Stop that program, or set PORT to a free port.`
    : `[api] stopped by a server error on port ${port}: ${err.message}`;
}

// Port configuration
// 3109 is reserved for any future authenticated, signed, replay-protected
// node-to-node coordination API. Currently unimplemented and not bound —
// under the member-driven role-based rebalancing model, no steady-state
// flow uses 3109. Never expose via Umbrel app-proxy.
export const PORTS = {
    // PORT env var lets local-dev instances bind 3102/3103 etc. without
    // colliding. Production on Umbrel doesn't set PORT and falls back to 3101.
    userApi: resolveUserApiPort(process.env.PORT),
    nodeApi: 3109, // reserved, never bound, never proxied
    listenHost: resolveListenHost(process.env.API_LISTEN_HOST),
  };
