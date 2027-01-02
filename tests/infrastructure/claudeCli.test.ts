import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backgroundCutOffNotice,
  OWNER_FALLBACK_COOLDOWN_MS,
  OWNER_FALLBACK_LINE,
  autocompactWindowEnv,
  createClaudeCliLlm,
  isReactCall,
  payerOf,
  renderPrompt,
  summarizeTool,
  usageOf,
} from "../../src/infrastructure/llm/claudeCli.ts";
import { isClaudeAuthError } from "../../src/domain/threadSession.ts";
import { NO_NEW_PR } from "../../src/domain/workerRoles.ts";
import type { PromptMessage } from "../../src/domain/types.ts";
import type { BillingContext, LlmStreamEvent, ToolTrace, ToolTraceSink } from "../../src/application/ports.ts";

// every test spawns a fake CLI process: under host load bun's 5s default flakes
setDefaultTimeout(30_000);

describe("renderPrompt", () => {
  test("a named speaker is tagged <@id:Name>, an unnamed one stays the bare tag", () => {
    const out = renderPrompt([
      { role: "user", content: "from a named one", speakerId: "U1", speakerName: "Sam Sample" },
      { role: "user", content: "from a bot", speakerId: "U2", speakerName: "Fake Bot", viaBot: true },
      { role: "user", content: "from an unknown", speakerId: "U3" },
      { role: "user", content: "newest", speakerId: "U1", speakerName: "Sam Sample" },
    ]);
    expect(out).toContain("<@U1:Sam Sample>: from a named one");
    expect(out).toContain("<@U2:Fake Bot> (via bot): from a bot");
    expect(out).toContain("<@U3>: from an unknown");
    expect(out).toContain("Respond to this newest message (from <@U1:Sam Sample>):");
  });

  test("empty window renders nothing", () => {
    expect(renderPrompt([])).toBe("");
  });

  test("single message asks for a reply and carries the sender tag", () => {
    const out = renderPrompt([{ role: "user", content: "hello", speakerId: "U1" }]);
    expect(out).toContain("hello");
    expect(out).toContain("(from <@U1>)");
  });

  test("a turn an allowlisted bot posted for a person is marked via bot, in the transcript and as the newest", () => {
    const out = renderPrompt(
      [
        { role: "user", content: "from the bot", speakerId: "U1", viaBot: true },
        { role: "user", content: "from the person", speakerId: "U1" },
        { role: "user", content: "newest, bot again", speakerId: "U1", viaBot: true },
      ],
      "Jarvis",
    );
    expect(out).toContain("<@U1> (via bot): from the bot");
    expect(out).toContain("<@U1>: from the person");
    expect(out).toContain("(from <@U1>, via bot)");
    expect(renderPrompt([{ role: "user", content: "hi", speakerId: "U1", viaBot: true }])).toContain("(from <@U1>, via bot)");
  });

  test("multi-turn attributes speakers by tag and labels the bot's turns", () => {
    const msgs: PromptMessage[] = [
      { role: "user", content: "hi", speakerId: "U1" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "how are you", speakerId: "U2" },
    ];
    const out = renderPrompt(msgs, "Jarvis");
    expect(out).toContain("<@U1>: hi");
    expect(out).toContain("Jarvis: hey");
    expect(out).toContain("Respond to this newest message (from <@U2>):");
    expect(out.trim().endsWith("how are you")).toBe(true);
  });

  test("defaults the assistant label when no name is given", () => {
    const out = renderPrompt(
      [
        { role: "user", content: "hi", speakerId: "U1" },
        { role: "assistant", content: "hey" },
        { role: "user", content: "yo", speakerId: "U1" },
      ],
    );
    expect(out).toContain("Assistant: hey");
  });

  test("falls back to User when a speaker id is missing", () => {
    const out = renderPrompt([
      { role: "user", content: "a" },
      { role: "user", content: "b" },
    ]);
    expect(out).toContain("User: a");
  });
});

// Fake `claude` binary so we can exercise spawn/parse without the real CLI.
const fakeBin = (script: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-"));
  const path = join(dir, "claude");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
};

describe("autocompactWindowEnv", () => {
  test("asks for a window 13k above the wanted compaction point, within what the CLI accepts", () => {
    expect(autocompactWindowEnv(200_000)).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "213000" });
    expect(autocompactWindowEnv(990_000)).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" });
    expect(autocompactWindowEnv(50_000)).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" });
  });
  test("0 or unset leaves the CLI's own default", () => {
    // toStrictEqual: toEqual treats an undefined property as missing, and the key's presence is what removes an inherited value at spawn
    expect(autocompactWindowEnv(0)).toStrictEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined });
    expect(autocompactWindowEnv(undefined)).toStrictEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined });
    expect("CLAUDE_CODE_AUTO_COMPACT_WINDOW" in autocompactWindowEnv(0)).toBe(true);
  });
});

