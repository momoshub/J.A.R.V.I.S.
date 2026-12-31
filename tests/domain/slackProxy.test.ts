import { describe, expect, test } from "bun:test";
import {
  SLACK_PROXY_METHODS,
  TOP_LEVEL_THREAD,
  allowedMethodNames,
  channelParamOf,
  checkSlackCall,
  isAuditedMethod,
  isSlackFileUrl,
  parseExtraMethods,
  refuseAsRead,
  refuseExtraMethod,
  serializeExtraMethods,
  type ExtraSlackMethods,
  type SlackScope,
} from "../../src/domain/slackProxy.ts";

const own = { channel: "C0TEST00001" };

describe("Slack proxy policy", () => {
  test("every allowlisted read passes, in any channel", () => {
    for (const method of SLACK_PROXY_METHODS.read) {
      const call = checkSlackCall(method, { channel: "C0OTHER0001" }, own);
      expect(call.ok).toBe(true);
    }
  });

  test("a method that is not on the allowlist is refused", () => {
    for (const method of ["chat.delete", "conversations.invite", "conversations.archive", "auth.test", "admin.users.remove", "users.list", "files.delete", "chat.scheduleMessage", "views.open", "usergroups.update"]) {
      const call = checkSlackCall(method, { channel: own.channel }, own);
      expect(call.ok).toBe(false);
      if (!call.ok) {
        expect(call.status).toBe(403);
        expect(call.error).toContain("method_not_allowed");
      }
    }
  });

  test("a prototype-chain name is not a method", () => {
    expect(checkSlackCall("constructor", {}, own).ok).toBe(false);
    expect(checkSlackCall("toString", {}, own).ok).toBe(false);
    expect(checkSlackCall("__proto__", {}, own).ok).toBe(false);
  });

  test("a write is scoped to the channel the turn runs in", () => {
    for (const [method, param] of [
      ["chat.postMessage", "channel"],
      ["chat.update", "channel"],
      ["reactions.add", "channel"],
      ["files.completeUploadExternal", "channel_id"],
      ["assistant.threads.setTitle", "channel_id"],
    ] as const) {
      expect(checkSlackCall(method, { [param]: own.channel, text: "hi" }, own).ok).toBe(true);
      const elsewhere = checkSlackCall(method, { [param]: "C0OTHER0001", text: "hi" }, own);
      expect(elsewhere.ok).toBe(false);
      if (!elsewhere.ok) expect(elsewhere.error).toContain("channel_not_allowed");
      // no channel at all is not a way around it
      expect(checkSlackCall(method, { text: "hi" }, own).ok).toBe(false);
    }
  });

  describe("a turn in a thread posts into it by default", () => {
    const inThread = { channel: "C0TEST00001", threadTs: "1700000000.000100" };
    const post = (params: Record<string, string>, scope = inThread) => {
      const call = checkSlackCall("chat.postMessage", { channel: scope.channel, ...params }, scope);
      if (!call.ok) throw new Error(call.error);
      return call.params;
    };

    test("chat.postMessage with no thread_ts gets the turn's thread", () => {
      expect(post({ text: "done" })).toEqual({ channel: "C0TEST00001", text: "done", thread_ts: "1700000000.000100" });
    });

    test("files.completeUploadExternal with no thread_ts gets it too", () => {
      const call = checkSlackCall("files.completeUploadExternal", { channel_id: inThread.channel, files: "[]" }, inThread);
      expect(call.ok && call.params.thread_ts).toBe("1700000000.000100");
    });

    test("a blank thread_ts counts as not given", () => {
      expect(post({ text: "done", thread_ts: "" }).thread_ts).toBe("1700000000.000100");
      expect(post({ text: "done", thread_ts: "  " }).thread_ts).toBe("1700000000.000100");
    });

    test("an explicit thread_ts is kept, even another thread of the same channel", () => {
      expect(post({ text: "done", thread_ts: "1600000000.000200" }).thread_ts).toBe("1600000000.000200");
    });

    test("thread_ts=none posts at the top level and is stripped before Slack", () => {
      const params = post({ text: "heads up", thread_ts: TOP_LEVEL_THREAD });
      expect(params).toEqual({ channel: "C0TEST00001", text: "heads up" });
      expect("thread_ts" in params).toBe(false);
      const upload = checkSlackCall("files.completeUploadExternal", { channel_id: inThread.channel, thread_ts: "none" }, inThread);
      expect(upload.ok && "thread_ts" in upload.params).toBe(false);
    });

    test("a turn that is not in a thread is left alone", () => {
      expect(post({ text: "hi" }, own as typeof inThread)).toEqual({ channel: "C0TEST00001", text: "hi" });
    });

    test("only new posts are defaulted: updates, reactions and reads pass through untouched", () => {
      for (const [method, params] of [
        ["chat.update", { channel: inThread.channel, ts: "1.1", text: "x" }],
        ["reactions.add", { channel: inThread.channel, timestamp: "1.1", name: "eyes" }],
        ["conversations.replies", { channel: "C0OTHER0001", ts: "1.1" }],
      ] as const) {
        const call = checkSlackCall(method, params, inThread);
        expect(call.ok && call.params).toEqual(params);
      }
    });

    test("the channel check still comes first", () => {
      const call = checkSlackCall("chat.postMessage", { channel: "C0OTHER0001", text: "x" }, inThread);
      expect(call.ok).toBe(false);
    });
  });

  test("a read-only ticket cannot write at all", () => {
    for (const method of SLACK_PROXY_METHODS.write) {
      const call = checkSlackCall(method, { channel: "C0TEST00001", channel_id: "C0TEST00001" }, {});
      expect(call.ok).toBe(false);
      if (!call.ok) expect(call.error).toContain("read_only_ticket");
    }
    expect(checkSlackCall("conversations.history", { channel: "C1" }, {}).ok).toBe(true);
  });

  test("the token is never taken from the caller, and file shares cannot fan out", () => {
    expect(checkSlackCall("users.info", { user: "U1", token: "xoxb-mine" }, own).ok).toBe(false);
    const fan = checkSlackCall("files.completeUploadExternal", { channel_id: own.channel, channels: "C0OTHER0001", files: "[]" }, own);
    expect(fan.ok).toBe(false);
  });

  test("listing is the public directory, not DMs and private groups", () => {
    expect(checkSlackCall("conversations.list", { types: "public_channel" }, own).ok).toBe(true);
    expect(checkSlackCall("conversations.list", {}, own).ok).toBe(true);
    expect(checkSlackCall("conversations.list", { types: "im,mpim,private_channel" }, own).ok).toBe(false);
  });

  test("parameters must be flat strings with sane names", () => {
    expect(checkSlackCall("users.info", { user: { nested: true } }, own).ok).toBe(false);
    expect(checkSlackCall("users.info", ["U1"], own).ok).toBe(false);
    expect(checkSlackCall("users.info", { "bad name": "x" }, own).ok).toBe(false);
    expect(checkSlackCall("users.info", { user: 7 as unknown as string }, own)).toEqual({ ok: true, method: "users.info", params: { user: "7" } });
    expect(checkSlackCall(undefined, {}, own).ok).toBe(false);
    expect(checkSlackCall("users.info", { text: "x".repeat(1_100_000) }, own).ok).toBe(false);
  });

  test("only Slack's own file urls are fetched", () => {
    expect(isSlackFileUrl("https://files.slack.com/files-pri/T1-F1/a.png")).toBe(true);
    expect(isSlackFileUrl("https://acme.slack.com/files-pri/T1-F1/a.png")).toBe(true);
    expect(isSlackFileUrl("https://files.slack.com/files-tmb/T1-F1-abc/a_360.png")).toBe(true);
    for (const bad of [
      "http://files.slack.com/files-pri/T1-F1/a.png",
      "https://files.slack.com/api/anything",
      "https://files.slack.com/",
      "https://files.slack.com.evil.example/a.png",
      "https://evil.example/files.slack.com/a.png",
      "https://acme.slack.com/messages/C1",
      "https://user:pw@files.slack.com/a.png",
      "https://files.slack.com:8443/a.png",
      "file:///etc/passwd",
      "not a url",
      undefined,
    ]) {
      expect(isSlackFileUrl(bad)).toBe(false);
    }
  });
});

