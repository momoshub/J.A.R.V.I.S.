import { describe, expect, test } from "bun:test";
import { createModelSource, MODELS_URL, PRICES_URL, type Fetch } from "../../src/infrastructure/llm/modelSource.ts";

const md = (body: string, init: ResponseInit = {}) => new Response(body, { headers: { "content-type": "text/markdown; charset=utf-8" }, ...init });
const to = (location: string) => new Response(null, { status: 302, headers: { location } });
const source = (answer: (url: string) => Response) => {
  const asked: { url: string; init: RequestInit }[] = [];
  const fetcher: Fetch = async (url, init) => {
    asked.push({ url, init });
    return answer(url);
  };
  return { ...createModelSource(fetcher), asked };
};

describe("the model source", () => {
  test("reads the two public pages with no credential and nothing about the host", async () => {
    const s = source((url) => md(url));
    expect(await s.models()).toBe(MODELS_URL);
    expect(await s.prices()).toBe(PRICES_URL);
    expect(Object.keys(s.asked[0]!.init.headers as object).sort()).toEqual(["accept", "user-agent"]);
    expect(s.asked[0]!.init.redirect).toBe("manual");
  });

  test("follows a redirect on the same site only, and not for ever", async () => {
    const moved = source((url) => (url === MODELS_URL ? to("/docs/en/moved.md") : md("ok")));
    expect(await moved.models()).toBe("ok");
    for (const where of ["https://evil.example/x.md", "http://platform.claude.com/x.md", "file:///etc/passwd"]) {
      const s = source(() => to(where));
      await expect(s.models()).rejects.toThrow("another site");
      expect(s.asked).toHaveLength(1);
    }
    await expect(source(() => to(MODELS_URL)).models()).rejects.toThrow("too many redirects");
  });

  test("refuses an error, a page that is not markdown, and one that is too big", async () => {
    await expect(source(() => md("x", { status: 503 })).models()).rejects.toThrow("HTTP 503");
    await expect(source(() => new Response("<html>", { headers: { "content-type": "text/html" } })).models()).rejects.toThrow("not markdown");
    await expect(source(() => md("x".repeat(1_000_001))).models()).rejects.toThrow("over 1000000 bytes");
  });
});