describe("createClaudeCliLlm", () => {
  test("the spawned CLI gets the compaction window from the config, and none when it is off", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR="window=\${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-none}"\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const ask = { system: "sys", messages: [{ role: "user" as const, content: "hi" }] };
    expect(await createClaudeCliLlm({ binPath: bin, autocompactTokens: 200_000 }).complete(ask)).toBe("window=213000");
    expect(await createClaudeCliLlm({ binPath: bin, autocompactTokens: 0 }).complete(ask)).toBe("window=none");
  });

  test("parses the result field from json output", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"At your service."}'`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const out = await llm.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] });
    expect(out).toBe("At your service.");
  });

  test("with the seatbelt on the wrapper is the command, told which claude to run; off, claude is called directly", async () => {
    const reply = `echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$1"'"}'`;
    const real = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\n${reply.replace('"$1"', "real")}`);
    const wrapper = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\nR="wrapper bin=$JARVIS_CLAUDE_BIN nosession=$SEATBELT_NO_SESSION"\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`);
    const ask = { system: "sys", messages: [{ role: "user" as const, content: "hi" }] };
    expect(await createClaudeCliLlm({ binPath: real }).complete(ask)).toBe("real");
    expect(await createClaudeCliLlm({ binPath: real, seatbelt: { wrapper } }).complete(ask)).toBe(`wrapper bin=${real} nosession=1`);
  });

  describe("TURN_SANDBOX=container", () => {
    const work = mkdtempSync(join(tmpdir(), "cc-work-"));
    const checkout = mkdtempSync(join(tmpdir(), "cc-checkout-"));
    const ask = { system: "sys", messages: [{ role: "user" as const, content: "hi" }] };
    const nonOwner = { skipPermissions: false, cwd: work, allowedTools: ["Read"] };
    /** A fake `container` CLI: records its argv and the credentials it inherited, then answers like claude would. */
    const fakeContainer = () => {
      const rec = join(mkdtempSync(join(tmpdir(), "cc-rec-")), "rec");
      const bin = fakeBin(
        `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${rec}.args\nenv | grep -E '^(CLAUDE_CODE_OAUTH_TOKEN|JARVIS_RUN_TICKET|DASHBOARD_SECRET|SLACK_BOT_TOKEN)=' | sed 's/=.*//' | sort > ${rec}.env\ncat > ${rec}.stdin\necho '{"type":"result","subtype":"success","is_error":false,"result":"in the container"}'`,
      );
      return { bin, rec };
    };
    const runtime = (up = true, killed: string[] = []) => ({
      ensure: async () => {
        if (!up) throw new Error("container sandbox unavailable: the service is down");
        return "http://192.168.128.1:2010";
      },
      brokerUrl: () => (up ? "http://192.168.128.1:2010" : undefined),
      killTurn: async (name: string) => void killed.push(name),
      stateDirFor: (key: string) => join(work, "state", key),
      featuresPageDir: (): string | undefined => join(work, "state", ".features-page"),
      image: () => "jarvis-turn:1",
    });
    const cfg = (bin: string, real: string, rt = runtime()) => ({
      binPath: real,
      container: { runtime: rt, bin, network: "jarvis-turn-net", cpus: 2, memory: "2G", checkout, home: "/Users/bot", stateRoot: join(work, "state") },
    });

    test("a non-owner turn runs through `container run` on the host-only network, with only its mounts and its login by name", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      process.env.DASHBOARD_SECRET = "dash-secret-value";
      process.env.SLACK_BOT_TOKEN = "xoxb-value";
      process.env.CLAUDE_CODE_OAUTH_TOKEN = "login-value"; // the bot's own login
      try {
        const out = await createClaudeCliLlm(cfg(bin, real)).complete({ ...ask, policy: nonOwner, runTicket: "ticket-value" });
        expect(out).toBe("in the container");
        const args = readFileSync(`${rec}.args`, "utf8").trim().split("\n");
        const line = args.join(" ");
        expect(args[0]).toBe("run");
        expect(line).toContain("--network jarvis-turn-net");
        expect(line).toContain(`--mount type=bind,source=${work},target=${work}`);
        expect(line).toContain(`source=${checkout}/bin,target=${checkout}/bin,readonly`);
        expect(line).toContain(`source=${join(work, "state", ".features-page")},target=${checkout}/docs/reference,readonly`);
        expect(line).toContain("--cap-drop ALL");
        expect(args).toContain("jarvis-turn:1");
        expect(args[args.indexOf("jarvis-turn:1") + 1]).toBe("claude"); // the image's claude, not the host path
        expect(line).toContain("--strict-mcp-config");
        expect(line).toContain('{"mcpServers":{}}'); // no host MCP server in a container
        // credentials are inherited by name: never on the command line
        for (const secret of ["login-value", "ticket-value", "dash-secret-value", "xoxb-value"]) expect(line).not.toContain(secret);
        expect(args).toContain("CLAUDE_CODE_OAUTH_TOKEN");
        expect(args).toContain("JARVIS_RUN_TICKET");
        // and the client holds the login and ticket only: not the bot's other secrets
        expect(readFileSync(`${rec}.env`, "utf8").trim().split("\n")).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "JARVIS_RUN_TICKET"]);
        expect(readFileSync(`${rec}.stdin`, "utf8")).toContain("hi");
      } finally {
        delete process.env.DASHBOARD_SECRET;
        delete process.env.SLACK_BOT_TOKEN;
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      }
    });

    test("with no staged feature list the turn still runs, without that mount", async () => {
      const { bin, rec } = fakeContainer();
      expect(await createClaudeCliLlm(cfg(bin, bin, { ...runtime(), featuresPageDir: () => undefined })).complete({ ...ask, policy: nonOwner })).toBe("in the container");
      expect(readFileSync(`${rec}.args`, "utf8")).not.toContain("docs/reference");
    });

    test("bug #122: the image is read per spawn, so a turn after a switch starts in the new one without a restart", async () => {
      const { bin, rec } = fakeContainer();
      let image = "jarvis-turn:1";
      const llm = createClaudeCliLlm(cfg(bin, bin, { ...runtime(), image: () => image }));
      await llm.complete({ ...ask, policy: nonOwner });
      expect(readFileSync(`${rec}.args`, "utf8").split("\n")).toContain("jarvis-turn:1");
      image = "jarvis-turn:1-2.1.352";
      await llm.complete({ ...ask, policy: nonOwner });
      const args = readFileSync(`${rec}.args`, "utf8").split("\n");
      expect(args).toContain("jarvis-turn:1-2.1.352");
      expect(args).not.toContain("jarvis-turn:1");
    });

    test("the owner's turn (full access) and a host-login command never go in the container", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      const llm = createClaudeCliLlm({ ...cfg(bin, real), cwd: work });
      expect(await llm.complete({ ...ask, policy: { skipPermissions: true, cwd: work } })).toBe("on the host");
      expect(await llm.complete({ ...ask })).toBe("on the host"); // no policy: the adapter default is full access
      expect(await llm.complete({ ...ask, policy: nonOwner, useHostLogin: true })).toBe("on the host");
      expect(existsSync(`${rec}.args`)).toBe(false);
    });

    test("it fails closed: with the container down a non-owner turn does not run on the host", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\ntouch ${work}/RAN-ON-HOST\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      await expect(createClaudeCliLlm(cfg(bin, real, runtime(false))).complete({ ...ask, policy: nonOwner })).rejects.toThrow(/container sandbox unavailable/);
      expect(existsSync(join(work, "RAN-ON-HOST"))).toBe(false);
      expect(existsSync(`${rec}.args`)).toBe(false);
    });

    test("a policy that requires the container (the owner's playground) never runs on the host: no container mode, or a host-login spawn, refuses it", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\ntouch ${work}/PLAYGROUND-RAN-ON-HOST\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      const required = { ...nonOwner, requireContainer: true };
      // TURN_SANDBOX is not `container`: the reduced role would otherwise run on the host as if it were contained
      await expect(createClaudeCliLlm({ binPath: real, cwd: work }).complete({ ...ask, policy: required })).rejects.toThrow(/playground turn refused/);
      await expect(createClaudeCliLlm({ binPath: real, cwd: work, seatbelt: { wrapper: real } }).complete({ ...ask, policy: required })).rejects.toThrow(/playground turn refused/);
      // a host-login spawn would not be contained either
      await expect(createClaudeCliLlm(cfg(bin, real)).complete({ ...ask, policy: required, useHostLogin: true })).rejects.toThrow(/playground turn refused/);
      expect(existsSync(join(work, "PLAYGROUND-RAN-ON-HOST"))).toBe(false);
      expect(existsSync(`${rec}.args`)).toBe(false);
      // with the container on, the same policy runs in it, with the broker and no MCP
      expect(await createClaudeCliLlm(cfg(bin, real)).complete({ ...ask, policy: required })).toBe("in the container");
      expect(readFileSync(`${rec}.args`, "utf8")).toContain("--strict-mcp-config");
    });

    test("a broker outage does not fail a turn that gets no container: the owner's and a host-login turn still spawn on the host", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      const down = createClaudeCliLlm({ ...cfg(bin, real, runtime(false)), cwd: work });
      expect(await down.complete({ ...ask, policy: { skipPermissions: true, cwd: work } })).toBe("on the host");
      expect(await down.complete({ ...ask })).toBe("on the host");
      expect(await down.complete({ ...ask, policy: nonOwner, useHostLogin: true })).toBe("on the host");
      expect(existsSync(`${rec}.args`)).toBe(false);
    });

    test("a turn with no box never asks the runtime to bring the broker up", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin } = fakeContainer();
      let ensured = 0;
      const rt = { ...runtime(false), ensure: async () => (ensured++, "http://x") };
      expect(await createClaudeCliLlm({ ...cfg(bin, real, rt), cwd: work }).complete({ ...ask, policy: { skipPermissions: true, cwd: work } })).toBe("on the host");
      expect(ensured).toBe(0);
    });

    test("a refused mount fails the turn instead of running it: a working folder inside the bot's checkout root", async () => {
      const real = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"type":"result","subtype":"success","is_error":false,"result":"on the host"}'`);
      const { bin, rec } = fakeContainer();
      await expect(createClaudeCliLlm(cfg(bin, real)).complete({ ...ask, policy: { skipPermissions: false, cwd: checkout } })).rejects.toThrow(/refused mount/);
      expect(existsSync(`${rec}.args`)).toBe(false);
    });

    test("aborting a turn stops its VM by name (killing the client alone leaves it running)", async () => {
      const slow = fakeBin(`#!/usr/bin/env bash\ncat >/dev/null\nsleep 5`);
      const killed: string[] = [];
      const ac = new AbortController();
      const turn = createClaudeCliLlm(cfg(slow, slow, runtime(true, killed))).complete({ ...ask, policy: nonOwner, signal: ac.signal });
      setTimeout(() => ac.abort(), 300);
      await turn.catch(() => undefined);
      expect(killed).toHaveLength(1);
      expect(killed[0]).toMatch(/^jarvis-turn-[0-9a-f-]{36}$/);
    });
  });

  describe("bug #60: an aborted turn settles even when a descendant holds the pipe", () => {
    test("a signal that is already aborted before the call still settles in time", async () => {
      const bin = fakeBin("#!/usr/bin/env bash\ncat >/dev/null\n(trap '' TERM; sleep 30) &\nwait");
      const llm = createClaudeCliLlm({ binPath: bin, timeoutMs: 60_000 });
      const ac = new AbortController();
      ac.abort();
      const t0 = performance.now();
      await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], signal: ac.signal }).catch(() => undefined);
      expect(performance.now() - t0).toBeLessThan(10_000);
    }, 20_000);

    const ask = { system: "s", messages: [{ role: "user" as const, content: "hi" }] };
    const clients = {
      "plain sleep": "#!/usr/bin/env bash\ncat >/dev/null\nsleep 30",
      "a grandchild that outlives its parent": "#!/usr/bin/env bash\ncat >/dev/null\n(trap '' TERM; sleep 30) &\nwait",
    };
    for (const [name, script] of Object.entries(clients)) {
      for (const delay of [0, 300]) {
        for (const mode of ["complete", "stream"] as const) {
          test(`${mode}: ${name}, aborted after ${delay}ms`, async () => {
            const bin = fakeBin(script);
            const llm = createClaudeCliLlm({ binPath: bin, timeoutMs: 60_000 });
            const ac = new AbortController();
            const t0 = performance.now();
            const turn = mode === "complete" ? llm.complete({ ...ask, signal: ac.signal }) : llm.stream!({ ...ask, signal: ac.signal }, () => {});
            setTimeout(() => ac.abort(), delay);
            await turn.catch(() => undefined);
            expect(performance.now() - t0).toBeLessThan(10_000);
          }, 20_000);
        }
      }
    }
  });

  test("throws on an error result", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}'`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    await expect(
      llm.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/boom|error_during_execution/);
  });

  test("throws on a non-zero exit", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho 'nope' >&2\nexit 3`);
    const llm = createClaudeCliLlm({ binPath: bin });
    await expect(
      llm.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/exited with code 3/);
  });

  test("throws on non-json output", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho 'not json'`);
    const llm = createClaudeCliLlm({ binPath: bin });
    await expect(
      llm.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toThrow(/non-JSON/);
  });

  test("a policy model overrides the adapter's", async () => {
    // the fake echoes its own argv, so we can see which --model was passed
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nARGS="$*"\nif [[ "$ARGS" == *"--model haiku"* ]]; then R="haiku"; else R="$ARGS"; fi\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, model: "opus" });
    const out = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      policy: { skipPermissions: true, model: "haiku" },
    });
    expect(out).toBe("haiku");
  });

  test("the dashboard default sits between the policy model and the adapter's, read per run", async () => {
    // the fake answers with the value after --model, "none" without one
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR=none\nwhile [ $# -gt 0 ]; do if [ "$1" = "--model" ]; then R="$2"; fi; shift; done\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    let stored: string | undefined;
    const llm = createClaudeCliLlm({ binPath: bin, model: "opus", modelOverride: () => stored });
    const ask = (model?: string) =>
      llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy: { skipPermissions: true, ...(model ? { model } : {}) } });
    expect(await ask()).toBe("opus");
    stored = "sonnet";
    expect(await ask()).toBe("sonnet");
    expect(await ask("haiku")).toBe("haiku");
    stored = "  ";
    expect(await ask()).toBe("opus");
  });

  test("the default is read once per run: --model and the usage record never disagree", async () => {
    // the fake reports both models in modelUsage and echoes the --model it got
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR=none\nwhile [ $# -gt 0 ]; do if [ "$1" = "--model" ]; then R="$2"; fi; shift; done\n` +
        `echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\",\\"total_cost_usd\\":0.1,\\"usage\\":{},\\"modelUsage\\":{\\"claude-haiku-4-5\\":{},\\"claude-sonnet-5-5\\":{}}}"`,
    );
    for (const traced of [false, true]) {
      // each read answers differently: a second read would show up as haiku in the usage
      const answers = ["sonnet", "haiku", "haiku"];
      let reads = 0;
      const models: string[] = [];
      const llm = createClaudeCliLlm({
        binPath: bin,
        model: "opus",
        modelOverride: () => answers[reads++],
        onUsage: (u) => models.push(u.model),
        ...(traced ? { onToolTrace: () => {} } : {}),
      });
      const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
      expect([traced, out, reads, models]).toEqual([traced, "sonnet", 1, ["claude-sonnet-5-5"]]);
    }
  });

  test("a policy effort goes out as --effort, and nothing when unset", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nARGS="$*"\nif [[ "$ARGS" == *"--effort xhigh"* ]]; then R="effort"; else R="none"; fi\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const ask = (policy: { skipPermissions: boolean; effort?: "xhigh" }) =>
      llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy });
    expect(await ask({ skipPermissions: true, effort: "xhigh" })).toBe("effort");
    expect(await ask({ skipPermissions: true })).toBe("none");
  });

  test("agent definitions go out as one --agents JSON argument, asked per turn", async () => {
    // the fake echoes the argument after --agents
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR=none\nwhile [ $# -gt 0 ]; do if [ "$1" = "--agents" ]; then R=$(printf %s "$2" | base64 | tr -d '\\n'); fi; shift; done\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    let plan = "opus";
    const llm = createClaudeCliLlm({ binPath: bin, agents: () => ({ Plan: { description: "d", prompt: "p", model: plan } }) });
    const ask = async () =>
      JSON.parse(Buffer.from(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] }), "base64").toString());
    expect(await ask()).toEqual({ Plan: { description: "d", prompt: "p", model: "opus" } });
    plan = "sonnet";
    expect((await ask()).Plan.model).toBe("sonnet");

    expect(await createClaudeCliLlm({ binPath: bin }).complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe(
      "none",
    );
  });

  test("a named session passes its name to the CLI", async () => {
    // a thread's session is named after the thread, so another one can find it
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nARGS="$*"\nif [[ "$ARGS" == *"--name jarvis-C1-1.2"* ]]; then R="named"; else R="$ARGS"; fi\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const out = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      session: { id: "abc", resume: true, name: "jarvis-C1-1.2" },
    });
    expect(out).toBe("named");
  });

  test("a denial still reaches the CLI at full access", async () => {
    // the bug: disallowedTools used to be passed only in the sandboxed branch,
    // so a full-access role could reach a tool it was merely asked to avoid
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nARGS="$*"\nif [[ "$ARGS" == *"--disallowedTools"* && "$ARGS" == *"--dangerously-skip-permissions"* ]]; then R="both"; else R="$ARGS"; fi\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const out = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      policy: { skipPermissions: true, disallowedTools: ["mcp__claude_ai_Slack"] },
    });
    expect(out).toBe("both");
  });

  test("the no-new-PR denial of a ticket run becomes --disallowedTools at full access", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR=$(printf %s "$*" | base64 | tr -d '\\n')\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const argv = Buffer.from(
      await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy: { skipPermissions: true, disallowedTools: [...NO_NEW_PR] } }),
      "base64",
    ).toString();
    expect(argv).toContain("--dangerously-skip-permissions");
    const denied = argv.split("--disallowedTools ")[1] ?? "";
    for (const rule of ["Bash(gh pr create:*)", "Bash(gh pr edit:*)", "Bash(*github-app.sh pr-create*)", "Bash(*github-app.sh pr-edit*)", "Bash(gh api*/pulls -*)", "Bash(gh api*/pulls)", `Bash(*github-app.sh" pr-create*)`, `Bash(*github-app.sh" pr-edit*)`]) expect(denied).toContain(rule);
  });

  test("a sandboxed policy is non-interactive: dontAsk + its allow-list, no bypass", async () => {
    // an off-list tool must be refused at once, never prompted for (nobody can answer)
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nR=$(printf %s "$*" | base64 | tr -d '\\n')\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, skipPermissions: true });
    const argv = async (policy: { skipPermissions: boolean; allowedTools?: string[] }) =>
      Buffer.from(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy }), "base64").toString();
    const sandboxed = await argv({ skipPermissions: false, allowedTools: ["Read", "Bash(cat:*)"] });
    expect(sandboxed).toContain("--permission-mode dontAsk");
    expect(sandboxed).toContain("--allowedTools Read Bash(cat:*)");
    expect(sandboxed).not.toContain("--dangerously-skip-permissions");
    const full = await argv({ skipPermissions: true });
    expect(full).toContain("--dangerously-skip-permissions");
    expect(full).not.toContain("--permission-mode");
  });

  test("the spawned CLI keeps the bot's own login: there is no per-caller token to replace it", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$CLAUDE_CODE_OAUTH_TOKEN\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    // the bot's own credential is in the environment, as it is in production
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-bots-own";
    try {
      const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
      expect(out).toBe("sk-ant-oat01-bots-own");
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  test("a connector task runs on the host login, with the bot's token removed", async () => {
    // a `claude setup-token` credential carries no claude.ai connector
    // authorisation - zero mcp__ tools under one - so the one task that needs a
    // connector has to run on the host session. Omitting the token is not
    // enough: the bot's own is in process.env and would still win.
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$CLAUDE_CODE_OAUTH_TOKEN]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-bots-own";

    const host = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      useHostLogin: true,
    });
    expect(host).toBe("[]"); // nothing in the child's environment

    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  });

  test("a bot turn loads no claude.ai connectors and none of the unauthenticated servers", async () => {
    // datadog and figma were unauthenticated, so the CLI injected a needs-auth
    // notice mid-turn and the model wrote it into a Slack reply. The env var
    // drops the claude.ai connectors; --strict-mcp-config with the host's own
    // servers minus the denylist drops the rest, and keeps notion/db servers.
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claudejson-"));
    const claudeJsonPath = join(dir, "claude.json");
    writeFileSync(
      claudeJsonPath,
      JSON.stringify({ mcpServers: { figma: { type: "http" }, datadog: { type: "http" }, notion: { type: "http" }, "acme-pg-prod": { command: "x" } } }),
    );
    // prints the env var, then the argument after --mcp-config, then whether --strict-mcp-config came after it
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\nC=none; S=no\nwhile [ $# -gt 0 ]; do if [ "$1" = "--mcp-config" ]; then C=$(printf %s "$2" | base64 | tr -d '\\n'); fi; if [ "$1" = "--strict-mcp-config" ]; then S=yes; fi; shift; done\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$ENABLE_CLAUDEAI_MCP_SERVERS $S $C\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, claudeJsonPath });
    const [flag, strict, cfg] = (await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).split(" ");
    expect(flag).toBe("false");
    expect(strict).toBe("yes");
    const servers = JSON.parse(Buffer.from(cfg!, "base64").toString()).mcpServers;
    expect(Object.keys(servers)).toEqual(["datadog", "notion", "acme-pg-prod"]);
    // the stdio server runs behind the lazy proxy, the http one is untouched
    expect(servers["acme-pg-prod"].args).toEqual([
      "--no-env-file", expect.stringContaining("mcp-lazy-proxy.ts"), "--name", "acme-pg-prod", "--cache-dir", expect.stringContaining("mcp-schema-cache"), "--", "x",
    ]);
    expect(servers.notion).toEqual({ type: "http" });

    // a role that may not use a database server does not get it started at all
    const sandboxed = (await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy: { skipPermissions: false, disallowedTools: ["mcp__acme-pg-prod"] } })).split(" ");
    expect(Object.keys(JSON.parse(Buffer.from(sandboxed[2]!, "base64").toString()).mcpServers)).toEqual(["datadog", "notion"]);
  });

  test("a host-login spawn keeps the account's connectors: no env var, no strict config", async () => {
    // read/ticket/note/close are the tasks that need them
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claudejson-"));
    const claudeJsonPath = join(dir, "claude.json");
    writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { notion: {} } }));
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$ENABLE_CLAUDEAI_MCP_SERVERS][$(printf '%s' "$*" | tr -d '\\"\\\\')]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, claudeJsonPath });
    const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], useHostLogin: true });
    expect(out.startsWith("[]")).toBe(true);
    expect(out).not.toContain("--strict-mcp-config");
    expect(out).not.toContain("--mcp-config");
  });

  test("an owner-ticketed spawn runs on the host login with the connectors: not strict, figma stubbed, Slack connector denied", async () => {
    // --strict-mcp-config drops the claude.ai connectors (measured), so an owner turn must not pass it
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claudejson-"));
    const claudeJsonPath = join(dir, "claude.json");
    writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { figma: { type: "http" }, datadog: { type: "http" }, "acme-pg-prod": { command: "x" } } }));
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$(printf '%s' "[$ENABLE_CLAUDEAI_MCP_SERVERS][$CLAUDE_CODE_OAUTH_TOKEN][$JARVIS_OWNER_TICKET][$JARVIS_OWNER_API_URL][$BOT_MCP_DENY] $*" | base64 | tr -d '[:space:]')\\"}"`,
    );
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-bots";
    try {
      const ended: string[] = [];
      const llm = createClaudeCliLlm({
        binPath: bin,
        claudeJsonPath,
        ownerApiUrl: "http://127.0.0.1:1/api/owner-ticket",
        ownerTicket: (bill) => (bill?.actor === "UOWNER" ? { token: "jvow_t", end: () => void ended.push("jvow_t") } : undefined),
      });
      const full = { skipPermissions: true, disallowedTools: ["Bash(aws logs:*)"] };
      const ask = async (params: Record<string, unknown>): Promise<string> =>
        Buffer.from(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], ...params }), "base64").toString();
      const out = await ask({ policy: full, bill: { actor: "UOWNER", kind: "chat" } });
      expect(out.startsWith("[][][jvow_t][http://127.0.0.1:1/api/owner-ticket][")).toBe(true);
      expect(out).not.toContain("--strict-mcp-config");
      expect(out).toContain("--disallowedTools mcp__claude_ai_Slack");
      // the mcp CLI is held to the same denial
      expect(out).toContain('mcp__claude_ai_Slack"]');
      const cfg = JSON.parse(out.split("--mcp-config ")[1]!.split(" ")[0]!).mcpServers;
      expect(cfg.figma).toEqual({ type: "stdio", command: "/usr/bin/false", args: [] });
      expect(cfg.datadog).toEqual({ type: "http" });
      expect(cfg["acme-pg-prod"].args).toContain("--");
      // the ticket ends with the process
      expect(ended).toEqual(["jvow_t"]);

      // anyone else, a restricted turn and a preset host-login run get no owner access
      for (const params of [
        { policy: full, bill: { actor: "UOTHER", kind: "chat" } },
        { policy: { skipPermissions: false }, bill: { actor: "UOWNER", kind: "chat" } },
      ]) {
        const o = await ask(params);
        expect(o.startsWith("[false]")).toBe(true);
        expect(o).toContain("--strict-mcp-config");
        expect(o).not.toContain("claude_ai_Slack");
        expect(o).toContain("[]["); // no owner ticket
      }
      const preset = await ask({ policy: full, bill: { actor: "UOWNER", kind: "chat" }, useHostLogin: true });
      expect(preset.startsWith("[][][][][")).toBe(true); // host login, but no owner ticket of its own
      expect(preset).not.toContain("--mcp-config");
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  });

  test("a host-login spawn drops a connector switch-off inherited from the parent env", async () => {
    // the host process can itself run inside a bot turn, which sets it to false
    const prev = process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
    process.env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";
    try {
      const bin = fakeBin(
        `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$ENABLE_CLAUDEAI_MCP_SERVERS]\\"}"`,
      );
      const llm = createClaudeCliLlm({ binPath: bin });
      expect(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], useHostLogin: true })).toBe("[]");
      expect(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[false]");
    } finally {
      if (prev === undefined) delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
      else process.env.ENABLE_CLAUDEAI_MCP_SERVERS = prev;
    }
  });

  test("the agent guard rides chat turns only, not a command", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$(printf '%s' "$*" | grep -c -- --settings)]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, claudeJsonPath: join(tmpdir(), "does-not-exist.json") });
    const ask = (kind: string) =>
      llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], bill: { actor: "U1", kind } });
    expect(await ask("chat")).toBe("[1]");
    expect(await ask("review")).toBe("[0]");
  });

  test("an unreadable host config leaves MCP config alone instead of loading nothing", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$ENABLE_CLAUDEAI_MCP_SERVERS][$(printf '%s' "$*" | tr -d '\\"\\\\')]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin, claudeJsonPath: join(tmpdir(), "does-not-exist.json") });
    const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    expect(out.startsWith("[false]")).toBe(true);
    expect(out).not.toContain("--strict-mcp-config");
  });

  test("this turn's command ticket travels in the environment, not the prompt", async () => {
    // a thread holds one long-lived session, so a ticket written into the prompt
    // is one the model eventually retypes from memory - dead by then, and
    // belonging to whoever was speaking at the time. An environment cannot be
    // stale: it was set when this turn began.
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$JARVIS_RUN_TICKET]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    // run from inside a turn or a worker (as Jarvis does before a restart), the suite inherits that turn's
    // ticket: the spawn must not hand it down (bug #108)
    const inherited = process.env.JARVIS_RUN_TICKET;
    process.env.JARVIS_RUN_TICKET = "tkt-from-a-parent-turn";
    try {
      const withTicket = await llm.complete({
        system: "s",
        messages: [{ role: "user", content: "hi" }],
        runTicket: "tkt-this-turn",
      });
      expect(withTicket).toBe("[tkt-this-turn]");

      // and a turn that may not run commands hands down nothing at all
      const without = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
      expect(without).toBe("[]");
    } finally {
      if (inherited === undefined) delete process.env.JARVIS_RUN_TICKET;
      else process.env.JARVIS_RUN_TICKET = inherited;
    }
  });

  describe("secrets stay out of the turn's environment", () => {
    // what a turn could read out of its own environment: how many secret values it holds, plus the few it should
    const probe = () =>
      fakeBin(
        `#!/usr/bin/env bash\ncat > /dev/null\nHITS=$(env | grep -c 'xoxb-test-bot-token\\|xapp-test-app-token\\|sk-ant-api-test-key\\|hook-secret-test\\|aws-secret-test' || true)\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"hits=$HITS oauth=[$CLAUDE_CODE_OAUTH_TOKEN] slack=[$JARVIS_SLACK_TICKET] dash=[$DASHBOARD_PORT] grafana=[$GRAFANA_TOKEN]\\"}"`,
      );
    const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>) => {
      const before: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(vars)) {
        before[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      try {
        await fn();
      } finally {
        for (const [k, v] of Object.entries(before)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    };
    const BOT_ENV = {
      SLACK_BOT_TOKEN: "xoxb-test-bot-token",
      SLACK_APP_TOKEN: "xapp-test-app-token",
      ANTHROPIC_API_KEY: "sk-ant-api-test-key",
      GITHUB_APP_WEBHOOK_SECRET: "hook-secret-test",
      AWS_SECRET_ACCESS_KEY: "aws-secret-test",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-the-cli-login",
      DASHBOARD_PORT: "2002",
      GRAFANA_TOKEN: "glsa-needed-in-turns",
      JARVIS_SLACK_TICKET: undefined,
    };

    test("the spawned turn holds none of the bot's secret values, only the CLI's own login", async () => {
      await withEnv(BOT_ENV, async () => {
        const llm = createClaudeCliLlm({ binPath: probe() });
        const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
        // GRAFANA_TOKEN is secret-shaped and not named in the passthrough: withheld as well
        expect(out).toBe("hits=0 oauth=[sk-ant-oat01-the-cli-login] slack=[] dash=[2002] grafana=[]");
      });
    });

    test("the same holds for a host-login spawn and a streamed one", async () => {
      await withEnv(BOT_ENV, async () => {
        const llm = createClaudeCliLlm({ binPath: probe() });
        const host = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], useHostLogin: true });
        expect(host).toBe("hits=0 oauth=[] slack=[] dash=[2002] grafana=[]");
      });
    });

    test("an instance can keep a named secret-shaped variable", async () => {
      await withEnv(BOT_ENV, async () => {
        const llm = createClaudeCliLlm({ binPath: probe(), envPassthrough: ["GRAFANA_TOKEN"] });
        const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
        expect(out).toBe("hits=0 oauth=[sk-ant-oat01-the-cli-login] slack=[] dash=[2002] grafana=[glsa-needed-in-turns]");
      });
    });

    test("the turn gets a Slack ticket minted for its run, which ends with the process", async () => {
      await withEnv(BOT_ENV, async () => {
        const asked: (BillingContext | undefined)[] = [];
        const ended: string[] = [];
        const turns: (string | undefined)[] = [];
        const llm = createClaudeCliLlm({
          binPath: probe(),
          slackTicket: (bill, turn) => {
            asked.push(bill);
            turns.push(turn);
            return { token: "jvsl_this-turn", end: () => void ended.push("jvsl_this-turn") };
          },
        });
        const bill: BillingContext = { actor: "U0OWNER0001", kind: "chat", channel: "C0TEST00001", threadTs: "1.1" };
        const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], bill, runTicket: "jvrt_turn" });
        expect(out).toContain("slack=[jvsl_this-turn]");
        expect(out).toStartWith("hits=0");
        expect(asked).toEqual([bill]);
        // the turn's run ticket goes along, so what this process posts is filed under its turn
        expect(turns).toEqual(["jvrt_turn"]);
        // the process has exited by the time complete() returns; its ticket ends right behind it
        await Bun.sleep(50);
        expect(ended).toEqual(["jvsl_this-turn"]);
      });
    });

    test("no ticket is minted when the run has no channel, and an inherited one is never borrowed", async () => {
      await withEnv({ ...BOT_ENV, JARVIS_SLACK_TICKET: "jvsl_from-a-parent-turn" }, async () => {
        const llm = createClaudeCliLlm({ binPath: probe(), slackTicket: () => undefined });
        const out = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
        expect(out).toContain("slack=[]");
      });
    });

    test("a spawn run from a shell that holds another turn's tickets (an Orca worker) hands down none of them (bug #108)", async () => {
      const tickets = fakeBin(
        `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"run=[$JARVIS_RUN_TICKET] owner=[$JARVIS_OWNER_TICKET] ownerUrl=[$JARVIS_OWNER_API_URL] slack=[$JARVIS_SLACK_TICKET] slackUrl=[$JARVIS_SLACK_API_URL] file=[$JARVIS_RUN_TICKET_FILE]\\"}"`,
      );
      const inherited = {
        JARVIS_RUN_TICKET: "jvrt_parent",
        JARVIS_OWNER_TICKET: "jvow_parent",
        JARVIS_OWNER_API_URL: "http://127.0.0.1:1/api/owner-ticket",
        JARVIS_SLACK_TICKET: "jvsl_parent",
        JARVIS_SLACK_API_URL: "http://127.0.0.1:1/api/slack",
        JARVIS_RUN_TICKET_FILE: "/worker/own-ticket",
      };
      await withEnv({ ...BOT_ENV, ...inherited }, async () => {
        const llm = createClaudeCliLlm({
          binPath: tickets,
          ownerApiUrl: "http://127.0.0.1:2/api/owner-ticket",
          ownerTicket: (bill) => (bill?.actor === "UOWNER" ? { token: "jvow_own", end: () => {} } : undefined),
        });
        const ask = (params: Record<string, unknown>) => llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], ...params });
        const none = "run=[] owner=[] ownerUrl=[] slack=[] slackUrl=[] file=[/worker/own-ticket]";
        // anyone else's turn, and a preset host-login run: nothing of the parent's, only the worker's own file path
        expect(await ask({ policy: { skipPermissions: true }, bill: { actor: "UOTHER", kind: "chat" } })).toBe(none);
        expect(await ask({ useHostLogin: true })).toBe(none);
        // a turn's own tickets replace the parent's, never sit next to them
        expect(await ask({ policy: { skipPermissions: true }, bill: { actor: "UOWNER", kind: "chat" }, runTicket: "jvrt_own" })).toBe(
          "run=[jvrt_own] owner=[jvow_own] ownerUrl=[http://127.0.0.1:2/api/owner-ticket] slack=[] slackUrl=[] file=[/worker/own-ticket]",
        );
        // the Slack endpoint comes from the bot's turn env, after the clear
        const withUrl = createClaudeCliLlm({ binPath: tickets, turnEnv: async () => ({ JARVIS_SLACK_API_URL: "http://127.0.0.1:3/api/slack" }) });
        expect(await withUrl.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toContain("slackUrl=[http://127.0.0.1:3/api/slack]");
      });
    });
  });

  test("a turn whose terminal could not be built is told in ORCA_TERMINAL_STATUS, not left with a silent empty handle", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$ORCA_TERMINAL_STATUS]\\"}"`,
    );
    const broken = createClaudeCliLlm({
      binPath: bin,
      turnEnv: async () => {
        throw new Error("boom");
      },
    });
    expect(await broken.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toContain("unavailable");
    const ok = createClaudeCliLlm({ binPath: bin, turnEnv: async () => ({ ORCA_TERMINAL_STATUS: "created: term_new" }) });
    expect(await ok.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[created: term_new]");
  });

  test("every turn carries the bot's own Orca handle, never an inherited one", async () => {
    // a `claude -p` turn is no Orca pane, so `orca orchestration run-create`
    // refused it until the bot handed it a terminal of its own.
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$ORCA_TERMINAL_HANDLE]\\"}"`,
    );
    // the pane that started the bot leaves its own handle in the environment
    const before = process.env.ORCA_TERMINAL_HANDLE;
    process.env.ORCA_TERMINAL_HANDLE = "term_someone-elses-pane";
    try {
      let handle: string | undefined = "term_own";
      const llm = createClaudeCliLlm({ binPath: bin, turnEnv: async () => ({ ORCA_TERMINAL_HANDLE: handle }) });

      expect(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[term_own]");
      // Orca down: no handle at all, not the borrowed one
      handle = undefined;
      expect(await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[]");

      delete process.env.ORCA_TERMINAL_HANDLE;
      // a provider that throws costs the turn its handle, not the turn
      const broken = createClaudeCliLlm({
        binPath: bin,
        turnEnv: async () => {
          throw new Error("orca exploded");
        },
      });
      expect(await broken.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[]");
      // ...and an inherited handle is still removed rather than borrowed
      process.env.ORCA_TERMINAL_HANDLE = "term_someone-elses-pane";
      expect(await broken.complete({ system: "s", messages: [{ role: "user", content: "hi" }] })).toBe("[]");
    } finally {
      if (before === undefined) delete process.env.ORCA_TERMINAL_HANDLE;
      else process.env.ORCA_TERMINAL_HANDLE = before;
    }
  });

  test("a turn is told which session it is, so it never mistakes itself for another writer", async () => {
    // a long turn listing processes found `claude -p --resume <id>` in its own
    // repo, called it a rogue builder, and blocked asking to kill it - itself.
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$BOT_SESSION_ID]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    delete process.env.BOT_SESSION_ID;

    const inSession = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "hi" }],
      session: { id: "11111111-2222-3333-4444-555555555555", resume: true },
    });
    expect(inSession).toBe("[11111111-2222-3333-4444-555555555555]");

    const oneShot = await llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    expect(oneShot).toBe("[]");
  });

  test("a turn carries its access and its disallowed MCP servers for the `mcp` CLI to hold a call to", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"[$BOT_MCP_ACCESS]\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const ask = (policy: { skipPermissions: boolean }) => llm.complete({ system: "s", messages: [{ role: "user", content: "hi" }], policy });
    expect(await ask({ skipPermissions: true })).toBe("[full]");
    expect(await ask({ skipPermissions: false })).toBe("[sandbox]");
  });

  test("summarizeTool titles a Bash step `Run: <emoji> <description>`, never the command", () => {
    const out = summarizeTool("Bash", '{"command":"ls -la","description":"List files in current directory"}');
    expect(out.title).toBe("Run: 🏃 List files in current directory");
    expect(out.details).toBeUndefined();
    expect(out.command).toBe("ls -la");
  });

  test("summarizeTool hands the status card the description and what the step touched", () => {
    const bash = summarizeTool("Bash", '{"command":"cd x && cat a","description":"Read the linked thread"}');
    expect(bash.detail).toBe("Read the linked thread");
    expect(bash.target).toBeUndefined();
    expect(summarizeTool("Read", '{"file_path":"/a/b.ts"}').target).toBe("/a/b.ts");
    expect(summarizeTool("Grep", '{"pattern":"foo","path":"src"}').target).toBe("foo src");
    expect(summarizeTool("WebFetch", '{"url":"https://x.test/p"}').target).toBe("https://x.test/p");
    expect(summarizeTool("WebSearch", '{"query":"bun test"}').target).toBe("bun test");
    expect(summarizeTool("Read", "{}").target).toBeUndefined();
  });

  test("the finishing tool event carries the result, the opening one does not", async () => {
    const se = (event: unknown) => ({ type: "stream_event", event });
    const events = [
      se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Read" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file_path":"/a/b.ts"}' } }),
      se({ type: "content_block_stop", index: 0 }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "ENOENT: no such file" }] } },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const tools: { status: string; target?: string; output?: string }[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "tool") tools.push({ status: e.status, target: e.target, output: e.output });
    });
    expect(tools).toEqual([
      { status: "in_progress", target: "/a/b.ts", output: undefined },
      { status: "error", target: "/a/b.ts", output: "ENOENT: no such file" },
    ]);
  });

  test("summarizeTool does not fall back to the raw command without a description", () => {
    const out = summarizeTool("Bash", '{"command":"curl -H secret https://x"}');
    expect(out.title).toBe("Run: 🏃 Calling a URL");
    expect(out.title).not.toContain("secret");
    expect(out.details).toBeUndefined();
    expect(out.command).toBe("curl -H secret https://x");
    expect(summarizeTool("Bash", '{"command":"ls","description":"  "}').title).toBe("Run: 🏃 Listing files");
  });

  test("summarizeTool labels a described-less Bash step by its program, never its arguments", () => {
    const title = (command: string) => summarizeTool("Bash", JSON.stringify({ command })).title;
    expect(title("git push origin fix/x")).toBe("Run: 🏃 Running git");
    expect(title("gh pr view 12 --json state")).toBe("Run: 🏃 Using the GitHub CLI");
    expect(title("bun test tests/foo.test.ts")).toBe("Run: 🏃 Running tests");
    expect(title("bun run test")).toBe("Run: 🏃 Running tests");
    expect(title("bun run typecheck")).toBe("Run: 🏃 Checking types");
    expect(title("rg -n token src")).toBe("Run: 🏃 Searching files");
    expect(title("find . -name '*.ts'")).toBe("Run: 🏃 Searching files");
    expect(title("sed -n '1,20p' secrets.txt")).toBe("Run: 🏃 Reading a file");
    expect(title("tail -f /var/log/x")).toBe("Run: 🏃 Reading a file");
    expect(title("sqlite3 /Users/x/db.sqlite 'select 1'")).toBe("Run: 🏃 Running sqlite3");
  });

  test("summarizeTool skips cd, env assignments and wrappers, and names a script by its basename", () => {
    const title = (command: string) => summarizeTool("Bash", JSON.stringify({ command })).title;
    expect(title("cd /Users/x/repo && git status")).toBe("Run: 🏃 Running git");
    expect(title("FOO=bar BAZ='a b' gh api repos/o/r")).toBe("Run: 🏃 Using the GitHub CLI");
    expect(title("sudo git fetch")).toBe("Run: 🏃 Running git");
    expect(title("/Users/x/repo/bin/slack-react.sh C1 1.2 fire")).toBe("Run: 🏃 Running slack-react");
    expect(title("bash ./bin/merge-when-green.sh 12")).toBe("Run: 🏃 Running merge-when-green");
    expect(title('"$BOT_SLACK_CALL" chat.postMessage channel=C1 text=hi')).toBe("Run: 🏃 Calling Slack");
    expect(title("cat notes.md | grep todo")).toBe("Run: 🏃 Reading a file");
    expect(title("/Users/x/bin/slack-react.sh C1 1.2 fire")).not.toContain("/Users");
  });

  test("summarizeTool keeps `Running a command` when no program can be read", () => {
    const title = (command: string) => summarizeTool("Bash", JSON.stringify({ command })).title;
    expect(title("")).toBe("Run: 🏃 Running a command");
    expect(title("cd /tmp")).toBe("Run: 🏃 Running a command");
    expect(title("FOO=bar")).toBe("Run: 🏃 Running a command");
    expect(title('"$HOME_THING" --flag')).toBe("Run: 🏃 Running a command");
    expect(summarizeTool("Bash", "{}").title).toBe("Run: 🏃 Running a command");
    // A description still wins over the program.
    expect(summarizeTool("Bash", '{"command":"git push","description":"Push the branch"}').title).toBe("Run: 🏃 Push the branch");
  });

  test("summarizeTool never reads a quoted value or a wrapper option's value as the program", () => {
    const title = (command: string) => summarizeTool("Bash", JSON.stringify({ command })).title;
    expect(title("API_KEY='abc|hunter2' ./deploy.sh")).toBe("Run: 🏃 Running deploy");
    expect(title("PGPASSWORD='s3cr;Tpass' psql -h db")).toBe("Run: 🏃 Running psql");
    expect(title('cd "/Users/x/client acme; notes" && ls')).toBe("Run: 🏃 Listing files");
    expect(title('TOKEN="a b\nzz c" gh x')).toBe("Run: 🏃 Using the GitHub CLI");
    expect(title('X="a\\"; b" git status')).toBe("Run: 🏃 Running git");
    expect(title("echo 'open; quote")).toBe("Run: 🏃 Running a command");
    expect(title("sudo -u deploybot git pull")).toBe("Run: 🏃 Running a command");
    expect(title("env -u VAR git pull")).toBe("Run: 🏃 Running a command");
    expect(title("env A=1 B=2 git pull")).toBe("Run: 🏃 Running git");
    expect(title("KEY=$(echo abc def) gh api user")).toBe("Run: 🏃 Running a command");
    expect(title("TOKEN=$(op read op://acme-vault/prod/token) gh api user")).toBe("Run: 🏃 Running a command");
    expect(title("KEY=$(cat ~/.config/acme-token | tr -d x) gh api user")).toBe("Run: 🏃 Running a command");
    expect(title("KEY=`cat ~/.prod_key | head -1` gh api user")).toBe("Run: 🏃 Running a command");
    expect(title("X=$(echo a; hunter2) ls")).toBe("Run: 🏃 Running a command");
    expect(title("TOKEN=$(\nhunter2\n) gh x")).toBe("Run: 🏃 Running a command");
    expect(title("GH_TOKEN=$(gh auth token -u bot) gh pr view 37")).toBe("Run: 🏃 Running a command");
    expect(title('TOKEN="$(op read "op://acme/prod; sk-live-AbC123 x")" gh api user')).toBe("Run: 🏃 Running a command");
    expect(title('X="$(echo "a; hunter2 ok")" git status')).toBe("Run: 🏃 Running a command");
    expect(title('MSG="$(git log -1 --format="%s by %an")" && echo "$MSG"')).toBe("Run: 🏃 Running a command");
    expect(title("X='$(literal) `too`' git status")).toBe("Run: 🏃 Running git");
    expect(title("exec >/tmp/acme-q3-layoffs.log 2>&1")).toBe("Run: 🏃 Running a command");
    expect(title("</Users/kai/acme-q3-layoffs.txt wc -l")).toBe("Run: 🏃 Running a command");
    expect(title("2>/Users/kai/clients/acme-merger.txt git status")).toBe("Run: 🏃 Running a command");
    expect(title("&>/tmp/out.log git status")).toBe("Run: 🏃 Running a command");
    expect(title('files=(src/a.ts /Users/kai/clients/acme-merger.txt src/c.ts); wc -l "${files[@]}"')).toBe("Run: 🏃 Running a command");
    expect(title('arr[0]=/Users/kai/clients/acme-merger.txt; cat "${arr[0]}"')).toBe("Run: 🏃 Running a command");
    expect(title("PYTHONPATH+=:/Users/kai/clients/acme-merger python3 x.py")).toBe("Run: 🏃 Running a command");
    expect(title("PATH+=:/Users/kai/clients/acme-merger/bin && make")).toBe("Run: 🏃 Running a command");
    expect(title("cd /x >|/tmp/acme-q3-layoffs.log")).toBe("Run: 🏃 Running a command");
    expect(title("env A=1 SECRET_FILE=/Users/kai/acme-merger.txt")).toBe("Run: 🏃 Running a command");
    expect(title("exec {fd}>/tmp/acme-q3-layoffs.log")).toBe("Run: 🏃 Running a command");
    expect(title("X=$'it\\'s; /a/notes.sh x' Y=\\' git")).toBe("Run: 🏃 Running a command");
    expect(title("#/Users/kai/acme/file.sh\ngit status")).toBe("Run: 🏃 Running git");
    expect(title('"${BOT_SLACK_CALL}" chat.postMessage')).toBe("Run: 🏃 Calling Slack");
    expect(title("cd ~/clients/acme  # q3 layoffs | sk-live-AbC123\nls")).toBe("Run: 🏃 Listing files");
    expect(title("cd ~/repo  # build && deploy acme-merger\nmake")).toBe("Run: 🏃 Running make");
    expect(title("cd /repo   # acme-merger; layoffs list\ngit status")).toBe("Run: 🏃 Running git");
    expect(title("cd /repo # notes: acme | merger.txt")).toBe("Run: 🏃 Running a command");
    expect(title("git log --format=a#b | head")).toBe("Run: 🏃 Running git");
    expect(title("cd /repo <<EOF\n/Users/kai/acme-merger.txt\nEOF")).toBe("Run: 🏃 Running a command");
    expect(title("cat <<EOF > /tmp/x\nsecret-line here\nEOF")).toBe("Run: 🏃 Reading a file");
    expect(title("X=a\u00a0acme-merger.txt git")).toBe("Run: 🏃 Running a command");
    expect(title("cd ~/clients/acme &# q3 layoffs | sk-live-AbC123\nls")).toBe("Run: 🏃 Listing files");
    expect(title("cd /repo &# notes: acme | merger.txt")).toBe("Run: 🏃 Running a command");
    expect(title("cd /x && \\\n  /Users/kai/acme.sh")).toBe("Run: 🏃 Running acme");
  });

  test("summarizeTool points the card's details at the trace log line, never the command", () => {
    const spot = { file: "logs/threads/C1/1.2.jsonl", line: 7 };
    const out = summarizeTool("Bash", '{"command":"ls","description":"List files"}', spot);
    expect(out.details).toBe("log at: logs/threads/C1/1.2.jsonl - line 7");
    expect(out.details).not.toContain("ls -");
    expect(summarizeTool("Read", '{"file_path":"/x"}', spot).details).toBe("log at: logs/threads/C1/1.2.jsonl - line 7");
  });

  test("summarizeTool keeps the whole Bash command even when the description is clipped", () => {
    // A heredoc body pushes the real gh call far past any card length.
    const body = "x".repeat(400);
    const cmd = `cat > /tmp/r.md <<'EOF'\n${body}\nEOF\ngh pr review https://github.com/o/r/pull/1 --request-changes --body-file /tmp/r.md`;
    const out = summarizeTool("Bash", JSON.stringify({ command: cmd, description: "d".repeat(400) }));
    expect(out.title.length).toBeLessThanOrEqual(200);
    expect(out.command).toBe(cmd);
  });

  test("summarizeTool shortens the host's paths in a description", () => {
    const home = process.env.HOME ?? "/Users/x";
    const out = summarizeTool("Bash", JSON.stringify({ command: "x", description: `Search ${home}/Workspaces/acme-api` }));
    expect(out.title).toBe("Run: 🏃 Search $Workspaces/acme-api");
  });

  test("summarizeTool names each kind of step", () => {
    expect(summarizeTool("Read", '{"file_path":"/x"}')).toEqual({ title: "Tool: 📖 Reading a file", target: "/x" });
    expect(summarizeTool("Edit", '{"file_path":"/x"}').title).toBe("Tool: ✏️ Editing a file");
    expect(summarizeTool("WebSearch", '{"query":"q"}').title).toBe("Tool: 🌐 Searching the web");
    expect(summarizeTool("Agent", '{"description":"Review the diff","prompt":"p"}').title).toBe("Agent: 🧩 Review the diff");
    expect(summarizeTool("Agent", '{"description":"Try it","run_in_background":false}').title).toBe("FAgent: 🍴 Try it");
    expect(summarizeTool("Agent", '{"description":"Try it","run_in_background":true}').title).toBe("Agent: 🧩 Try it");
    expect(summarizeTool("Agent", '{"description":"Try it","subagent_type":"fork"}').title).toBe("Agent: 🧩 Try it");
    expect(summarizeTool("Task", '{"prompt":"p"}').title).toBe("Agent: 🧩 Running a helper agent");
    expect(summarizeTool("Skill", '{"skill":"jarvis-source"}').title).toBe("Skill: 📘 jarvis-source");
    expect(summarizeTool("Workflow", '{"script":"x"}').title).toBe("WAgent: 👷 Running a workflow");
    expect(summarizeTool("mcp__acme-pg-prod__execute_sql", '{"sql":"select 1"}')).toEqual({
      title: "MCP: 🔌 acme-pg-prod execute_sql",
    });
    expect(summarizeTool("mcp__claude_ai_Slack__slack_read_thread", "{}").title).toBe("MCP: 🔌 Slack slack_read_thread");
  });

  test("summarizeTool calls an Orca worker start a WAgent and keeps its command", () => {
    const cmd = "orca orchestration worker-start --spec x --agent claude --json";
    const out = summarizeTool("Bash", JSON.stringify({ command: cmd, description: "Start a reviewer worker" }));
    expect(out.title).toBe("WAgent: 👷 Start a reviewer worker");
    expect(out.command).toBe(cmd);
  });

  test("summarizeTool calls a worker start a WAgent even when its command mentions the learnings API", () => {
    const cmd = "orca orchestration worker-start --spec 'POST /api/learnings' --agent claude";
    expect(summarizeTool("Bash", JSON.stringify({ command: cmd })).title).toBe("WAgent: 👷 Starting a worker agent");
  });

  test("summarizeTool calls memory writes and reads Memory, and still keeps the command", () => {
    const cmd = "curl -s localhost:2002/api/learnings -d x";
    const out = summarizeTool("Bash", JSON.stringify({ command: cmd, description: "Save a learning" }));
    expect(out.title).toBe("Memory: 🧠 Save a learning");
    expect(out.command).toBe(cmd);
    expect(summarizeTool("Write", '{"file_path":"data/adapter-mirror/memory/NOTES.md"}').title).toBe("Memory: 🧠 Updating memory");
    expect(summarizeTool("Read", '{"file_path":"x/memory/NOTES.md"}').title).toBe("Memory: 🧠 Reading a memory note");
  });

  test("summarizeTool falls back to the tool name", () => {
    expect(summarizeTool("Weird", "not json").title).toBe("Tool: 🔧 Using Weird");
  });

  test("passes the rendered prompt to the binary on stdin", async () => {
    // The fake echoes back stdin inside the result so we can assert on it.
    const bin = fakeBin(
      `#!/usr/bin/env bash\nIN=$(cat)\nif [[ "$IN" == *"marker-xyz"* ]]; then R="seen"; else R="missing"; fi\necho "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"result\\":\\"$R\\"}"`,
    );
    const llm = createClaudeCliLlm({ binPath: bin });
    const out = await llm.complete({ system: "sys", messages: [{ role: "user", content: "marker-xyz" }] });
    expect(out).toBe("seen");
  });
});