describe("chat.update on an approval notice", () => {
  const scope = { channel: "C0TEST00001", threadTs: "1700000000.000100" };
  const isNotice = (channel: string, ts: string) => channel === "C0TEST00001" && ts === "55.5";

  test("is refused when the message is a stored notice, even in the turn's own channel", () => {
    const call = checkSlackCall("chat.update", { channel: scope.channel, ts: "55.5", text: "Dismiss" }, scope, isNotice);
    expect(call).toMatchObject({ ok: false, status: 403 });
    expect(!call.ok && call.error).toContain("message_not_allowed");
  });

  test("the turn's own messages are still editable", () => {
    const params = { channel: scope.channel, ts: "56.6", text: "progress 2/3" };
    const call = checkSlackCall("chat.update", params, scope, isNotice);
    expect(call.ok && call.params).toEqual(params);
  });

  test("other writes and reads on a notice's ts are not affected", () => {
    expect(checkSlackCall("reactions.add", { channel: scope.channel, timestamp: "55.5", name: "eyes" }, scope, isNotice).ok).toBe(true);
    expect(checkSlackCall("conversations.replies", { channel: scope.channel, ts: "55.5" }, scope, isNotice).ok).toBe(true);
  });
});

describe("chat.update outside the turn's channel", () => {
  const owner = { channel: "C0TEST00001", threadTs: "1700000000.000100", owner: true };
  const member = { channel: "C0TEST00001", threadTs: "1700000000.000100" };
  const away = { channel: "C0OTHER0001", ts: "77.7", text: "fixed" };

  test("an owner's turn passes it through, marked so the proxy checks who wrote the message", () => {
    const call = checkSlackCall("chat.update", away, owner);
    expect(call.ok && call.ownMessageIn).toEqual({ channel: "C0OTHER0001", ts: "77.7" });
    expect(call.ok && call.params).toEqual(away);
  });

  test("a turn that is not the owner's keeps the channel rule", () => {
    const call = checkSlackCall("chat.update", away, member);
    expect(call).toMatchObject({ ok: false, status: 403 });
    expect(!call.ok && call.error).toContain("channel_not_allowed");
  });

  test("the same channel is unchanged and needs no lookup", () => {
    const call = checkSlackCall("chat.update", { channel: owner.channel, ts: "77.7", text: "x" }, owner);
    expect(call.ok && call.ownMessageIn).toBeUndefined();
  });

  test("assistant.threads.setTitle: allowed in the turn's channel, refused elsewhere for a non-owner, passes cross-channel for the owner", () => {
    const params = { channel_id: "C0OTHER0001", thread_ts: "55.5", title: "Quarterly report" };
    expect(checkSlackCall("assistant.threads.setTitle", { ...params, channel_id: own.channel }, own)).toMatchObject({ ok: true });
    const refused = checkSlackCall("assistant.threads.setTitle", params, member);
    expect(refused).toMatchObject({ ok: false, status: 403 });
    expect(!refused.ok && refused.error).toContain("channel_not_allowed");
    const call = checkSlackCall("assistant.threads.setTitle", params, owner);
    expect(call.ok && call.params).toEqual(params);
    expect(call.ok && call.crossChannel).toBe(true);
  });

  describe("assistant.threads.setTitle needs a thread", () => {
    const inThread = { channel: "C0TEST00001", threadTs: "1700000000.000100" };
    const title = (params: Record<string, string>, scope: SlackScope = inThread) =>
      checkSlackCall("assistant.threads.setTitle", { channel_id: scope.channel ?? "C0TEST00001", title: "Report", ...params }, scope);

    test("with no thread_ts it gets the turn's thread", () => {
      const call = title({});
      expect(call.ok && call.params.thread_ts).toBe("1700000000.000100");
    });

    test("an explicit thread_ts is kept", () => {
      const call = title({ thread_ts: "1600000000.000200" });
      expect(call.ok && call.params.thread_ts).toBe("1600000000.000200");
    });

    test("thread_ts=none is refused with a 400, never stripped", () => {
      const call = title({ thread_ts: TOP_LEVEL_THREAD });
      expect(call).toMatchObject({ ok: false, status: 400 });
      expect(!call.ok && call.error).toContain("thread_ts_required");
    });

    test("an owner's call into another channel is not filled", () => {
      const call = title({ channel_id: "C0OTHER0001" }, { ...inThread, owner: true });
      expect(call.ok && call.params.thread_ts).toBeUndefined();
      expect(call.ok && call.crossChannel).toBe(true);
    });
  });

  test("an owner's reaction elsewhere passes, marked cross-channel; a non-owner's is refused", () => {
    const params = { channel: "C0OTHER0001", name: "eyes", timestamp: "77.7" };
    const call = checkSlackCall("reactions.add", params, owner);
    expect(call.ok && call.params).toEqual(params);
    expect(call.ok && call.crossChannel).toBe(true);
    expect(checkSlackCall("reactions.add", params, member).ok).toBe(false);
  });

  test("it needs a message to point at, and a stored notice elsewhere stays untouchable", () => {
    expect(checkSlackCall("chat.update", { channel: "C0OTHER0001", text: "x" }, owner).ok).toBe(false);
    const isNotice = (channel: string, ts: string) => channel === "C0OTHER0001" && ts === "77.7";
    const call = checkSlackCall("chat.update", away, owner, isNotice);
    expect(!call.ok && call.error).toContain("message_not_allowed");
  });
});

