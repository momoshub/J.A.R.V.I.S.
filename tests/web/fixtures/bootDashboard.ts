/**
 * Boots the dashboard's real entry order in a fake browser (no DOM library: a location, a history, a storage and a
 * fetch that answers 401 to any request without the bearer) and prints what happened as JSON.
 *   bun bootDashboard.ts first   -> `main.tsx`'s order: bootKey.ts, then the router
 *   bun bootDashboard.ts last    -> the old, broken order: the router, then the capture
 *   bun bootDashboard.ts paste   -> opened with no key (root loader 401s), then a link with the key is pasted into the open tab
 * Run by tests/web/bootOrder.test.ts in its own process (the key lives in module state).
 */
const KEY = "boot-secret-0123456789";
const mode = process.argv[2];

const store = new Map<string, string>();
const loc = { hash: mode === "paste" ? "" : `#key=${KEY}`, pathname: "/", search: "", origin: "http://127.0.0.1:2002", protocol: "http:", host: "127.0.0.1:2002", hostname: "127.0.0.1", port: "2002", get href() { return `${this.origin}${this.pathname}${this.search}${this.hash}`; } };
const hist = {
  state: null as unknown,
  length: 1,
  scrollRestoration: "auto",
  replaceState(_s: unknown, _t: string, url?: string) { if (url !== undefined && !url.includes("#")) loc.hash = ""; },
  pushState() {},
  go() {},
  back() {},
  forward() {},
};
const g = globalThis as Record<string, unknown>;
g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
g.location = loc;
g.history = hist;
const win: Record<string, unknown> = { location: loc, history: hist, addEventListener() {}, removeEventListener() {}, scrollTo() {} };
g.window = win;
g.document = { title: "", defaultView: win, addEventListener() {}, removeEventListener() {}, querySelector: () => null };
win.document = g.document;

const calls: { url: string; authorized: boolean }[] = [];
g.fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
  const authorized = init?.headers?.authorization === `Bearer ${KEY}`;
  calls.push({ url: String(url), authorized });
  return authorized ? new Response("{}", { status: 200, headers: { "content-type": "application/json" } }) : new Response('{"error":"unauthorized"}', { status: 401 });
};

const order = mode === "last" ? ["router", "bootKey"] : ["bootKey", "router"];
let router: { state: { initialized: boolean } } | undefined;
const routerModule = "../../../web/src/routes/router.tsx"; // a variable, so the root typecheck (no --jsx) does not follow it
for (const m of order) {
  if (m === "bootKey") await import("../../../web/src/bootKey.ts");
  else router = (await import(routerModule)).router;
}
if (mode === "last") (await import("../../../web/src/dashboardKey.ts")).adoptHashKey(loc, hist);
for (let i = 0; i < 50 && !router?.state.initialized; i++) await new Promise((r) => setTimeout(r, 20));
let rootError = false;
if (mode === "paste") {
  const r = router as unknown as { state: { errors: Record<string, unknown> | null } };
  rootError = r.state.errors !== null;
  calls.length = 0;
  loc.hash = `#key=${KEY}`; // what pasting the link does: only the hash changes
  const { adoptAndRevalidate } = await import("../../../web/src/dashboardKey.ts");
  adoptAndRevalidate(loc, hist, router as unknown as { revalidate: () => Promise<void> });
  for (let i = 0; i < 50 && (r.state.errors !== null || calls.length < 3); i++) await new Promise((res) => setTimeout(res, 20));
  g.finalErrors = r.state.errors;
}
const { currentKey } = await import("../../../web/src/dashboardKey.ts");
console.log(JSON.stringify({ rootError, errors: g.finalErrors ?? null, stored: store.get("jarvis-dashboard-key") ?? null, current: currentKey() ?? null, hash: loc.hash, calls, initialized: router?.state.initialized ?? false }));