// A fake `claude` that emits stream-json NDJSON events (built via JSON.stringify
// so there is no shell-escaping to get wrong).
const fakeStreamBin = (events: unknown[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-stream-"));
  const dataPath = join(dir, "events.ndjson");
  writeFileSync(dataPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const path = join(dir, "claude");
  writeFileSync(path, `#!/usr/bin/env bash\ncat > /dev/null\ncat ${dataPath}\n`);
  chmodSync(path, 0o755);
  return path;
};

const STREAM_EVENTS = [
  { type: "system", subtype: "init" },
  {
    type: "stream_event",
    event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Bash" } },
  },
  {
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } },
  },
  { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false }] } },
  { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
  { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } } },
  { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } } },
  { type: "result", subtype: "success", is_error: false, result: "Hello world" },
];

// The shapes the real CLI emits for a bogus CLAUDE_CODE_OAUTH_TOKEN (stream-json).
const retry401 = { type: "system", subtype: "api_retry", error_status: 401, error: "authentication_failed" };
const synthetic401 = {
  type: "assistant",
  error: "authentication_failed",
  message: { model: "<synthetic>", content: [{ type: "text", text: "Failed to authenticate. API Error: 401 OAuth access token is invalid." }] },
};
const result401 = (text = "Failed to authenticate. API Error: 401 OAuth access token is invalid.") => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 401,
  terminal_reason: "api_error",
  result: text,
});
const refusedEvents = [retry401, synthetic401, result401()];

