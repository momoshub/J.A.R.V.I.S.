/**
 * Where the model catalog reads model ids and list prices: Anthropic's public documentation, as markdown. No login, no
 * key, nothing about this host in the request. What comes back is untrusted text for `domain/modelCatalog.ts` to parse.
 */
const ORIGIN = "https://platform.claude.com";
export const MODELS_URL = `${ORIGIN}/docs/en/about-claude/models/overview.md`;
export const PRICES_URL = `${ORIGIN}/docs/en/about-claude/pricing.md`;

const MAX_BYTES = 1_000_000;
const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 20_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** At most `MAX_BYTES` of the (decompressed) body; more is an error, not a cut page. */
const readCapped = async (res: Response): Promise<string> => {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error(`the page is over ${MAX_BYTES} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
};

/** One page. Redirects are followed by hand so every hop stays on the same https origin. */
export const fetchPage = async (url: string, fetcher: Fetch = fetch): Promise<string> => {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (new URL(at).origin !== ORIGIN) throw new Error("the page redirected to another site");
    const res = await fetcher(at, { redirect: "manual", signal, headers: { accept: "text/markdown, text/plain", "user-agent": "model-catalog" } });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      await res.body?.cancel();
      at = new URL(next, at).href;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (!/^text\/(markdown|plain)\b/.test(type)) throw new Error("the page is not markdown");
    return readCapped(res);
  }
  throw new Error("too many redirects");
};

export const createModelSource = (fetcher?: Fetch) => ({
  models: () => fetchPage(MODELS_URL, fetcher),
  prices: () => fetchPage(PRICES_URL, fetcher),
});