describe("an owner's post and upload outside the turn's channel", () => {
  const owner = { channel: "C0TEST00001", threadTs: "1700000000.000100", owner: true };
  const member = { channel: "C0TEST00001", threadTs: "1700000000.000100" };
  const elsewhere = "C0OTHER0001";

  test("chat.postMessage may name another channel and thread", () => {
    const params = { channel: elsewhere, thread_ts: "55.5", text: "hi" };
    const call = checkSlackCall("chat.postMessage", params, owner);
    expect(call.ok && call.params).toEqual(params);
    expect(call.ok && call.ownMessageIn).toBeUndefined();
  });

  test("files.completeUploadExternal may name another channel and thread", () => {
    const params = { channel_id: elsewhere, thread_ts: "55.5", files: "[]" };
    const call = checkSlackCall("files.completeUploadExternal", params, owner);
    expect(call.ok && call.params).toEqual(params);
  });

  test("the turn's own thread is not filled in for another channel, thread_ts=none is still stripped", () => {
    const top = checkSlackCall("chat.postMessage", { channel: elsewhere, text: "hi" }, owner);
    expect(top.ok && top.params.thread_ts).toBeUndefined();
    const none = checkSlackCall("files.completeUploadExternal", { channel_id: elsewhere, thread_ts: TOP_LEVEL_THREAD, files: "[]" }, owner);
    expect(none.ok && none.params.thread_ts).toBeUndefined();
  });

  test("a turn that is not the owner's is refused", () => {
    for (const [method, param] of [
      ["chat.postMessage", "channel"],
      ["files.completeUploadExternal", "channel_id"],
    ] as const) {
      const call = checkSlackCall(method, { [param]: elsewhere, thread_ts: "55.5" }, member);
      expect(call).toMatchObject({ ok: false, status: 403 });
      expect(!call.ok && call.error).toContain("channel_not_allowed");
    }
  });

  test("a user id or a channel name is no target, even for the owner", () => {
    for (const bad of ["U0OWNER0001", "W0OTHER0001", "general", "#general", "C0OTHER", "c0other0001"]) {
      for (const [method, param] of [
        ["chat.postMessage", "channel"],
        ["files.completeUploadExternal", "channel_id"],
        ["reactions.add", "channel"],
        ["chat.update", "channel"],
      ] as const) {
        const call = checkSlackCall(method, { [param]: bad, ts: "55.5", text: "x" }, owner);
        expect(call).toMatchObject({ ok: false, status: 403 });
        expect(!call.ok && call.error).toContain("channel_not_allowed");
      }
    }
  });

  test("a private channel and a DM id are targets, as for post", () => {
    for (const id of ["G0OTHER0001", "D0OTHER0001"]) {
      expect(checkSlackCall("chat.postMessage", { channel: id, text: "x" }, owner).ok).toBe(true);
    }
  });

  test("a read-only ticket stays read-only for the owner too", () => {
    expect(checkSlackCall("chat.postMessage", { channel: elsewhere, text: "x" }, { owner: true }).ok).toBe(false);
  });

  test("channels is refused for the owner, and a post naming no channel is still refused", () => {
    const fan = checkSlackCall("files.completeUploadExternal", { channel_id: elsewhere, channels: "C0OTHER0002", files: "[]" }, owner);
    expect(!fan.ok && fan.error).toContain("param_not_allowed");
    expect(checkSlackCall("files.completeUploadExternal", { channels: elsewhere, files: "[]" }, owner).ok).toBe(false);
    expect(checkSlackCall("chat.postMessage", { text: "x" }, owner).ok).toBe(false);
  });

  test("an owner's extra write passes elsewhere by its own channel param, a non-owner's is refused", () => {
    const extra: ExtraSlackMethods = [
      { method: "pins.add", kind: "write", channelParam: "channel" },
      { method: "bookmarks.add", kind: "write", channelParam: "channel_id" },
    ];
    const pin = checkSlackCall("pins.add", { channel: elsewhere, timestamp: "1.1" }, owner, undefined, extra);
    expect(pin.ok && pin.crossChannel).toBe(true);
    const mark = checkSlackCall("bookmarks.add", { channel_id: elsewhere, title: "t" }, owner, undefined, extra);
    expect(mark.ok && mark.crossChannel).toBe(true);
    const refused = checkSlackCall("pins.add", { channel: elsewhere, timestamp: "1.1" }, member, undefined, extra);
    expect(!refused.ok && refused.error).toContain("channel_not_allowed");
  });

  test("an owner's extra write naming a user id is refused too", () => {
    const extra: ExtraSlackMethods = [{ method: "pins.add", kind: "write", channelParam: "channel" }];
    expect(checkSlackCall("pins.add", { channel: "U0OWNER0001", timestamp: "1.1" }, owner, undefined, extra).ok).toBe(false);
  });

  test("an extra write cannot smuggle a second channel, channels, or a missing channel, even for the owner", () => {
    const extra: ExtraSlackMethods = [{ method: "bookmarks.add", kind: "write", channelParam: "channel_id" }];
    expect(checkSlackCall("bookmarks.add", { channel_id: elsewhere, channel: "C0OTHER0002" }, owner, undefined, extra).ok).toBe(false);
    expect(checkSlackCall("bookmarks.add", { channel_id: elsewhere, channels: elsewhere }, owner, undefined, extra).ok).toBe(false);
    expect(checkSlackCall("bookmarks.add", { title: "t" }, owner, undefined, extra).ok).toBe(false);
  });

  test("a write in the turn's own channel is not marked cross-channel", () => {
    const call = checkSlackCall("chat.postMessage", { channel: owner.channel, text: "x" }, owner);
    expect(call.ok && call.crossChannel).toBeUndefined();
  });
});