const fakeEventsBin = (events: unknown[], exit: number): string => {
  const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-401-"));
  const dataPath = join(dir, "events.ndjson");
  writeFileSync(dataPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const path = join(dir, "claude");
  writeFileSync(path, `#!/usr/bin/env bash\ncat > /dev/null\ncat ${dataPath}\nexit ${exit}\n`);
  chmodSync(path, 0o755);
  return path;
};

const textBlock = (text: string): unknown[] => [
  { type: "stream_event", event: { type: "message_start" } },
  { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
  { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
  { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
];
const authTalk =
  "I traced it: the webhook handler returns 401 because the auth middleware rejects the signature, so the delivery fails to authenticate. " +
  "The invalid api key theory does not hold, the secret matches. ".repeat(10);

const askParams = { system: "s", messages: [{ role: "user" as const, content: "hi" }] };
const caught = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => new Error("resolved"),
    (e: unknown) => e,
  );

/** The same cases through each path that reads the CLI's output. */
const paths: Record<string, (events: unknown[], exit: number) => Promise<unknown>> = {
  stream: (events, exit) => caught(createClaudeCliLlm({ binPath: fakeEventsBin(events, exit) }).stream!(askParams, () => {})),
  "complete (traced)": (events, exit) =>
    caught(createClaudeCliLlm({ binPath: fakeEventsBin(events, exit), onToolTrace: () => {} }).complete(askParams)),
};
const settle = (events: unknown[], exit: number) =>
  Promise.all(
    Object.entries(paths).map(async ([name, run]) => [name, await run(events, exit)] as const),
  );

describe("the error of a non-zero exit", () => {
  const WARNING = '[claude-code:unrecognized_model] {"model":"claude-opus-9-9","query_source":"sdk"}';
  /** One run on each path: `out` on stdout, `err` on stderr, exit 1. */
  const failOn = async (out: string, err: string): Promise<Record<string, string>> => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-exit-"));
    writeFileSync(join(dir, "out"), out);
    writeFileSync(join(dir, "err"), err);
    const binPath = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\ncat ${join(dir, "out")}\ncat ${join(dir, "err")} >&2\nexit 1`);
    const text = async (run: Promise<unknown>) => ((await caught(run)) as Error).message.replace("claude CLI exited with code 1: ", "");
    return {
      oneShot: await text(createClaudeCliLlm({ binPath }).complete(askParams)),
      traced: await text(createClaudeCliLlm({ binPath, onToolTrace: () => {} }).complete(askParams)),
      stream: await text(createClaudeCliLlm({ binPath }).stream!(askParams, () => {})),
    };
  };
  const onEveryPath = (text: string) => ({ oneShot: text, traced: text, stream: text });

  test("json error on stdout + warning on stderr: every path says the json error", async () => {
    const out = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, errors: ["Reached maximum number of turns (1)"] });
    expect(await failOn(`${out}\n`, `${WARNING}\n`)).toEqual(onEveryPath("Reached maximum number of turns (1)"));
  });

  test("a refused model's result text is the error of both complete paths", async () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 404, terminal_reason: "api_error", result: "There's an issue with the selected model" });
    expect(await failOn(`${out}\n`, `${WARNING}\n`)).toMatchObject({
      oneShot: "There's an issue with the selected model",
      traced: "There's an issue with the selected model",
    });
  });

  test("the warning alone, the warning with a real error, and plain stderr", async () => {
    expect(await failOn("", `${WARNING}\n`)).toEqual(onEveryPath("no output besides the unrecognized_model warning"));
    expect(await failOn("", `${WARNING}\nError: boom\n`)).toEqual(onEveryPath("Error: boom"));
    expect(await failOn("", "nope\n")).toEqual(onEveryPath("nope"));
  });

  test("one-shot: stdout that is not json is quoted when stderr has nothing", async () => {
    expect((await failOn("plain words\n", `${WARNING}\n`)).oneShot).toBe("plain words");
  });
});

describe("claude CLI refused token (structured signal)", () => {
  for (const exit of [0, 1]) {
    test(`a refused token throws the typed auth error on every path (exit ${exit})`, async () => {
      for (const [name, err] of await settle(refusedEvents, exit)) {
        expect([name, isClaudeAuthError(err)]).toEqual([name, true]);
      }
    });
  }

  // three settle runs spawn six fake CLI processes, slow under host load: own timeout, not bun's 5s default
  test("the 401 counts whatever the text or length of the result", async () => {
    expect(authTalk.length).toBeGreaterThan(600);
    for (const text of [authTalk, "", "nope"]) {
      for (const [name, err] of await settle([result401(text)], 0)) {
        expect([name, isClaudeAuthError(err)]).toEqual([name, true]);
      }
    }
  }, 20_000);

  test("the assistant event's authentication_failed is enough on its own", async () => {
    for (const [name, err] of await settle([synthetic401, { type: "result", subtype: "success", is_error: true, result: "x" }], 1)) {
      expect([name, isClaudeAuthError(err)]).toEqual([name, true]);
    }
  });

  test("the error never carries the CLI's own text", async () => {
    for (const [, err] of await settle(refusedEvents, 1)) {
      expect((err as Error).message).not.toContain("OAuth access token");
    }
  });

  test("one-shot json: a refused token is the auth error on exit 0 and on exit 1", async () => {
    for (const exit of [0, 1]) {
      const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho '${JSON.stringify(result401())}'\necho boom >&2\nexit ${exit}`);
      const err = await caught(createClaudeCliLlm({ binPath: bin }).complete(askParams));
      expect(isClaudeAuthError(err)).toBe(true);
    }
  });

  test("one-shot json: an is_error result with no api_error_status 401 is not an auth failure", async () => {
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\necho '{"type":"result","subtype":"success","is_error":true,"result":"Failed to authenticate. API Error: 401 revoked"}'`,
    );
    const err = await caught(createClaudeCliLlm({ binPath: bin }).complete(askParams));
    expect(isClaudeAuthError(err)).toBe(false);
  });

  test("an is_error result whose text says 401 / auth, with no api_error_status, is not an auth failure", async () => {
    const events = [{ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 401 revoked" }];
    const [s, t] = await settle(events, 0);
    // stream hands the text back as the answer; traced throws a plain error
    expect(isClaudeAuthError(s?.[1])).toBe(false);
    expect(isClaudeAuthError(t?.[1])).toBe(false);
  });

  test("a non-401 api_error_status is not an auth failure", async () => {
    const events = [{ ...result401("overloaded"), api_error_status: 529 }];
    for (const [name, err] of await settle(events, 0)) {
      expect([name, isClaudeAuthError(err)]).toEqual([name, false]);
    }
  });

  for (const subtype of ["error_max_turns", "error_during_execution"]) {
    test(`a long answer about 401/auth is not an auth failure when ${subtype} carries no result text`, async () => {
      const events = [...textBlock(authTalk), { type: "result", subtype, is_error: true }];
      for (const [name, err] of await settle(events, 0)) {
        expect([name, isClaudeAuthError(err)]).toEqual([name, false]);
      }
      const out = await createClaudeCliLlm({ binPath: fakeEventsBin(events, 0) }).stream!(askParams, () => {});
      expect(out).toBe(authTalk.trim());
    });
  }

  test("a short real answer mentioning 401 and auth is returned as the answer", async () => {
    const answer = "approved - the middleware now returns 401 when the auth header is missing";
    const events = [{ type: "result", subtype: "success", is_error: false, result: answer }];
    const out = await createClaudeCliLlm({ binPath: fakeEventsBin(events, 0) }).stream!(askParams, () => {});
    expect(out).toBe(answer);
  });

  test("a normal result is unchanged on both paths", async () => {
    const events = [{ type: "result", subtype: "success", is_error: false, result: "At your service." }];
    expect(await createClaudeCliLlm({ binPath: fakeEventsBin(events, 0) }).stream!(askParams, () => {})).toBe("At your service.");
    expect(await createClaudeCliLlm({ binPath: fakeEventsBin(events, 0), onToolTrace: () => {} }).complete(askParams)).toBe("At your service.");
  });
});

describe("isReactCall", () => {
  test("only a Bash call that runs nothing but the react helper counts", () => {
    const cmd = (command: string) => JSON.stringify({ command });
    expect(isReactCall("Bash", cmd("/Users/me/Workspaces/J.A.R.V.I.S./bin/slack-react.sh C1 1.1 fire"))).toBe(true);
    expect(isReactCall("Bash", cmd("bash bin/slack-react.sh C1 1.1 fire 2>&1"))).toBe(true);
    expect(isReactCall("Bash", cmd("bin/slack-react.sh C1 1.1 fire && bin/slack-react.sh C1 1.1 eyes"))).toBe(true);
    expect(isReactCall("Bash", cmd("ls"))).toBe(false);
    expect(isReactCall("Bash", cmd("bin/slack-react.sh C1 1.1 fire; rm x"))).toBe(false);
    expect(isReactCall("Bash", cmd("echo slack-react.sh"))).toBe(false);
    expect(isReactCall("Read", cmd("bin/slack-react.sh C1 1.1 fire"))).toBe(false);
    expect(isReactCall("Bash", "{broken")).toBe(false);
    expect(isReactCall("Bash", "")).toBe(false);
  });
});

describe("createClaudeCliLlm.stream cards", () => {
  const toolEvents = (id: string, name: string, input: string): unknown[] => [
    { type: "stream_event", event: { type: "message_start" } },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: input } } },
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
    { type: "result", subtype: "success", is_error: false, result: "done" },
  ];
  const cardOf = async (onToolTrace?: ToolTraceSink) => {
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(toolEvents("t1", "Read", '{"file_path":"/x"}')), onToolTrace });
    const events: LlmStreamEvent[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => events.push(e));
    return events.find((e) => e.type === "tool") as Extract<LlmStreamEvent, { type: "tool" }>;
  };

  test("a sink that reports the line gives the card a log pointer", async () => {
    const card = await cardOf(() => ({ file: "logs/threads/C1/1.jsonl", line: 4 }));
    expect(card.title).toBe("Tool: 📖 Reading a file");
    expect(card.details).toBe("log at: logs/threads/C1/1.jsonl - line 4");
  });

  test("a throwing sink or no sink leaves the card without details", async () => {
    expect((await cardOf(() => { throw new Error("disk"); })).details).toBeUndefined();
    expect((await cardOf()).details).toBeUndefined();
  });
});

// Bug #117: a bot-started turn runs through `complete` (never `stream`, which hands back a fragment when cut) and
// shows its tool steps through `onEvent`. Drop the watcher in `completeTraced` and the status and stop button are gone.
describe("createClaudeCliLlm.complete onEvent (traced)", () => {
  const toolRun = (result: unknown[]): unknown[] => [
    { type: "stream_event", event: { type: "message_start" } },
    { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Read" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file_path":"/x"}' } } },
    { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
    { type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" } } },
    ...result,
  ];
  const ok = [{ type: "result", subtype: "success", is_error: false, result: "All done." }];

  test("forwards the run's tool events to onEvent and returns the same answer", async () => {
    const seen: LlmStreamEvent[] = [];
    const llm = createClaudeCliLlm({ binPath: fakeEventsBin(toolRun(ok), 0), onToolTrace: () => {} });
    expect(await llm.complete({ ...askParams, onEvent: (e) => void seen.push(e) })).toBe("All done.");
    expect(seen.filter((e) => e.type === "tool").map((e) => (e as Extract<LlmStreamEvent, { type: "tool" }>).id)).toContain("t1");
  });

  test("an onEvent that throws never costs the run its answer", async () => {
    const llm = createClaudeCliLlm({ binPath: fakeEventsBin(toolRun(ok), 0), onToolTrace: () => {} });
    const throwing = (): void => {
      throw new Error("slack down");
    };
    expect(await llm.complete({ ...askParams, onEvent: throwing })).toBe("All done.");
  });

  test("a failed run still rejects with onEvent set, after the watcher saw its steps (no fragment comes back)", async () => {
    const seen: string[] = [];
    const llm = createClaudeCliLlm({ binPath: fakeEventsBin(toolRun([]), 143), onToolTrace: () => {} });
    const out = await caught(llm.complete({ ...askParams, onEvent: (e) => void seen.push(e.type) }));
    expect(out).toBeInstanceOf(Error);
    expect((out as Error).message).not.toBe("resolved");
    expect(seen).toContain("tool");
  });
});

describe("createClaudeCliLlm.stream", () => {
  test("forwards text deltas and tool events and returns the final text", async () => {
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(STREAM_EVENTS) });
    const events: LlmStreamEvent[] = [];
    const final = await llm.stream!(
      { system: "sys", messages: [{ role: "user", content: "hi" }] },
      (e) => events.push(e),
    );

    expect(final).toBe("Hello world");

    const texts = events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(["Hello ", "world"]);

    const tools = events.filter((e) => e.type === "tool") as Array<
      Extract<LlmStreamEvent, { type: "tool" }>
    >;
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ id: "toolu_1", status: "in_progress" });
    expect(tools[0]!.title).toBe("Run: 🏃 Listing files");
    expect(tools[0]!.command).toContain("ls");
    expect(tools[1]).toMatchObject({ id: "toolu_1", status: "complete" });
  });

  test("a background agent waking the run again does not replace the answer", async () => {
    // the bug: the person's question was answered, then a background agent's
    // notification woke the CLI for another round, and only that round's CI
    // update reached the thread
    const events = [
      { type: "result", subtype: "success", is_error: false, result: "the answer to your question" },
      { type: "result", subtype: "success", is_error: false, result: "the PR is up" },
      { type: "result", subtype: "success", is_error: false, result: "CI is green" },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toBe("the answer to your question\n\nthe PR is up\n\nCI is green");
  });

  test("the answer is delivered at the result even when the stream never carried it", async () => {
    // bug #62: the end_turn answer reached the sink only through stream events; a round without them delivered nothing
    const events = [{ type: "result", subtype: "success", is_error: false, result: "the answer" }];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas.join("")).toBe("the answer");
  });

  test("an errored result is never delivered as the answer", async () => {
    const events = [{ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" }];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    }).catch(() => undefined);
    expect(deltas).toEqual([]);
  });

  test("a CLI kept alive by a background process settles after its result and reports what it cut off", async () => {
    // bug #62: the resumed background agent kept the process alive, so the turn never finalized
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-linger-"));
    const path = join(dir, "claude");
    const ev = (o: unknown) => `echo '${JSON.stringify(o)}'`;
    writeFileSync(
      path,
      `#!/usr/bin/env bash\ncat > /dev/null\n${ev({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "a1", description: "the agent" }] })}\n${ev({ type: "result", subtype: "success", is_error: false, result: "answered" })}\nsleep 30\n`,
    );
    chmodSync(path, 0o755);
    const llm = createClaudeCliLlm({ binPath: path, resultGraceMs: 300, timeoutMs: 60_000 });
    const events: LlmStreamEvent[] = [];
    const cut: string[][] = [];
    const t0 = Date.now();
    const final = await llm.stream!(
      { system: "s", messages: [{ role: "user", content: "hi" }], onBackgroundCutOff: (t) => cut.push([...t]) },
      (e) => events.push(e),
    );
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(final).toBe("answered");
    expect(events.some((e) => e.type === "aborted")).toBe(false);
    expect(cut).toEqual([["the agent"]]);
  });

  test("a subagent's own steps after the result do not keep the turn open", async () => {
    // the resumed background agent keeps working after the answer: its steps are not a new round of the main agent
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-subagent-"));
    const path = join(dir, "claude");
    const ev = (o: unknown) => `echo '${JSON.stringify(o)}'`;
    writeFileSync(
      path,
      `#!/usr/bin/env bash\ncat > /dev/null\n${ev({ type: "result", subtype: "success", is_error: false, result: "answered" })}\nsleep 0.1\n${ev({ type: "assistant", parent_tool_use_id: "toolu_sub", message: { content: [] } })}\nsleep 30\n`,
    );
    chmodSync(path, 0o755);
    const llm = createClaudeCliLlm({ binPath: path, resultGraceMs: 400, timeoutMs: 60_000 });
    const t0 = Date.now();
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(final).toBe("answered");
  });

  test("a later round within the grace still adds its text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-rounds-"));
    const path = join(dir, "claude");
    const ev = (o: unknown) => `echo '${JSON.stringify(o)}'`;
    writeFileSync(
      path,
      `#!/usr/bin/env bash\ncat > /dev/null\n${ev({ type: "result", subtype: "success", is_error: false, result: "first" })}\nsleep 0.3\n${ev({ type: "stream_event", event: { type: "message_start" } })}\nsleep 0.3\n${ev({ type: "result", subtype: "success", is_error: false, result: "second" })}\nsleep 30\n`,
    );
    chmodSync(path, 0o755);
    const llm = createClaudeCliLlm({ binPath: path, resultGraceMs: 1500, timeoutMs: 60_000 });
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toBe("first\n\nsecond");
  });

  test("a CLI killed from outside while a background process holds its pipe still settles the turn", async () => {
    // bug #62: a SIGTERM of the CLI left the turn open because a descendant kept stdout from reaching EOF
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-killed-"));
    const path = join(dir, "claude");
    writeFileSync(path, `#!/usr/bin/env bash\ncat > /dev/null\n(sleep 30) &\nkill -TERM $$\nsleep 5\n`);
    chmodSync(path, 0o755);
    const llm = createClaudeCliLlm({ binPath: path, timeoutMs: 60_000 });
    const t0 = Date.now();
    await expect(llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {})).rejects.toThrow(/exited with code/);
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  test("a round that repeats the last result is not said twice", async () => {
    const events = [
      { type: "result", subtype: "success", is_error: false, result: "done" },
      { type: "result", subtype: "success", is_error: false, result: " done " },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toBe("done");
  });

  test("falls back to streamed text if no result event arrives", async () => {
    const partial = STREAM_EVENTS.filter((e) => (e as { type: string }).type !== "result");
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(partial) });
    const final = await llm.stream!({ system: "sys", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toBe("Hello world");
  });

  test("separates consecutive text blocks so they do not run together", async () => {
    // Two text blocks with a tool call between them: the deltas used to be
    // concatenated, turning "...command." + "on it" into "...command.on it".
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first." } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "second" } } },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas.join("")).toBe("first.\n\nsecond");
    expect(final).toBe("first.\n\nsecond");
  });

  test("text the model writes before a tool call never reaches the reply", async () => {
    // the leak: "Partial work exists. Resume the agent." was the model talking
    // to itself before a SendMessage call, and it went out at the top of the reply
    const se = (event: unknown) => ({ type: "stream_event", event });
    const events = [
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial work exists. Resume the agent." } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      se({ type: "message_stop" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "sorry, " } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "resumed it" } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      se({ type: "message_stop" }),
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas).toEqual(["sorry, ", "resumed it"]);
    expect(final).toBe("sorry, resumed it");
  });

  test("an answer written before a closing tool call is kept when nothing follows it", async () => {
    const se = (event: unknown) => ({ type: "stream_event", event });
    const events = [
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "here is the answer" } }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas.join("")).toBe("here is the answer");
    expect(final).toBe("here is the answer");
  });

  test("an answer written right before a closing react call is streamed, and survives a later meta line", async () => {
    // the incident: full Slack answer + slack-react.sh in one message, then a
    // short meta line after the tool result. The answer was held, the meta line
    // went out alone.
    const se = (event: unknown) => ({ type: "stream_event", event });
    const react = JSON.stringify({ command: "/Users/me/Workspaces/J.A.R.V.I.S./bin/slack-react.sh C1 1700000000.0001 fire" });
    const events = [
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "the full answer" } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: react.slice(0, 20) } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: react.slice(20) } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      se({ type: "message_stop" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reacted." } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      se({ type: "message_stop" }),
      { type: "result", subtype: "success", result: "reacted." },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas.join("")).toBe("the full answer\n\nreacted.");
    // finalText only holds the last round; the returned text carries the answer too
    expect(final).toBe("the full answer\n\nreacted.");
  });

  test("an answer restated after the react call is returned once, not twice", async () => {
    // the duplicated-reply incident: answer + react in one message, then the same answer reworded as the closing
    // message. The result event holds only the second copy, so the first was joined in front of it.
    const se = (event: unknown) => ({ type: "stream_event", event });
    const react = JSON.stringify({ command: "/Users/me/Workspaces/J.A.R.V.I.S./bin/slack-react.sh C1 1700000000.0001 fire" });
    const first = "The deploy is green, the migration ran on both regions and the dashboard shows the new build since this morning.";
    const second = "Deploy is green: the migration ran on both regions, and the dashboard now shows the new build since this morning.";
    const events = [
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: first } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: react } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      se({ type: "message_stop" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: second } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      se({ type: "message_stop" }),
      { type: "result", subtype: "success", result: second },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toBe(second);
  });

  test("a long answer before the react call is kept when the closing message is a short summary", async () => {
    const se = (event: unknown) => ({ type: "stream_event", event });
    const react = JSON.stringify({ command: "/Users/me/Workspaces/J.A.R.V.I.S./bin/slack-react.sh C1 1700000000.0001 fire" });
    const first =
      "Deploy report: us-east finished in 4 minutes and sg in 6, the migration ran on both regions, 2 alerts fired and cleared, ticket #431 tracks the slow query, next step is to rerun the backfill tomorrow.";
    const second = "In short: the deploy is green and the migration ran on both regions.";
    const events = [
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: first } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: react } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      se({ type: "message_stop" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: second } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      se({ type: "message_stop" }),
      { type: "result", subtype: "success", result: second },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const final = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(final).toContain(first);
    expect(final).toContain(second);
  });

  test("text before a react call that is chained with a real command is still dropped", async () => {
    const se = (event: unknown) => ({ type: "stream_event", event });
    const cmd = JSON.stringify({ command: "slack-react.sh C1 1.1 fire && rm -rf /tmp/x" });
    const events = [
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "let me clean up first" } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } }),
      se({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: cmd } }),
      se({ type: "content_block_stop", index: 1 }),
      se({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
      se({ type: "message_stop" }),
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      se({ type: "message_start" }),
      se({ type: "content_block_start", index: 0, content_block: { type: "text" } }),
      se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }),
      se({ type: "content_block_stop", index: 0 }),
      se({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      se({ type: "message_stop" }),
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const deltas: string[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(deltas).toEqual(["done"]);
  });

  test("a run killed after it spoke is reported as aborted, not as an answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-abort-"));
    const path = join(dir, "claude");
    const line = JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "halfway there" } },
    });
    writeFileSync(path, `#!/usr/bin/env bash\ncat > /dev/null\necho '${line}'\nexit 143\n`);
    chmodSync(path, 0o755);

    const llm = createClaudeCliLlm({ binPath: path });
    const seen: LlmStreamEvent[] = [];
    const out = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => seen.push(e));
    expect(out).toBe("halfway there"); // the fragment is still handed back
    const aborted = seen.find((e) => e.type === "aborted");
    expect(aborted).toMatchObject({ type: "aborted", reason: "it ran out of time" });
  });

  test("plumbing tools and results with no card of ours draw nothing", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "ToolSearch" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } },
      // a subagent's own step: a result for a call we never saw start
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "sub_1", is_error: false }] } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const seen: LlmStreamEvent[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => seen.push(e));
    expect(seen.filter((e) => e.type === "tool")).toEqual([]);
  });

  test("maps a failed tool_result to status error", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t9", name: "Bash" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t9", is_error: true }] } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events) });
    const seen: LlmStreamEvent[] = [];
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => seen.push(e));
    const errored = seen.find((e) => e.type === "tool" && e.status === "error");
    expect(errored).toBeDefined();
  });
});

