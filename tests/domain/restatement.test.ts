import { describe, expect, test } from "bun:test";
import { restates } from "../../src/domain/restatement.ts";

describe("restates", () => {
  const a = "The deploy is green, the migration ran on both regions and the dashboard shows the new build since this morning.";
  const b = "Deploy is green: the migration ran on both regions, and the dashboard now shows the new build since this morning.";

  test("the same answer in slightly different words is a restatement", () => {
    expect(restates(a, b)).toBe(true);
    expect(restates(b, a)).toBe(true);
  });

  test("a short meta line is never a restatement", () => {
    expect(restates(a, "reacted.")).toBe(false);
    expect(restates("reacted.", a)).toBe(false);
  });

  test("a different answer of similar length is not", () => {
    expect(restates(a, "I could not reach the billing service, so the invoice export is still pending until someone restarts it.")).toBe(false);
  });
});