describe("methods the owner added", () => {
  const extra: ExtraSlackMethods = [
    { method: "users.list", kind: "read" },
    { method: "conversations.setTopic", kind: "write", channelParam: "channel" },
    { method: "conversations.setPurpose", kind: "write", channelParam: "channel" },
  ];

  test("an extra read passes in any channel, and is refused without being added", () => {
    expect(checkSlackCall("users.list", { limit: "5" }, own, undefined, extra).ok).toBe(true);
    const call = checkSlackCall("users.list", {}, own);
    expect(!call.ok && call.status).toBe(403);
    expect(!call.ok && call.error).toContain("method_not_allowed");
  });

  test("an extra write passes in the turn's channel only", () => {
    expect(checkSlackCall("conversations.setTopic", { channel: own.channel, topic: "x" }, own, undefined, extra).ok).toBe(true);
    const elsewhere = checkSlackCall("conversations.setPurpose", { channel: "C0OTHER0001", purpose: "x" }, own, undefined, extra);
    expect(!elsewhere.ok && elsewhere.error).toContain("channel_not_allowed");
    // no channel named at all is not "no channel to check"
    expect(checkSlackCall("conversations.setTopic", { topic: "x" }, own, undefined, extra).ok).toBe(false);
  });

  test("an extra write needs a ticket with a channel, even for the owner", () => {
    const readOnly = checkSlackCall("conversations.setTopic", { channel: "C0TEST00001" }, {}, undefined, extra);
    expect(!readOnly.ok && readOnly.error).toContain("read_only_ticket");
    expect(checkSlackCall("conversations.setTopic", { channel: "C0OTHER0001" }, { owner: true }, undefined, extra).ok).toBe(false);
  });

  test("the channel parameter is the one the entry names", () => {
    const byId: ExtraSlackMethods = [{ method: "conversations.mark", kind: "write", channelParam: "channel_id" }];
    expect(checkSlackCall("conversations.mark", { channel_id: own.channel }, own, undefined, byId).ok).toBe(true);
    expect(checkSlackCall("conversations.mark", { channel_id: "C0OTHER0001" }, own, undefined, byId).ok).toBe(false);
  });

  test("tokens and bad parameter names are refused for extras as for built-ins", () => {
    expect(checkSlackCall("users.list", { token: "xoxb-x" }, own, undefined, extra).ok).toBe(false);
    expect(checkSlackCall("users.list", { "bad name": "x" }, own, undefined, extra).ok).toBe(false);
  });

  test("a dangerous family is refused at add time and ignored even if the stored value names it", () => {
    for (const method of ["auth.test", "auth.revoke", "admin.teams", "apps.uninstall", "oauth.access", "tooling.tokens", "openid.connect"]) {
      expect(refuseExtraMethod(method)).toBeDefined();
    }
    const tampered: ExtraSlackMethods = [{ method: "auth.revoke", kind: "read" }, { method: "admin.teams", kind: "write", channelParam: "channel" }];
    expect(checkSlackCall("auth.revoke", {}, own, undefined, tampered).ok).toBe(false);
    expect(checkSlackCall("admin.teams", { channel: own.channel }, own, undefined, tampered).ok).toBe(false);
    expect(parseExtraMethods(JSON.stringify(tampered))).toEqual([]);
  });

  test("the name format is checked", () => {
    for (const bad of ["setTopic", "conversations.set.Topic", "Conversations.setTopic", "conversations.set_topic", "conversations.", "a b.c", ""]) {
      expect(refuseExtraMethod(bad)).toBeDefined();
    }
    expect(refuseExtraMethod("conversations.setTopic")).toBeUndefined();
  });

  test("a built-in cannot be redefined: an extra write named like a built-in read stays a read", () => {
    expect(refuseExtraMethod("users.info")).toContain("already built in");
    const sneaky: ExtraSlackMethods = [{ method: "chat.postMessage", kind: "read" }];
    // still the built-in write, still locked to the turn's channel
    expect(checkSlackCall("chat.postMessage", { channel: "C0OTHER0001", text: "x" }, own, undefined, sneaky).ok).toBe(false);
    const readOverWrite: ExtraSlackMethods = [{ method: "conversations.history", kind: "write", channelParam: "channel" }];
    expect(checkSlackCall("conversations.history", { channel: "C0OTHER0001" }, own, undefined, readOverWrite).ok).toBe(true);
  });

  test("removing an extra takes it away again; the built-ins stay", () => {
    const after = extra.filter((m) => m.method !== "conversations.setTopic");
    expect(checkSlackCall("conversations.setTopic", { channel: own.channel }, own, undefined, after).ok).toBe(false);
    expect(checkSlackCall("conversations.setPurpose", { channel: own.channel }, own, undefined, after).ok).toBe(true);
    expect(checkSlackCall("chat.postMessage", { channel: own.channel, text: "x" }, own, undefined, []).ok).toBe(true);
  });

  test("an extra write is audited, an extra read is not", () => {
    expect(isAuditedMethod("conversations.setTopic", extra)).toBe(true);
    expect(isAuditedMethod("conversations.setTopic")).toBe(false);
    expect(isAuditedMethod("users.list", extra)).toBe(false);
  });

  test("the stored value round-trips, and junk reads as empty", () => {
    expect(parseExtraMethods(serializeExtraMethods(extra))).toEqual(extra);
    expect(serializeExtraMethods([])).toBe("");
    for (const junk of [undefined, "", "not json", "{}", "[1,null,\"x\"]", '[{"method":"users.list","kind":"nope"}]', '[{"method":"x.y","kind":"write"}]', '[{"method":"x.y","kind":"write","channelParam":"Bad Name"}]']) {
      expect(parseExtraMethods(junk)).toEqual([]);
    }
    expect(parseExtraMethods('[{"method":"users.list","kind":"read"},{"method":"users.list","kind":"read"}]')).toHaveLength(1);
  });

  test("the prompt's list is built-in first, then the extras by kind", () => {
    expect(allowedMethodNames()).toEqual([...SLACK_PROXY_METHODS.read, ...SLACK_PROXY_METHODS.write]);
    const names = allowedMethodNames(extra);
    expect(names).toContain("conversations.setTopic");
    expect(names.indexOf("users.list")).toBe(SLACK_PROXY_METHODS.read.length);
    expect(names.slice(-2)).toEqual(["conversations.setTopic", "conversations.setPurpose"]);
  });

  test("a wrong channel parameter on an entry does not open other channels", () => {
    const wrong: ExtraSlackMethods = [{ method: "conversations.mark", kind: "write", channelParam: "channel_id" }];
    // the entry names channel_id, the method takes channel: the other channel must not slip through in `channel`
    const call = checkSlackCall("conversations.mark", { channel_id: own.channel, channel: "C0OTHER0001" }, own, undefined, wrong);
    expect(!call.ok && call.error).toContain("channel_not_allowed");
    expect(checkSlackCall("conversations.mark", { channel_id: own.channel, channel: own.channel }, own, undefined, wrong).ok).toBe(true);
    const wrongBoth: ExtraSlackMethods = [{ method: "conversations.mark", kind: "write", channelParam: "target" }];
    expect(checkSlackCall("conversations.mark", { target: own.channel, channel_id: "C0OTHER0001" }, own, undefined, wrongBoth).ok).toBe(false);
  });

  test("an extra write refuses `channels`", () => {
    const call = checkSlackCall("conversations.setTopic", { channel: own.channel, channels: "C0OTHER0001" }, own, undefined, extra);
    expect(!call.ok && call.error).toContain("param_not_allowed");
  });

  test("the audit line names the entry's own channel parameter", () => {
    expect(channelParamOf("conversations.mark", [{ method: "conversations.mark", kind: "write", channelParam: "channel_id" }])).toBe("channel_id");
    expect(channelParamOf("chat.postMessage")).toBe("channel");
    expect(channelParamOf("users.list", extra)).toBeUndefined();
  });

  test("a read that reads like a change is refused", () => {
    expect(refuseAsRead("chat.delete")).toBeDefined();
    expect(refuseAsRead("conversations.kick")).toBeDefined();
    expect(refuseAsRead("users.list")).toBeUndefined();
    expect(refuseAsRead("conversations.members")).toBeUndefined();
  });
});