describe("tracing every tool call in full", () => {
  test("calls and results reach the trace with the run's thread, plumbing and subagents included", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Bash" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls -la /tmp"}' } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "a\nb" }] } },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t2", name: "ToolSearch" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      {
        type: "assistant",
        parent_tool_use_id: "task_1",
        message: { content: [{ type: "tool_use", id: "s1", name: "Read", input: { file_path: "/x" } }] },
      },
      {
        type: "user",
        parent_tool_use_id: "task_1",
        message: { content: [{ type: "tool_result", tool_use_id: "s1", is_error: true, content: [{ type: "text", text: "nope" }] }] },
      },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ];
    const traces: { trace: ToolTrace; bill: BillingContext | undefined }[] = [];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events), onToolTrace: (trace, bill) => void traces.push({ trace, bill }) });
    const bill = { actor: "U1", kind: "chat", channel: "C1", threadTs: "111.1" };
    await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }], bill }, () => {});
    expect(traces.map((t) => t.trace)).toEqual([
      { kind: "call", id: "t1", name: "Bash", input: '{"command":"ls -la /tmp"}' },
      { kind: "result", id: "t1", isError: false, output: "a\nb" },
      { kind: "call", id: "t2", name: "ToolSearch", input: "" },
      { kind: "call", id: "s1", name: "Read", input: '{"file_path":"/x"}', parent: "task_1" },
      { kind: "result", id: "s1", isError: true, output: "nope", parent: "task_1" },
    ]);
    expect(traces.every((t) => t.bill === bill)).toBe(true);
  });

  test("a sinkless complete still tells onBashCommand each Bash command before its result", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Bash" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"orca orchestration worker-stop --dispatch ctx_a1"}' } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }] } },
      { type: "result", subtype: "success", is_error: false, result: "stopped" },
    ];
    const seen: string[] = [];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events), onToolTrace: () => {} });
    const out = await llm.complete({
      system: "s",
      messages: [{ role: "user", content: "stop it" }],
      onBashCommand: (c) => {
        seen.push(c);
        throw new Error("an observer that throws never breaks the run");
      },
    });
    expect(out).toBe("stopped");
    expect(seen).toEqual(["orca orchestration worker-stop --dispatch ctx_a1"]);
  });

  test("a one-shot complete is traced too, and keeps complete's contract", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Bash" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"date"}' } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "Thu" }] } },
      { type: "result", subtype: "success", is_error: false, result: "  it is Thursday  " },
    ];
    const traces: ToolTrace[] = [];
    const llm = createClaudeCliLlm({ binPath: fakeStreamBin(events), onToolTrace: (t) => void traces.push(t) });
    expect(await llm.complete({ system: "s", messages: [{ role: "user", content: "day?" }] })).toBe("it is Thursday");
    expect(traces.map((t) => t.kind)).toEqual(["call", "result"]);

    const failed = createClaudeCliLlm({
      binPath: fakeStreamBin([{ type: "result", subtype: "error_max_turns", is_error: true, result: "gave up" }]),
      onToolTrace: () => {},
    });
    await expect(failed.complete({ system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toThrow(
      "claude CLI error (error_max_turns): gave up",
    );
  });

  test("a trace sink that throws does not break the run", async () => {
    const events = [
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "Bash" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "result", subtype: "success", is_error: false, result: "done" },
    ];
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin(events),
      onToolTrace: () => {
        throw new Error("disk full");
      },
    });
    expect(await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {})).toBe("done");
  });
});

