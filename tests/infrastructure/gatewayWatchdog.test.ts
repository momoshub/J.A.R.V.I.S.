import { describe, expect, test } from "bun:test";
import { openInbox } from "../../src/infrastructure/inbox/inboxRepo.ts";
import { startGateway, type GatewaySocket } from "../../src/infrastructure/slack/gateway.ts";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A socket whose start() the test controls: it never settles, rejects or resolves on demand. */
const fakeSocket = (start: () => Promise<unknown>): GatewaySocket => ({
  on: () => undefined,
  start,
  disconnect: async () => undefined,
});

const setup = (start: () => Promise<unknown>) => {
  const inbox = openInbox(":memory:");
  const beats: string[] = [];
  const lines: string[] = [];
  const exits: number[] = [];
  const config = {
    appToken: "xapp-test",
    inbox: { ...inbox, heartbeat: (s: { state: string }) => void beats.push(s.state) } as typeof inbox,
    graceMs: 60,
    beatMs: 10,
    log: (l: string) => void lines.push(l),
    exit: (code: number) => void exits.push(code),
    client: fakeSocket(start),
  };
  return { config, beats, lines, exits };
};

describe("gateway watchdog", () => {
  test("start() that never settles: the watchdog still runs and exits once after the grace", async () => {
    const { config, exits, lines } = setup(() => new Promise<never>(() => undefined));
    void startGateway(config);
    await wait(30);
    expect(exits).toEqual([]);
    await wait(150);
    expect(exits).toEqual([1]);
    expect(lines.some((l) => l.includes("giving up"))).toBe(true);
    expect(lines.some((l) => l.includes("listening via Socket Mode"))).toBe(false);
  });

  test("start() that rejects: the error propagates, the interval is cleared, no exit", async () => {
    const { config, exits, beats } = setup(async () => {
      throw new Error("dns down");
    });
    await expect(startGateway(config)).rejects.toThrow("dns down");
    const seen = beats.length;
    await wait(120);
    expect(beats.length).toBe(seen);
    expect(exits).toEqual([]);
  });

  test("happy path: one listening line, stop() clears the interval", async () => {
    const { config, exits, lines, beats } = setup(async () => undefined);
    const gateway = await startGateway(config);
    expect(lines.filter((l) => l.includes("listening via Socket Mode")).length).toBe(1);
    await wait(40);
    await gateway.stop();
    const seen = beats.length;
    await wait(120);
    expect(beats.length).toBe(seen);
    expect(exits).toEqual([]);
  });

  test("the heartbeat beats while start() is pending", async () => {
    let fail: (e: Error) => void = () => undefined;
    const { config, beats } = setup(() => new Promise<never>((_, reject) => void (fail = reject)));
    const started = startGateway({ ...config, graceMs: 60_000 });
    await wait(80);
    expect(beats.length).toBeGreaterThanOrEqual(3);
    fail(new Error("done"));
    await expect(started).rejects.toThrow("done");
  });
});