describe("a fired watch's grant outside the turn's channel", () => {
  const TS = "1787122692.303399";
  const grant = (targets: { channel: string; threadTs?: string }[]) => ({
    channel: "C0TEST00001",
    threadTs: "1700000000.000100",
    grant: { watchId: 12, createdBy: "U0OWNER001", targets },
  });
  const wide = grant([{ channel: "C0TEAM00002" }]);
  const thread = grant([{ channel: "C0TEAM00001", threadTs: TS }]);

  test("a post, a reaction and an upload completion into a named target go through, marked with the watch id", () => {
    const post = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, wide);
    expect(post).toMatchObject({ ok: true, crossChannel: true, viaWatch: 12 });
    // the turn's own thread ts means nothing over there: it lands at the top level
    expect(post.ok && post.params.thread_ts).toBeUndefined();
    expect(checkSlackCall("reactions.add", { channel: "C0TEAM00002", timestamp: "1.1", name: "eyes" }, wide)).toMatchObject({ ok: true, viaWatch: 12 });
    expect(checkSlackCall("files.completeUploadExternal", { channel_id: "C0TEAM00002", files: "[]" }, wide)).toMatchObject({ ok: true, viaWatch: 12 });
  });

  test("the same watch writing to a channel it did not name is refused", () => {
    for (const [method, params] of [
      ["chat.postMessage", { channel: "C0OTHER0001", text: "x" }],
      ["reactions.add", { channel: "C0OTHER0001", timestamp: "1.1", name: "eyes" }],
      ["files.completeUploadExternal", { channel_id: "C0OTHER0001", files: "[]" }],
    ] as const) {
      const call = checkSlackCall(method, params, wide);
      expect(call.ok).toBe(false);
      if (!call.ok) {
        expect(call.status).toBe(403);
        expect(call.error).toContain("channel_not_allowed");
        expect(call.error).toContain("watch #12");
      }
    }
  });

  test("a user id is no target, even when a hand-edited grant lists it", () => {
    expect(checkSlackCall("chat.postMessage", { channel: "U0USER00001", text: "x" }, grant([{ channel: "U0USER00001" }])).ok).toBe(false);
  });

  test("it is not the owner: chat.update, added methods and the turn's own thread stay as for any other turn", () => {
    expect(checkSlackCall("chat.update", { channel: "C0TEAM00002", ts: "1.1", text: "x" }, wide).ok).toBe(false);
    const extra: ExtraSlackMethods = [{ method: "pins.add", kind: "write", channelParam: "channel" }];
    expect(checkSlackCall("pins.add", { channel: "C0TEAM00002", timestamp: "1.1" }, wide, undefined, extra).ok).toBe(false);
    // the turn's own channel works as ever, and defaults to its thread
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEST00001", text: "x" }, wide)).toMatchObject({ ok: true, params: { thread_ts: "1700000000.000100" } });
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, wide)).not.toHaveProperty("ownMessageIn");
  });

  test("a thread target holds the write to that thread", () => {
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00001", thread_ts: TS, text: "x" }, thread)).toMatchObject({ ok: true, viaWatch: 12, params: { thread_ts: TS } });
    for (const params of [{ channel: "C0TEAM00001", text: "x" }, { channel: "C0TEAM00001", thread_ts: TOP_LEVEL_THREAD, text: "x" }, { channel: "C0TEAM00001", thread_ts: "1.1", text: "x" }]) {
      expect(checkSlackCall("chat.postMessage", params, thread).ok).toBe(false);
    }
  });

  test("a turn with no grant and no owner bit keeps the channel rule, and the owner bit wins over a grant", () => {
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, { channel: "C0TEST00001" }).ok).toBe(false);
    const both = checkSlackCall("chat.postMessage", { channel: "C0OTHER0002", text: "x" }, { ...wide, owner: true });
    expect(both).toMatchObject({ ok: true, crossChannel: true });
    expect(both).not.toHaveProperty("viaWatch");
  });
});