describe("recording what a run cost", () => {
  const RESULT_LINE =
    '{"type":"result","subtype":"success","is_error":false,"result":"done",' +
    '"total_cost_usd":0.5,"duration_ms":1234,' +
    '"usage":{"input_tokens":3,"output_tokens":7,"cache_read_input_tokens":11,"cache_creation_input_tokens":13},' +
    '"modelUsage":{"claude-opus-5-5":{"costUSD":0.5}}}';

  test("a completed run reports itself, with whose turn it was", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho '${RESULT_LINE}'`);
    const seen: { usage: unknown; payer: string; bill: unknown }[] = [];
    const llm = createClaudeCliLlm({
      binPath: bin,
      onUsage: (usage, payer, bill) => seen.push({ usage, payer, bill }),
    });
    await llm.complete({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      bill: { actor: "U1", kind: "review", channel: "C9" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.payer).toBe("bot");
    expect(seen[0]?.bill).toEqual({ actor: "U1", kind: "review", channel: "C9" });
    expect((seen[0]?.usage as { costUsd: number }).costUsd).toBe(0.5);
  });

  test("a recorder that throws never takes the turn down with it", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho '${RESULT_LINE}'`);
    const llm = createClaudeCliLlm({
      binPath: bin,
      onUsage: () => {
        throw new Error("the accountant exploded");
      },
    });
    const out = await llm.complete({ system: "sys", messages: [{ role: "user", content: "hi" }] });
    expect(out).toBe("done");
  });

  test("the caller hears the run's usage too, one-shot or traced", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho '${RESULT_LINE}'`);
    const heard: unknown[] = [];
    await createClaudeCliLlm({ binPath: bin }).complete({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onUsage: (u) => heard.push(u),
    });
    await createClaudeCliLlm({ binPath: bin, onToolTrace: () => {} }).complete({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onUsage: (u) => heard.push(u),
    });
    const expected = {
      model: "claude-opus-5-5",
      inputTokens: 3,
      outputTokens: 7,
      cacheReadTokens: 11,
      cacheWriteTokens: 13,
      costUsd: 0.5,
      durationMs: 1234,
    };
    expect(heard).toEqual([expected, expected]);
  });

  test("a caller's usage hook that throws never takes the turn down with it", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\necho '${RESULT_LINE}'`);
    const out = await createClaudeCliLlm({ binPath: bin }).complete({
      system: "sys",
      messages: [{ role: "user", content: "hi" }],
      onUsage: () => {
        throw new Error("boom");
      },
    });
    expect(out).toBe("done");
  });
});

