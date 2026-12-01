import { describe, expect, test } from "bun:test";
import { captureKey, currentKey, forgetKey, keyFromHash, storedKey } from "../../web/src/dashboardKey.ts";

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
});