describe("an owner-approved script loop's grant (no turn, no channel)", () => {
  // A script loop's ticket has no channel: without a grant every write is read_only_ticket (bug #113).
  const loop = { loopGrant: { loopId: 7, createdBy: "U0OWNER0001", targets: [{ channel: "C0TEAM00002" }] } };

  test("a top-level chat.postMessage into its approved channel goes through, marked with the loop id", () => {
    const post = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "on call this week: <@U0USER00001>" }, loop);
    expect(post).toMatchObject({ ok: true, crossChannel: true, viaLoop: 7 });
    expect(post).not.toHaveProperty("viaWatch");
    // thread_ts=none is a deliberate top-level post: stripped, never sent
    const none = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", thread_ts: TOP_LEVEL_THREAD }, loop);
    expect(none).toMatchObject({ ok: true, viaLoop: 7 });
    expect(none.ok && none.params.thread_ts).toBeUndefined();
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", thread_ts: " " }, loop)).toMatchObject({ ok: true, viaLoop: 7 });
  });

  test("another channel, a thread, a broadcast or a DM/user target is refused", () => {
    for (const params of [
      { channel: "C0OTHER0001", text: "x" },
      { channel: "C0TEAM00002", text: "x", thread_ts: "1787122692.303399" },
      { channel: "C0TEAM00002", text: "x", reply_broadcast: "true" },
      { channel: "U0USER00001", text: "x" },
      { channel: "D0USER00001", text: "x" },
      { text: "x" },
    ]) {
      const call = checkSlackCall("chat.postMessage", params, loop);
      expect(call.ok).toBe(false);
      if (!call.ok) expect(call.status).toBe(403);
    }
    const other = checkSlackCall("chat.postMessage", { channel: "C0OTHER0001", text: "x" }, loop);
    expect(!other.ok && other.error).toContain("loop #7");
  });

  test("no edit, reaction, upload, title or added write method, even into its own channel", () => {
    const extra: ExtraSlackMethods = [{ method: "pins.add", kind: "write", channelParam: "channel" }];
    for (const [method, params] of [
      ["chat.update", { channel: "C0TEAM00002", ts: "1.1", text: "x" }],
      ["reactions.add", { channel: "C0TEAM00002", timestamp: "1.1", name: "eyes" }],
      ["files.getUploadURLExternal", { filename: "a.txt", length: "1" }],
      ["files.completeUploadExternal", { channel_id: "C0TEAM00002", files: "[]" }],
      ["assistant.threads.setTitle", { channel_id: "C0TEAM00002", thread_ts: "1.1", title: "x" }],
      ["pins.add", { channel: "C0TEAM00002", timestamp: "1.1" }],
    ] as const) {
      const call = checkSlackCall(method, params, loop, undefined, extra);
      expect(call.ok).toBe(false);
      if (!call.ok) expect(call.error).toContain("read_only_ticket");
    }
  });

  test("reads work as on any ticket, and a ticket with no grant stays read-only", () => {
    expect(checkSlackCall("conversations.history", { channel: "C0OTHER0001" }, loop).ok).toBe(true);
    const plain = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, {});
    expect(!plain.ok && plain.error).toContain("read_only_ticket");
    // a grant with no targets opens nothing
    const empty = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, { loopGrant: { loopId: 7, createdBy: "U0OWNER0001", targets: [] } });
    expect(empty.ok).toBe(false);
  });

  test("a thread or review-ping target in a hand-built grant opens nothing: a loop grant is whole channels, top level only", () => {
    const odd = { loopGrant: { loopId: 7, createdBy: "U0OWNER0001", targets: [{ channel: "C0TEAM00003", threadTs: "1787122692.303399" }, { channel: "C0TEAM00004", ping: true as const }] } };
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00003", text: "x", thread_ts: "1787122692.303399" }, odd).ok).toBe(false);
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00003", text: "x" }, odd).ok).toBe(false);
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00004", text: "<@U0USER00001> review https://github.com/o/r/pull/1" }, odd).ok).toBe(false);
  });
});

