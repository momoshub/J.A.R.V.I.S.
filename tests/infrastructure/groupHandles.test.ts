import { describe, expect, test } from "bun:test";
import { fetchGroupHandles, type SlackClient } from "../../src/infrastructure/slack/app.ts";

const clientWith = (apiCall?: SlackClient["apiCall"]): SlackClient =>
  ({ users: { info: async () => ({}) }, chatStream: () => ({}) as never, chat: { update: async () => ({}) }, ...(apiCall ? { apiCall } : {}) }) as SlackClient;

describe("fetchGroupHandles", () => {
  test("maps each group id to its handle from one usergroups.list", async () => {
    const calls: string[] = [];
    const client = clientWith(async (method) => {
      calls.push(method);
      return { ok: true, usergroups: [{ id: "S0FAKE1234", handle: "fake-team" }, { id: "S0FAKE5678" }, { handle: "no-id" }] };
    });
    const handles = await fetchGroupHandles(client, () => {});
    expect([...handles]).toEqual([["S0FAKE1234", "fake-team"]]);
    expect(calls).toEqual(["usergroups.list"]);
  });

  test("a missing scope gives no names and says which scope", async () => {
    const logs: string[] = [];
    const handles = await fetchGroupHandles(clientWith(async () => ({ ok: false, error: "missing_scope" })), (l) => void logs.push(l));
    expect(handles.size).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("missing_scope");
    expect(logs[0]).toContain("usergroups:read");
  });

  test("a thrown call never escapes, and a client without apiCall is quietly empty", async () => {
    const logs: string[] = [];
    const handles = await fetchGroupHandles(clientWith(async () => { throw new Error("ratelimited"); }), (l) => void logs.push(l));
    expect(handles.size).toBe(0);
    expect(logs[0]).toContain("ratelimited");
    expect((await fetchGroupHandles(clientWith(), () => {})).size).toBe(0);
  });
});
