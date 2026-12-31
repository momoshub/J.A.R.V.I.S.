import { describe, expect, test } from "bun:test";
import { loadOverview } from "../../web/src/overviewLoad.ts";

// Each read answers with a value tagged by its path, so a swapped destructure puts the wrong tag under a key.
const reads = (fail: readonly string[] = []) => {
  const seen: string[] = [];
  const read = async <T,>(path: string): Promise<T> => {
    seen.push(path);
    if (fail.some((f) => path.startsWith(f))) throw new Error(`${path} down`);
    return { from: path } as T;
  };
  return { read, seen };
};

describe("overview loader", () => {
  test("each key holds its own response", async () => {
    const { read, seen } = reads();
    const data = await loadOverview(read, "7");
    expect(data.overview).toEqual({ from: "overview" } as never);
    expect(data.model).toEqual({ from: "model" } as never);
    expect(data.stats).toEqual({ from: "stats?days=7" } as never);
    expect(seen.sort()).toEqual(["model", "overview", "stats?days=7"]);
  });

  test("a failed model or stats read hides that part only", async () => {
    const data = await loadOverview(reads(["model", "stats"]).read, "30");
    expect(data.overview).toEqual({ from: "overview" } as never);
    expect(data.model).toBeNull();
    expect(data.stats).toEqual({ recording: false, error: "stats?days=30 down" });
  });

  test("a failed overview read fails the page", async () => {
    await expect(loadOverview(reads(["overview"]).read, "30")).rejects.toThrow("overview down");
  });
});