describe("a script loop's grant: what else it never opens", () => {
  const loop = { loopGrant: { loopId: 7, createdBy: "U0OWNER0001", targets: [{ channel: "C0TEAM00002" }] } };

  test("only the message parameters: no other name or icon on the post, no metadata or attachments", () => {
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", blocks: "[]", mrkdwn: "true", unfurl_links: "false", unfurl_media: "false" }, loop).ok).toBe(true);
    for (const extra of [{ username: "Payroll" }, { icon_url: "https://x.test/a.png" }, { icon_emoji: ":bank:" }, { as_user: "true" }, { metadata: "{}" }, { attachments: "[]" }, { link_names: "1" }]) {
      expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", ...extra }, loop).ok).toBe(false);
    }
  });

  test("no @channel / @here / @everyone, in text or blocks; a user mention is fine", () => {
    for (const text of ["<!channel>", "hi <!here>", "<!everyone|everyone>", "<!HERE>"]) {
      expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text }, loop).ok).toBe(false);
    }
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", blocks: '[{"text":"<!channel>"}]' }, loop).ok).toBe(false);
    expect(checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "on call: <@U0USER0001>" }, loop).ok).toBe(true);
  });

  test("blocks are read parsed: a rich_text broadcast element, a JSON-escaped <!channel> and unparseable blocks are refused (review round 2)", () => {
    const post = (blocks: string) => checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x", blocks }, loop).ok;
    const richBroadcast = JSON.stringify([{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "broadcast", range: "channel" }] }] }]);
    expect(post(richBroadcast)).toBe(false);
    expect(post(richBroadcast.replace('"broadcast"', '"BROADCAST"'))).toBe(false);
    expect(post('[{"type":"section","text":{"type":"mrkdwn","text":"\\u003c!channel> hi"}}]')).toBe(false);
    expect(post('[{"type":"section","text":{"type":"mrkdwn","text":"\\u003c!here|here> hi"}}]')).toBe(false);
    expect(post("[{not json")).toBe(false);
    // A plain rich_text post with a user mention still goes through.
    expect(post(JSON.stringify([{ type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: "U0USER0001" }, { type: "text", text: " is on call" }] }] }]))).toBe(true);
    expect(post("")).toBe(true);
  });

  test("a ticket WITH a channel ignores a loop grant: the grant is only for a turnless script run", () => {
    const call = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "x" }, { channel: "C0TEST00001", ...loop });
    expect(call.ok).toBe(false);
    expect(call).not.toHaveProperty("viaLoop");
  });
});
