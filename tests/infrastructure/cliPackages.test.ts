import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAIN_FILE, PLATFORM_FILE, fetchCliPackages, type CliPackagesOptions, type Fetch } from "../../src/infrastructure/system/cliPackages.ts";

const V = "2.1.352";
const MAIN = "@anthropic-ai/claude-code";
const ARM = `${MAIN}-linux-arm64`;
const sha512 = (s: string): string => `sha512-${new Bun.CryptoHasher("sha512").update(s).digest("base64")}`;
const infoUrl = (name: string): string => `https://registry.npmjs.org/${name.replace("/", "%2f")}/${V}`;
const fileUrl = (name: string): string => `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${V}.tgz`;

/** A registry; `over` replaces the answer of one url. */
const run = async (over: Record<string, () => Response | Promise<Response>> = {}, options: Partial<CliPackagesOptions> = {}) => {
  const answers: Record<string, () => Response | Promise<Response>> = {
    [infoUrl(MAIN)]: () => Response.json({ version: V, dist: { integrity: sha512("main"), tarball: "https://evil.example/x.tgz" }, optionalDependencies: { [ARM]: V } }),
    [infoUrl(ARM)]: () => Response.json({ version: V, dist: { integrity: sha512("binary") } }),
    [fileUrl(MAIN)]: () => new Response("main"),
    [fileUrl(ARM)]: () => new Response("binary"),
    ...over,
  };
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetcher: Fetch = async (url, init) => {
    seen.push({ url, init });
    return (answers[url] ?? (() => new Response("", { status: 404 })))();
  };
  const dir = mkdtempSync(join(tmpdir(), "cli-packages-"));
  return { result: await fetchCliPackages({ version: V, arch: "arm64", dir, fetcher, ...options }), seen, dir };
};

describe("the claude packages a sandbox image is built from", () => {
  test("both files come from the fixed registry, by urls it builds itself, without a credential", async () => {
    const { result, seen, dir } = await run();
    expect(result).toEqual({ kind: "ok" });
    expect(readFileSync(join(dir, MAIN_FILE), "utf8")).toBe("main");
    expect(readFileSync(join(dir, PLATFORM_FILE), "utf8")).toBe("binary");
    expect(seen.map((s) => s.url)).toEqual([infoUrl(MAIN), infoUrl(ARM), fileUrl(MAIN), fileUrl(ARM)]); // not the tarball url it was told
    for (const { init } of seen) {
      expect(init.redirect).toBe("manual");
      expect(Object.keys(init.headers as Record<string, string>).sort()).toEqual(["accept", "user-agent"]);
    }
  });

  test("a version or architecture it does not know asks nothing", async () => {
    for (const o of [{ version: "latest" }, { version: "2.1.352/../x" }, { arch: "riscv64" }, { arch: "constructor" }, { arch: "" }]) {
      const { result, seen } = await run({}, o);
      expect(result.kind).toBe("failed");
      expect(seen).toEqual([]);
    }
  });

  test("packages that are not exactly the wanted ones are a failure", async () => {
    const main = (change: object) => ({ [infoUrl(MAIN)]: () => Response.json({ version: V, dist: { integrity: sha512("main") }, optionalDependencies: { [ARM]: V }, ...change }) });
    const cases: Array<[Record<string, () => Response>, string]> = [
      [{ [fileUrl(ARM)]: () => new Response("other") }, "does not match its sha512"],
      [main({ dist: {} }), "no sha512"],
      [main({ dist: { integrity: "sha1-abc" } }), "no sha512"],
      [main({ version: "2.1.351" }), "did not answer with"],
      [main({ optionalDependencies: { [ARM]: "2.1.351" } }), "does not name"],
      [main({ optionalDependencies: undefined }), "does not name"],
      [{ [infoUrl(MAIN)]: () => new Response("<html>") }, "not JSON"],
      [{ [infoUrl(MAIN)]: () => new Response("", { status: 404 }) }, "HTTP 404"],
      [{ [fileUrl(MAIN)]: () => new Response("", { status: 302, headers: { location: "https://evil.example/" } }) }, "HTTP 302"],
    ];
    for (const [over, why] of cases) {
      const { result } = await run(over);
      expect(result).toMatchObject({ kind: "failed", why: expect.stringContaining(why) });
    }
  });

  test("a file over the cap stops, and one that never ends is a failure, not a retry every hour", async () => {
    expect((await run({}, { maxPackageBytes: 3 })).result).toMatchObject({ kind: "failed", why: expect.stringContaining("over 3 bytes") });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("ma")) })) });
    try {
      const slow: Fetch = (url, init) => (url === fileUrl(MAIN) ? fetch(`http://127.0.0.1:${server.port}/`, init) : run1(url));
      const run1 = async (url: string) => (url === infoUrl(ARM) ? Response.json({ version: V, dist: { integrity: sha512("binary") } }) : Response.json({ version: V, dist: { integrity: sha512("main") }, optionalDependencies: { [ARM]: V } }));
      expect((await run({}, { fetcher: slow, downloadTimeoutMs: 200 })).result).toMatchObject({ kind: "failed", why: expect.stringContaining("in time") });
    } finally {
      await server.stop(true);
    }
  });

  test("a registry that cannot be reached is no failure of the packages", async () => {
    const down = () => Promise.reject(new Error("Unable to connect"));
    expect((await run({ [infoUrl(MAIN)]: down })).result).toEqual({ kind: "blocked", why: "Unable to connect" });
    expect((await run({ [fileUrl(ARM)]: down })).result.kind).toBe("blocked");
    expect((await run({ [infoUrl(ARM)]: () => new Response("", { status: 503 }) })).result.kind).toBe("blocked");
    const silent: Fetch = (_url, init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const { result, dir } = await run({}, { fetcher: silent, answerTimeoutMs: 50 });
    expect(result.kind).toBe("blocked");
    expect(existsSync(join(dir, MAIN_FILE))).toBe(false);
  });
});