describe("usageOf", () => {
  /**
   * The real shape, captured from `claude -p --output-format stream-json`
   * rather than guessed at: that is the only way to know `total_cost_usd` is
   * top level while the token counts sit under `usage`, and that the model
   * that actually served the run is the single key of `modelUsage`.
   */
  const REAL_RESULT = {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 2557,
    duration_api_ms: 2219,
    num_turns: 1,
    total_cost_usd: 0.119019,
    usage: {
      input_tokens: 2,
      cache_creation_input_tokens: 14216,
      cache_read_input_tokens: 10815,
      output_tokens: 156,
    },
    modelUsage: { "claude-opus-5-5": { costUSD: 0.119019 } },
    result: "hi",
  };

  test("reads what the run actually cost", () => {
    expect(usageOf(REAL_RESULT)).toEqual({
      model: "claude-opus-5-5",
      inputTokens: 2,
      outputTokens: 156,
      cacheReadTokens: 10815,
      cacheWriteTokens: 14216,
      costUsd: 0.119019,
      durationMs: 2557,
      calls: 1,
    });
  });

  describe("the model is the one the turn was asked to run on", () => {
    const withUsage = (modelUsage: Record<string, unknown>) => ({ ...REAL_RESULT, modelUsage });

    test("a subagent's opus listed first does not hide the requested sonnet", () => {
      const r = withUsage({ "claude-opus-5-5": { outputTokens: 10 }, "claude-sonnet-5-5": { outputTokens: 500 } });
      expect(usageOf(r, "sonnet")?.model).toBe("claude-sonnet-5-5");
    });

    test("a resumed thread keeps the new requested model even when the old one has more tokens", () => {
      const r = withUsage({ "claude-opus-5-5": { outputTokens: 90000 }, "claude-sonnet-5-5": { outputTokens: 40 } });
      expect(usageOf(r, "sonnet")?.model).toBe("claude-sonnet-5-5");
    });

    test("an exact id matches, whatever the case", () => {
      const r = withUsage({ "claude-opus-5-5": {}, "claude-sonnet-5-5": {} });
      expect(usageOf(r, "claude-sonnet-5-5")?.model).toBe("claude-sonnet-5-5");
      expect(usageOf(r, "SONNET")?.model).toBe("claude-sonnet-5-5");
    });

    test("no key matches -> the first key", () => {
      const r = withUsage({ "claude-opus-5-5": {}, "claude-sonnet-5-5": {} });
      expect(usageOf(r, "haiku")?.model).toBe("claude-opus-5-5");
    });

    test("nothing requested -> the first key", () => {
      const r = withUsage({ "claude-opus-5-5": {}, "claude-sonnet-5-5": {} });
      expect(usageOf(r)?.model).toBe("claude-opus-5-5");
      expect(usageOf(r, "")?.model).toBe("claude-opus-5-5");
    });
  });

  test("a line with no usage on it is not a run worth recording", () => {
    expect(usageOf({ type: "result", result: "hi" })).toBeUndefined();
  });

  test("missing numbers are zero, never NaN - a NaN would poison every total", () => {
    const u = usageOf({ total_cost_usd: 1, usage: {} });
    expect(u?.inputTokens).toBe(0);
    expect(u?.model).toBe("");
    expect(u?.costUsd).toBe(1);
  });
});

describe("payerOf", () => {
  test("whoever's credential carried it", () => {
    expect(payerOf(true)).toBe("host");
    expect(payerOf(false)).toBe("bot");
    expect(payerOf()).toBe("bot");
  });
});

