import { describe, expect, test } from "bun:test";
import { createExtraWriteGrants } from "../../src/application/extraWriteGrants.ts";
import { EXTRA_GRANT_TTL_MS, type ExtraGrant } from "../../src/domain/extraWriteTarget.ts";

const G: ExtraGrant = { watchId: 5, target: { channel: "C0TEAM00002" }, text: "hello" };

const setup = () => {
  let now = 1_000;
  const grants = createExtraWriteGrants(() => now);
  return { grants, tick: (ms: number) => void (now += ms) };
};

describe("extra write grants", () => {
  test("one slot per turn: a second ask in the same turn is refused, another turn is not", () => {
    const { grants } = setup();
    expect(grants.reserve("turn-a")).toBe(true);
    expect(grants.reserve("turn-a")).toBe(false);
    expect(grants.reserve("turn-b")).toBe(true);
    expect(grants.reserve("")).toBe(false);
  });

  test("a slot given back before anything was granted can be taken again; a granted one cannot", () => {
    const { grants } = setup();
    grants.reserve("t");
    grants.cancel("t");
    expect(grants.reserve("t")).toBe(true);
    grants.grant("t", G);
    grants.cancel("t");
    expect(grants.reserve("t")).toBe(false);
    expect(grants.peek("t")).toEqual(G);
  });

  test("a grant is only for its own turn and is used once", () => {
    const { grants } = setup();
    grants.reserve("t");
    grants.grant("t", G);
    expect(grants.peek("other")).toBeUndefined();
    expect(grants.take("other")).toBe(false);
    expect(grants.take("t")).toBe(true);
    expect(grants.take("t")).toBe(false);
    expect(grants.peek("t")).toBeUndefined();
  });

  test("released after a call that clearly posted nothing, it can be used once more", () => {
    const { grants } = setup();
    grants.reserve("t");
    grants.grant("t", G);
    expect(grants.take("t")).toBe(true);
    grants.release("t");
    expect(grants.take("t")).toBe(true);
  });

  test("it expires after its TTL", () => {
    const { grants, tick } = setup();
    grants.reserve("t");
    grants.grant("t", G);
    tick(EXTRA_GRANT_TTL_MS - 1);
    expect(grants.peek("t")).toEqual(G);
    tick(1);
    expect(grants.peek("t")).toBeUndefined();
    expect(grants.take("t")).toBe(false);
  });

  test("granting needs the turn's reserved slot, and never replaces a grant", () => {
    const { grants } = setup();
    grants.grant("t", G);
    expect(grants.peek("t")).toBeUndefined();
    grants.reserve("t");
    grants.grant("t", G);
    grants.grant("t", { ...G, text: "other" });
    expect(grants.peek("t")?.text).toBe("hello");
  });
});
