import { describe, expect, test } from "bun:test";
import { adoptHashKey, captureKey, currentKey, forgetKey, forgetKeyIfSent, keyFromHash, NOT_SIGNED_IN, storedKey } from "../../web/src/dashboardKey.ts";

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

describe("dashboard key in the browser", () => {
  test("reads the secret from a #key= fragment and nothing else", () => {
    expect(keyFromHash("#key=abc123")).toBe("abc123");
    expect(keyFromHash("#other=1&key=abc")).toBe("abc");
    for (const none of ["", "#", "#key=", "#key=  ", "#keys=abc", "?key=abc"]) expect([none, keyFromHash(none)]).toEqual([none, undefined]);
  });

  test("a fragment is kept and the address bar is told to drop it; no fragment changes nothing", () => {
    const store = memory();
    expect(captureKey("#about", store)).toBe(false);
    expect(storedKey(store)).toBeUndefined();
    expect(captureKey("#key=s3cret", store)).toBe(true);
    expect(storedKey(store)).toBe("s3cret");
    expect(currentKey()).toBe("s3cret");
  });

  test("forgetting drops a stale key from storage and memory", () => {
    const store = memory();
    captureKey("#key=old", store);
    forgetKey(store);
    expect(storedKey(store)).toBeUndefined();
    expect(currentKey()).toBeUndefined();
  });

  test("blocked storage does not break the page: the key still serves this load", () => {
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
    expect(captureKey("#key=kept", blocked)).toBe(true);
    expect(currentKey()).toBe("kept");
    expect(storedKey(blocked)).toBeUndefined();
    expect(() => forgetKey(blocked)).not.toThrow();
  });

  test("a key next to other fragment params is found and kept; the address bar is still told to drop the fragment", () => {
    const store = memory();
    expect(keyFromHash("#section=a&key=tok&x=1")).toBe("tok");
    expect(captureKey("#a=1&key=tok2&b=2", store)).toBe(true);
    expect(storedKey(store)).toBe("tok2");
  });

  test("a key is trimmed, percent-decoded, and only the first key param counts", () => {
    expect(keyFromHash("#key=%20ab%20")).toBe("ab");
    expect(keyFromHash("#key=one&key=two")).toBe("one");
  });

  test("an empty or garbage hash captures nothing and leaves a stored key alone", () => {
    const store = memory();
    captureKey("#key=kept", store);
    for (const junk of ["", "#", "#key", "#key=", "#=", "#&&&", "#%zz", "key=abc", "#/route?key=abc", "#KEY=abc"]) {
      expect([junk, captureKey(junk, store)]).toEqual([junk, false]);
    }
    expect(storedKey(store)).toBe("kept");
  });

  test("a second capture (a link pasted into an open tab) replaces the old key in storage and memory", () => {
    const store = memory();
    captureKey("#key=old", store);
    expect(captureKey("#key=fresh", store)).toBe(true);
    expect(storedKey(store)).toBe("fresh");
    expect(currentKey()).toBe("fresh");
  });

  test("the 401 text names both ways in: the local helper, and --print --host for the tailnet", () => {
    expect(NOT_SIGNED_IN).toStartWith("Not signed in");
    expect(NOT_SIGNED_IN).toContain("bin/dashboard-open.sh");
    expect(NOT_SIGNED_IN).toContain("--print --host");
    expect(NOT_SIGNED_IN).toContain("paste");
  });

  test("a 401 for a request sent with an old key (or none) never wipes a newer key", () => {
    const store = memory();
    captureKey("#key=fresh", store);
    forgetKeyIfSent("old", store);
    forgetKeyIfSent(undefined, store);
    expect(storedKey(store)).toBe("fresh");
    expect(currentKey()).toBe("fresh");
    forgetKeyIfSent("fresh", store);
    expect(storedKey(store)).toBeUndefined();
    expect(currentKey()).toBeUndefined();
  });

  test("adoptHashKey keeps the key and rewrites the address without the fragment, keeping path and query", () => {
    const store = memory();
    const urls: string[] = [];
    const hist = { replaceState: (_s: null, _t: string, url: string) => void urls.push(url) };
    expect(adoptHashKey({ hash: "#key=abc", pathname: "/users", search: "?a=1" }, hist, store)).toBe(true);
    expect(urls).toEqual(["/users?a=1"]);
    expect(storedKey(store)).toBe("abc");
    expect(adoptHashKey({ hash: "#nothing", pathname: "/", search: "" }, hist, store)).toBe(false);
    expect(urls).toHaveLength(1);
  });
});