describe("background work cut off when the run ends", () => {
  const text = (t: string) => ({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } },
  });
  const tasks = (list: Array<{ task_id: string; description: string }>) => ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: list.map((t) => ({ ...t, task_type: "local_agent" })),
  });

  test("a job still running when the CLI exits is named in the reply, not dropped", async () => {
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin([
        tasks([{ task_id: "a1", description: "Build scheduled reports backend" }]),
        text("started on the backend"),
        { type: "result", subtype: "success", is_error: false, result: "started on the backend" },
      ]),
    });
    const deltas: string[] = [];
    const out = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, (e) => {
      if (e.type === "text") deltas.push(e.delta);
    });
    expect(out).toStartWith("started on the backend\n\n");
    expect(out).toContain("`Build scheduled reports backend`");
    expect(out).toContain("stopped before finishing");
    // Streamed too, so an open message shows it without waiting for a rewrite.
    expect(deltas.join("")).toBe(out);
  });

  test("a caller that takes the cut-off hears it and the reply is left alone", async () => {
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin([
        tasks([{ task_id: "a1", description: "Write the blog post" }]),
        text("started it"),
        { type: "result", subtype: "success", is_error: false, result: "started it" },
      ]),
    });
    const deltas: string[] = [];
    const live: (readonly string[])[] = [];
    const cut: (readonly string[])[] = [];
    const out = await llm.stream!(
      {
        system: "s",
        messages: [{ role: "user", content: "hi" }],
        onBackgroundTasks: (t) => void live.push(t),
        onBackgroundCutOff: (t) => void cut.push(t),
      },
      (e) => {
        if (e.type === "text") deltas.push(e.delta);
      },
    );
    expect(cut).toEqual([["Write the blog post"]]);
    expect(live).toEqual([["Write the blog post"]]);
    // The notice is the caller's now: the closed stream is no place for it.
    expect(out).toBe("started it");
    expect(deltas.join("")).toBe("started it");
  });

  test("nothing left running clears the tracked list and reports no cut-off", async () => {
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin([
        tasks([{ task_id: "a1", description: "job" }]),
        tasks([]),
        text("done"),
        { type: "result", subtype: "success", is_error: false, result: "done" },
      ]),
    });
    const live: (readonly string[])[] = [];
    const cut: (readonly string[])[] = [];
    await llm.stream!(
      { system: "s", messages: [{ role: "user", content: "hi" }], onBackgroundTasks: (t) => void live.push(t), onBackgroundCutOff: (t) => void cut.push(t) },
      () => {},
    );
    expect(cut).toEqual([]);
    expect(live.at(-1)).toEqual([]);
  });

  test("a run its caller aborted does not report a cut-off, and clears the list", async () => {
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin([
        tasks([{ task_id: "a1", description: "job" }]),
        text("hi"),
        { type: "result", subtype: "success", is_error: false, result: "hi" },
      ]),
    });
    const ctl = new AbortController();
    ctl.abort();
    const live: (readonly string[])[] = [];
    const cut: (readonly string[])[] = [];
    await llm
      .stream!(
        { system: "s", messages: [{ role: "user", content: "hi" }], signal: ctl.signal, onBackgroundTasks: (t) => void live.push(t), onBackgroundCutOff: (t) => void cut.push(t) },
        () => {},
      )
      .catch(() => {});
    expect(cut).toEqual([]);
  });

  test("jobs that finished before the exit say nothing", async () => {
    const llm = createClaudeCliLlm({
      binPath: fakeStreamBin([
        tasks([{ task_id: "b1", description: "sleep 5" }]),
        text("done"),
        { type: "result", subtype: "success", is_error: false, result: "done" },
        tasks([]),
      ]),
    });
    const out = await llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {});
    expect(out).toBe("done");
  });

  test("the notice names every job left", () => {
    expect(backgroundCutOffNotice(["one", "two"])).toContain("2 background jobs were still going");
    expect(backgroundCutOffNotice(["one"])).toContain("a background job was still going");
  });
});

describe("createClaudeCliLlm timeout", () => {
  // A CLI stuck inside a tool call shrugs off SIGTERM, and Bun's own spawn
  // timeout sends nothing else. So a run past its limit simply kept going: a
  // background investigate never settled and never reported to its thread.
  test("a run past its timeout is stopped, even when the CLI ignores SIGTERM", async () => {
    const bin = fakeBin(`#!/usr/bin/env bash\ncat > /dev/null\nexec bash -c "trap '' TERM; while true; do sleep 1; done"\n`);
    const llm = createClaudeCliLlm({ binPath: bin, timeoutMs: 2_000 });
    const started = Date.now();
    await expect(llm.stream!({ system: "s", messages: [{ role: "user", content: "hi" }] }, () => {})).rejects.toThrow(
      /exited with code/,
    );
    expect(Date.now() - started).toBeLessThan(12_000);
  }, 20_000);
});

describe("owner turn falls back to the bot's token when the host login is refused", () => {
  const OWNER = { actor: "UOWNER", kind: "chat" } as const;
  const full = { skipPermissions: true };
  const okEvents = [{ type: "result", subtype: "success", is_error: false, result: "carried on" }];

  /**
   * A fake CLI that refuses (`ownerEvents`) while JARVIS_OWNER_TICKET is set and answers (`okEvents`) otherwise, logging
   * every spawn. With `leavesTranscript` the refused run also leaves a session behind, and a fresh --session-id on it errors.
   */
  const setup = (ownerEvents: unknown[], opts: { json?: boolean; leavesTranscript?: boolean } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-claude-owner-"));
    const refusedPath = join(dir, "refused.ndjson");
    const okPath = join(dir, "ok.ndjson");
    const logPath = join(dir, "spawns.log");
    const usedPath = join(dir, "used");
    const lines = (events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    writeFileSync(refusedPath, lines(ownerEvents));
    writeFileSync(okPath, lines(okEvents));
    writeFileSync(logPath, "");
    const claudeJsonPath = join(dir, "claude.json");
    writeFileSync(claudeJsonPath, JSON.stringify({ mcpServers: { datadog: { type: "http" } } }));
    const bin = fakeBin(
      `#!/usr/bin/env bash\ncat > /dev/null\n` +
        `echo "[$ENABLE_CLAUDEAI_MCP_SERVERS][$CLAUDE_CODE_OAUTH_TOKEN][$JARVIS_OWNER_TICKET] $*" >> ${logPath}\n` +
        `if [ -n "$JARVIS_OWNER_TICKET" ]; then\n  ${opts.leavesTranscript ? `touch ${usedPath}\n  ` : ""}cat ${refusedPath}\n  exit 0\nfi\n` +
        `if [ -e ${usedPath} ] && [[ "$*" == *--session-id* ]]; then echo '{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["something else"]}'; echo "Error: Session ID is already in use." >&2; exit 1; fi\n` +
        `cat ${okPath}\n`,
    );
    const ended: string[] = [];
    const logged: string[] = [];
    let at = 1_000_000;
    const llm = (traced = false) =>
      createClaudeCliLlm({
        binPath: bin,
        claudeJsonPath,
        clock: () => at,
        ownerApiUrl: "http://127.0.0.1:1/api/owner-ticket",
        ownerTicket: (bill) => (bill?.actor === "UOWNER" ? { token: "jvow_t", end: () => void ended.push("jvow_t") } : undefined),
        ownerFallbackLog: (l) => void logged.push(l),
        ...(traced ? { onToolTrace: () => {} } : {}),
      });
    const spawns = async (): Promise<string[]> => (await Bun.file(logPath).text()).split("\n").filter(Boolean);
    return { llm, spawns, ended, logged, advance: (ms: number) => void (at += ms) };
  };
  const ask = { system: "s", messages: [{ role: "user" as const, content: "hi" }], policy: full, bill: OWNER };

  const withBotToken = async (run: () => Promise<void>) => {
    const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-bots";
    try {
      await run();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
    }
  };

  const expectOwnerThenToken = (log: string[]) => {
    expect(log).toHaveLength(2);
    expect(log[0]!.startsWith("[][][jvow_t]")).toBe(true);
    expect(log[0]).not.toContain("--strict-mcp-config");
    expect(log[1]!.startsWith("[false][sk-ant-oat01-bots][]")).toBe(true);
    expect(log[1]).toContain("--strict-mcp-config");
    expect(log[1]).not.toContain("claude_ai_Slack");
  };

  test("stream: a refused owner spawn is run again on the bot's token, once, and logged", async () => {
    await withBotToken(async () => {
      const t = setup(refusedEvents);
      const out = await t.llm().stream!(ask, () => {});
      expect(out).toBe("carried on");
      expectOwnerThenToken(await t.spawns());
      expect(t.logged).toEqual([OWNER_FALLBACK_LINE]);
      expect(t.ended).toEqual(["jvow_t"]);
    });
  });

  test("complete (traced): the same fallback", async () => {
    await withBotToken(async () => {
      const t = setup(refusedEvents);
      expect(await t.llm(true).complete(ask)).toBe("carried on");
      expectOwnerThenToken(await t.spawns());
      expect(t.logged).toEqual([OWNER_FALLBACK_LINE]);
    });
  });

  test("complete (one-shot json): the same fallback", async () => {
    await withBotToken(async () => {
      const t = setup([result401()]);
      expect(await t.llm().complete(ask)).toBe("carried on");
      expectOwnerThenToken(await t.spawns());
      expect(t.logged).toEqual([OWNER_FALLBACK_LINE]);
    });
  });

  test("the structured authentication_failed assistant event alone triggers it", async () => {
    await withBotToken(async () => {
      const t = setup([synthetic401, { type: "result", subtype: "success", is_error: true, result: "x" }]);
      expect(await t.llm().stream!(ask, () => {})).toBe("carried on");
      expectOwnerThenToken(await t.spawns());
    });
  });

  test("content already emitted: no retry, the auth error stands", async () => {
    await withBotToken(async () => {
      const t = setup([...textBlock("partial answer"), synthetic401, result401()]);
      const err = await caught(t.llm().stream!(ask, () => {}));
      expect(isClaudeAuthError(err)).toBe(true);
      expect(await t.spawns()).toHaveLength(1);
      expect(t.logged).toEqual([]);
    });
  });

  test("an error that is not a structured refusal is not retried", async () => {
    await withBotToken(async () => {
      const t = setup([{ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate. API Error: 401 revoked" }]);
      await t.llm().stream!(ask, () => {});
      expect(await t.spawns()).toHaveLength(1);
      expect(t.logged).toEqual([]);
    });
  });

  test("the failure is remembered: the next owner turns skip the host login until the window ends", async () => {
    await withBotToken(async () => {
      const t = setup(refusedEvents);
      const llm = t.llm();
      await llm.stream!(ask, () => {});
      expect(await t.spawns()).toHaveLength(2);
      // inside the window: straight to the token, no ticket, no failed spawn
      t.advance(OWNER_FALLBACK_COOLDOWN_MS - 1);
      expect(await llm.stream!(ask, () => {})).toBe("carried on");
      let log = await t.spawns();
      expect(log).toHaveLength(3);
      expect(log[2]!.startsWith("[false][sk-ant-oat01-bots][]")).toBe(true);
      expect(t.ended).toEqual(["jvow_t"]);
      // past it: the host login is tried again (and refused again here)
      t.advance(2);
      await llm.stream!(ask, () => {});
      log = await t.spawns();
      expect(log).toHaveLength(5);
      expect(log[3]!.startsWith("[][][jvow_t]")).toBe(true);
      expect(t.logged).toEqual([OWNER_FALLBACK_LINE, OWNER_FALLBACK_LINE]);
    });
  });

  test("a refused spawn with no owner ticket is unchanged: it throws and nothing is retried", async () => {
    await withBotToken(async () => {
      const logged: string[] = [];
      const bin = fakeEventsBin(refusedEvents, 0);
      const wiring = {
        ownerTicket: (bill: BillingContext | undefined) => (bill?.actor === "UOWNER" ? { token: "jvow_x", end: () => {} } : undefined),
        ownerFallbackLog: (l: string) => void logged.push(l),
      };
      const llm = createClaudeCliLlm({ binPath: bin, ...wiring });
      const oneShot = createClaudeCliLlm({ binPath: fakeEventsBin([result401()], 0), ...wiring });
      for (const params of [
        { ...ask, bill: { actor: "UOTHER", kind: "chat" } },
        { ...ask, useHostLogin: true },
        { ...ask, policy: { skipPermissions: false } },
      ]) {
        expect(isClaudeAuthError(await caught(llm.stream!(params, () => {})))).toBe(true);
        expect(isClaudeAuthError(await caught(oneShot.complete(params)))).toBe(true);
      }
      expect(logged).toEqual([]);
    });
  });

  test("a fresh session whose refused run left a transcript is resumed by the retry", async () => {
    await withBotToken(async () => {
      for (const path of ["stream", "oneshot"] as const) {
        const t = setup(path === "stream" ? refusedEvents : [result401()], { leavesTranscript: true });
        const session = { id: "11111111-1111-4111-8111-111111111111", resume: false };
        const out = path === "stream" ? await t.llm().stream!({ ...ask, session }, () => {}) : await t.llm().complete({ ...ask, session });
        expect(out).toBe("carried on");
        const log = await t.spawns();
        expect(log).toHaveLength(3);
        expect(log[0]).toContain(`--session-id ${session.id}`);
        expect(log[1]).toContain(`--session-id ${session.id}`);
        expect(log[2]).toContain(`--resume ${session.id}`);
        expect(log[2]!.startsWith("[false][sk-ant-oat01-bots][]")).toBe(true);
      }
    });
  });

  test("a resumed session is resumed again on the retry", async () => {
    await withBotToken(async () => {
      const t = setup(refusedEvents);
      const session = { id: "22222222-2222-4222-8222-222222222222", resume: true };
      expect(await t.llm().stream!({ ...ask, session }, () => {})).toBe("carried on");
      const log = await t.spawns();
      expect(log).toHaveLength(2);
      expect(log.every((l) => l.includes(`--resume ${session.id}`))).toBe(true);
    });
  });
});
