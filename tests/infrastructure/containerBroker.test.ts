import { describe, expect, test } from "bun:test";
import { createBrokerHandler, ipv4InSubnet } from "../../src/infrastructure/system/containerBroker.ts";

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };

const harness = (answer: (url: string) => Response = () => Response.json({ ok: true })) => {
  const seen: Seen[] = [];
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    seen.push({ url: String(url), method: init?.method ?? "GET", headers, body: init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "" });
    return answer(String(url));
  }) as typeof fetch;
  const handle = createBrokerHandler({ dashboardPort: 2002, subnet: "192.168.128.0/24", fetch: fetchFake, anthropicUpstream: "https://upstream.test" });
  const call = (method: string, path: string, init: { body?: string; headers?: Record<string, string>; peer?: string } = {}) =>
    handle(new Request(`http://192.168.128.1:2010${path}`, { method, ...(init.body !== undefined ? { body: init.body } : {}), headers: init.headers ?? {} }), "peer" in init ? init.peer : "192.168.128.5");
  return { seen, call };
};

describe("ipv4InSubnet", () => {
  test("inside, outside, mapped and malformed", () => {
    expect(ipv4InSubnet("192.168.128.7", "192.168.128.0/24")).toBe(true);
    expect(ipv4InSubnet("::ffff:192.168.128.7", "192.168.128.0/24")).toBe(true);
    expect(ipv4InSubnet("192.168.129.7", "192.168.128.0/24")).toBe(false);
    expect(ipv4InSubnet("192.168.64.7", "192.168.128.0/24")).toBe(false);
    expect(ipv4InSubnet("127.0.0.1", "192.168.128.0/24")).toBe(false);
    expect(ipv4InSubnet("10.0.0.1", "10.0.0.0/8")).toBe(true);
    expect(ipv4InSubnet("999.1.1.1", "10.0.0.0/8")).toBe(false);
    expect(ipv4InSubnet("nope", "10.0.0.0/8")).toBe(false);
    expect(ipv4InSubnet("10.0.0.1", "10.0.0.0/99")).toBe(false);
  });
});

describe("the broker", () => {
  test("only a peer on the sandbox network is served (another container network, the LAN, loopback and an unknown peer are not)", async () => {
    const { call, seen } = harness();
    for (const peer of ["192.168.64.3", "192.168.1.4", "127.0.0.1", undefined]) {
      expect((await call("POST", "/api/proxy/exec", { body: "{}", peer })).status).toBe(403);
    }
    expect(seen).toHaveLength(0);
    expect((await call("POST", "/api/proxy/exec", { body: "{}" })).status).toBe(200);
  });

  test("a hook is forwarded to the dashboard on loopback with its body, JSON headers only (no Authorization or cookie of the caller)", async () => {
    const { call, seen } = harness(() => Response.json({ ok: true, stdout: "x" }));
    const res = await call("POST", "/api/proxy/exec", { body: '{"tool":"gh"}', headers: { "content-type": "application/json", authorization: "Bearer attacker", cookie: "s=1", "x-dashboard-secret": "guess" } });
    expect(await res.json()).toEqual({ ok: true, stdout: "x" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: "http://127.0.0.1:2002/api/proxy/exec", method: "POST", body: '{"tool":"gh"}' });
    expect(seen[0]?.headers).toEqual({ "content-type": "application/json" });
  });

  test("admin endpoints and anything unnamed never reach the dashboard", async () => {
    const { call, seen } = harness();
    for (const [m, p] of [["POST", "/api/restart"], ["POST", "/api/users/update"], ["POST", "/api/roles/save"], ["POST", "/api/slack/post"], ["POST", "/api/owner-ticket"], ["GET", "/api/users"], ["GET", "/"], ["POST", "/api/slack/proxy/../restart"], ["DELETE", "/api/proxy/exec"]] as const) {
      expect((await call(m, p, { body: m === "POST" ? "{}" : undefined })).status).toBeGreaterThanOrEqual(400);
    }
    expect(seen).toHaveLength(0);
  });

  test("the model API goes to the upstream only, with the caller's own auth header, identity encoding, query kept", async () => {
    const { call, seen } = harness(() => new Response("data: x\n\n", { headers: { "content-type": "text/event-stream", "content-encoding": "gzip", "content-length": "99", "set-cookie": "a=b" } }));
    const res = await call("POST", "/anthropic/v1/messages?beta=true", { body: '{"m":1}', headers: { authorization: "Bearer login", "anthropic-version": "2023-06-01", "accept-encoding": "br" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: x\n\n");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    // the upstream's length, encoding and cookies are not passed on
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-length")).not.toBe("99");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(seen[0]).toMatchObject({ url: "https://upstream.test/v1/messages?beta=true", method: "POST" });
    expect(seen[0]?.headers.authorization).toBe("Bearer login");
    expect(seen[0]?.headers["accept-encoding"]).toBe("identity");
  });

  test("another upstream host or path cannot be reached through the model route", async () => {
    const { call, seen } = harness();
    for (const p of ["/anthropic/other/path", "/anthropic/v1/../../x", "/anthropic//evil.example/v1/x", "/anthropic/v1/%2e%2e/x"]) {
      expect((await call("POST", p, { body: "{}" })).status).toBeGreaterThanOrEqual(400);
    }
    expect(seen).toHaveLength(0);
  });

  test("a body over the limit is refused before anything is forwarded", async () => {
    const seen: string[] = [];
    const handle = createBrokerHandler({ dashboardPort: 1, subnet: "10.0.0.0/8", maxDashboardBody: 10, fetch: (async (u: string) => (seen.push(u), Response.json({}))) as unknown as typeof fetch });
    const big = new Request("http://10.0.0.1/api/proxy/exec", { method: "POST", body: "x".repeat(11) });
    expect((await handle(big, "10.0.0.2")).status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  test("an unreachable upstream is a 502 that names no secret", async () => {
    const handle = createBrokerHandler({ dashboardPort: 1, subnet: "10.0.0.0/8", fetch: (async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch });
    const res = await handle(new Request("http://10.0.0.1/api/proxy/exec", { method: "POST", body: "{}" }), "10.0.0.2");
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).toContain("upstream unreachable");
  });

  test("health answers on the sandbox network", async () => {
    const { call } = harness();
    expect(await (await call("GET", "/health")).json()).toEqual({ ok: true });
  });
});
