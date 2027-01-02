/**
 * Downloads the two npm packages of one claude CLI version for `bin/container-build.sh`: `claude-code` and its binary for
 * the image's architecture. Download only: nothing here unpacks, installs or runs them, the build VM does that offline.
 *
 * One fixed https origin, no redirect, no credential, no npm (so no `.npmrc`). The hash comes from the same registry as the
 * file: it catches a damaged or swapped download, not a compromised registry.
 */
import { join } from "node:path";
import { parseCliVersion } from "../../domain/turnImage.ts";

const ORIGIN = "https://registry.npmjs.org";
const MAIN = "@anthropic-ai/claude-code";
/** The image is Debian (glibc), so never the `-musl` packages. */
const PLATFORM: Readonly<Record<string, string>> = { arm64: `${MAIN}-linux-arm64`, x64: `${MAIN}-linux-x64` };
/** What the build script copies into the VM. */
export const MAIN_FILE = "claude-code.tgz";
export const PLATFORM_FILE = "claude-code-platform.tgz";

const MAX_INFO_BYTES = 1_000_000;
const MAX_PACKAGE_BYTES = 400_000_000;
const ANSWER_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
/** `blocked`: the registry did not answer, so nothing was tried. `failed`: it answered, and the packages are not usable. */
export type FetchOutcome = { readonly kind: "ok" } | { readonly kind: "blocked" | "failed"; readonly why: string };

type Stop = Exclude<FetchOutcome, { kind: "ok" }>;
type Got<T> = { readonly kind: "ok"; readonly value: T } | Stop;

const failed = (why: string): Stop => ({ kind: "failed", why });
const blocked = (why: string): Stop => ({ kind: "blocked", why });
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type CliPackagesOptions = {
  readonly version: string;
  /** `process.arch` inside the image. */
  readonly arch: string;
  readonly dir: string;
  /** For tests. */
  readonly fetcher?: Fetch;
  readonly maxPackageBytes?: number;
  readonly answerTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
};

export const fetchCliPackages = async (o: CliPackagesOptions): Promise<FetchOutcome> => {
  const version = parseCliVersion(o.version);
  const platform = Object.hasOwn(PLATFORM, o.arch) ? PLATFORM[o.arch] : undefined;
  if (!version) return failed("not a claude version");
  if (!platform) return failed(`no claude package for the architecture ${JSON.stringify(o.arch)}`);
  const fetcher = o.fetcher ?? fetch;

  /** Hands each chunk of one answer to `take`, up to `max` bytes. */
  const read = async (url: string, max: number, take: (chunk: Uint8Array) => unknown): Promise<Got<undefined>> => {
    const stop = new AbortController();
    let late = false;
    const limit = (ms: number) => setTimeout(() => ((late = true), stop.abort()), ms);
    let timer = limit(o.answerTimeoutMs ?? ANSWER_TIMEOUT_MS);
    let res: Response | undefined;
    try {
      res = await fetcher(url, { redirect: "manual", signal: stop.signal, headers: { accept: "application/json, application/octet-stream", "user-agent": "sandbox-image-build" } });
      if (res.status >= 500 || res.status === 429) return blocked(`the registry answered HTTP ${res.status}`);
      if (!res.ok || !res.body) return failed(`HTTP ${res.status} for ${url}`); // a redirect too: none is followed
      clearTimeout(timer);
      timer = limit(o.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS);
      const reader = res.body.getReader();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { kind: "ok", value: undefined };
        size += value.byteLength;
        if (size > max) return failed(`${url} is over ${max} bytes`);
        await take(value);
      }
    } catch (e) {
      // A registry that answers but sends too slowly is a failure: trying every hour would load the same bytes for ever.
      return late && res ? failed(`${url} did not arrive in time`) : blocked(late ? "the registry did not answer in time" : reason(e));
    } finally {
      clearTimeout(timer);
      stop.abort();
    }
  };

  type Info = { version?: unknown; dist?: { integrity?: unknown }; optionalDependencies?: Record<string, unknown> };
  const info = async (name: string): Promise<Got<{ integrity: string; optional: Record<string, unknown> }>> => {
    const decoder = new TextDecoder();
    let text = "";
    const got = await read(`${ORIGIN}/${name.replace("/", "%2f")}/${version}`, MAX_INFO_BYTES, (c) => (text += decoder.decode(c, { stream: true })));
    if (got.kind !== "ok") return got;
    let json: Info | null;
    try {
      json = JSON.parse(text) as Info | null;
    } catch {
      return failed(`the registry's answer about ${name} is not JSON`);
    }
    if (json?.version !== version) return failed(`the registry did not answer with ${name} ${version}`);
    const integrity = json.dist?.integrity;
    if (typeof integrity !== "string" || !SHA512.test(integrity)) return failed(`the registry gives no sha512 for ${name} ${version}`);
    return { kind: "ok", value: { integrity, optional: json.optionalDependencies ?? {} } };
  };

  const download = async (name: string, integrity: string, file: string): Promise<Got<undefined>> => {
    const hash = new Bun.CryptoHasher("sha512");
    const out = Bun.file(join(o.dir, file)).writer();
    const url = `${ORIGIN}/${name}/-/${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
    const got = await read(url, o.maxPackageBytes ?? MAX_PACKAGE_BYTES, (c) => {
      hash.update(c);
      out.write(c);
      return out.flush();
    });
    await out.end();
    if (got.kind !== "ok") return got;
    return `sha512-${hash.digest("base64")}` === integrity ? got : failed(`${name} ${version} does not match its sha512`);
  };

  const main = await info(MAIN);
  if (main.kind !== "ok") return main;
  if (main.value.optional[platform] !== version) return failed(`${MAIN} ${version} does not name ${platform} ${version}`);
  const binary = await info(platform);
  if (binary.kind !== "ok") return binary;
  const first = await download(MAIN, main.value.integrity, MAIN_FILE);
  if (first.kind !== "ok") return first;
  const second = await download(platform, binary.value.integrity, PLATFORM_FILE);
  return second.kind === "ok" ? { kind: "ok" } : second;
};
