/**
 * The broker: the one door from the container network to the host (`TURN_SANDBOX=container`).
 *
 * It listens on the gateway address of the host-only network, so it is reachable from a turn's VM
 * and from nothing else (the host's own loopback services, the LAN and the internet are not on that
 * address), and it checks the caller's address against the network's subnet as well. It forwards
 * exactly what `brokerRoute` names: a handful of ticket-checked hooks to the dashboard on loopback,
 * and `/v1/...` to `api.anthropic.com` (the CLI cannot think without it). Every other path, method
 * and host is refused. It adds no credential of its own: the dashboard's shared secret
 * (its admin endpoints) never passes through here and is not in a container's environment.
 */
import { ANTHROPIC_UPSTREAM, brokerRoute, forwardHeaders } from "../../domain/turnSandbox.ts";

export type BrokerConfig = {
  /** The dashboard on loopback that hooks are forwarded to. */
  dashboardPort: number;
  /** Largest body forwarded to the dashboard / to the model API, bytes. */
  maxDashboardBody?: number;
  maxAnthropicBody?: number;
  /** For tests. */
  fetch?: typeof fetch;
  anthropicUpstream?: string;
};

const json = (status: number, error: string): Response => Response.json({ ok: false, error }, { status });

/** `ip` (dotted IPv4, possibly `::ffff:`-mapped) inside `cidr` like `192.168.128.0/24`. */
export const ipv4InSubnet = (ip: string, cidr: string): boolean => {
  const v4 = (s: string): number | undefined => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (!m) return undefined;
    const parts = m.slice(1).map(Number);
    return parts.some((p) => p > 255) ? undefined : ((parts[0] ?? 0) * 2 ** 24) + ((parts[1] ?? 0) << 16) + ((parts[2] ?? 0) << 8) + (parts[3] ?? 0);
  };
  const [net = "", bitsText = ""] = cidr.split("/");
  const bits = Number(bitsText);
  const a = v4(ip.replace(/^::ffff:/i, ""));
  const n = v4(net);
  if (a === undefined || n === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(a / size) === Math.floor(n / size);
};

/** The request handler: `(request, peerIp) => response`. Pure of sockets, so tests drive it directly. */
export const createBrokerHandler = (config: BrokerConfig & { subnet: string }) => {
  const doFetch = config.fetch ?? fetch;
  const upstream = (config.anthropicUpstream ?? ANTHROPIC_UPSTREAM).replace(/\/$/, "");
  const dashMax = config.maxDashboardBody ?? 8 * 1024 * 1024;
  const modelMax = config.maxAnthropicBody ?? 64 * 1024 * 1024;

  return async (req: Request, peer: string | undefined): Promise<Response> => {
    if (!peer || !ipv4InSubnet(peer, config.subnet)) return json(403, "not a sandboxed turn's address");
    const url = new URL(req.url);
    const route = brokerRoute(req.method, url.pathname + (url.search ? url.search : ""));
    if (route.kind === "refused") return json(route.status, route.error);
    if (route.kind === "health") return Response.json({ ok: true });

    const limit = route.kind === "dashboard" ? dashMax : modelMax;
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > limit) return json(413, "body too large");
    const target = route.kind === "dashboard" ? `http://127.0.0.1:${config.dashboardPort}${route.path}` : `${upstream}${route.path}${url.search}`;
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    let body: ArrayBuffer | undefined;
    if (hasBody) {
      // read it whole: the dashboard's bodies are small JSON, and a model request is bounded by `limit` (a chunked body is counted, not trusted)
      body = await req.arrayBuffer();
      if (body.byteLength > limit) return json(413, "body too large");
    }
    try {
      const res = await doFetch(target, {
        method: req.method,
        headers: forwardHeaders(req.headers.entries(), route.kind),
        ...(body ? { body } : {}),
        redirect: "manual",
      });
      const headers = new Headers();
      for (const name of ["content-type", "cache-control", "request-id", "anthropic-ratelimit-requests-remaining"]) {
        const v = res.headers.get(name);
        if (v) headers.set(name, v);
      }
      // streamed through as it arrives (the model's answer is an event stream); lengths and encodings are the upstream's, not ours
      return new Response(res.body, { status: res.status, headers });
    } catch (e) {
      return json(502, `upstream unreachable: ${e instanceof Error ? e.message.slice(0, 120) : "error"}`);
    }
  };
};

export type BrokerServer = { port: number; hostname: string; stop: () => void };

/** Listen on `hostname` (the network's gateway address, never 0.0.0.0). */
export const startBroker = (config: BrokerConfig & { hostname: string; port: number; subnet: string }): BrokerServer => {
  const handle = createBrokerHandler(config);
  const server = Bun.serve({
    hostname: config.hostname,
    port: config.port,
    maxRequestBodySize: config.maxAnthropicBody ?? 64 * 1024 * 1024,
    idleTimeout: 255,
    fetch: (req, srv) => handle(req, srv.requestIP(req)?.address),
  });
  return { port: server.port ?? config.port, hostname: config.hostname, stop: () => void server.stop(true) };
};
