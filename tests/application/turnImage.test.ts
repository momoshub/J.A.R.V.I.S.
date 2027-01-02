import { beforeEach, describe, expect, test } from "bun:test";
import { createTurnImageUpdater, type BuildBlocked, type ImageOutcome, type TurnImageDeps } from "../../src/application/turnImage.ts";
import { parseTurnImageState, type TurnImageState } from "../../src/domain/turnImage.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const OLD = "jarvis-turn:1";
const NEW = "jarvis-turn:1-2.1.352";
const NEXT = "jarvis-turn:1-2.1.353";

let now: number;
let stored: string | undefined;
let version: string;
let images: string[] | undefined;
let used: string[] | undefined;
let draining: boolean;
let did: string[];
let dms: string[];
let dmWorks: boolean;
let inUse: string;
let buildResult: () => ImageOutcome | BuildBlocked;
let selftestResult: () => ImageOutcome;
beforeEach(() => {
  now = 1_000 * DAY;
  stored = undefined;
  version = "2.1.352 (Claude Code)";
  images = [OLD, "node:22"];
  used = [`docker.io/library/${OLD}`];
  draining = false;
  did = [];
  dms = [];
  dmWorks = true;
  inUse = "";
  buildResult = () => undefined;
  selftestResult = () => undefined;
});

/** A process: a new one on the same stored state is a restart. */
const start = (over: Partial<TurnImageDeps> = {}) =>
  createTurnImageUpdater({
    clock: () => now,
    load: () => stored,
    save: (json) => void (stored = json),
    host: {
      images: async () => images && [...images],
      used: async () => used,
      clearLeftovers: async () => true,
      build: async (v, tag) => {
        did.push(`build ${v} ${tag}`);
        const error = buildResult();
        if (!error) images?.push(tag);
        return error;
      },
      selftest: async (v, tag) => {
        did.push(`selftest ${v} ${tag}`);
        return selftestResult();
      },
      remove: async (tag) => {
        did.push(`remove ${tag}`);
        images = images?.filter((i) => i !== tag);
        return true;
      },
      ...over.host,
    },
    cliVersion: async () => version,
    useImage: (tag) => void (inUse = tag),
    modelsStale: async () => void did.push("models stale"),
    refreshModels: async () => void did.push("refresh models"),
    isDraining: () => draining,
    tellOwner: async (text) => {
      if (dmWorks) dms.push(text);
      return dmWorks;
    },
    log: () => {},
    ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== "host")),
  });
const state = (): TurnImageState => parseTurnImageState(stored);
const DONE = [`build 2.1.352 ${NEW}`, `selftest 2.1.352 ${NEW}`, "models stale", "refresh models"];

describe("bug #122: the sandbox image follows the host's claude CLI", () => {
  test("a different version is built under its own tag, tested, switched to, and then the models are refreshed", async () => {
    const u = start();
    expect(inUse).toBe(OLD);
    await u.tick();
    expect(did).toEqual(DONE);
    expect(inUse).toBe(NEW);
    expect(state()).toEqual({ active: NEW, previous: OLD, built: [NEW], testing: "", blockedTold: false, checkedAt: now, catalogDue: false });
    expect(images).toContain(OLD);
    expect(dms).toEqual([]);
  });

  test("the switch survives a restart, and the same version is left alone", async () => {
    await start().tick();
    did = [];
    inUse = "";
    const u = start();
    expect(inUse).toBe(NEW); // before any look: the first keeper and turn need it
    for (let i = 0; i < 3; i++) {
      now += DAY;
      await u.tick();
    }
    expect(did).toEqual([]);
  });

  test("it compares once a day", async () => {
    const u = start();
    await u.tick();
    version = "2.1.353 (Claude Code)";
    did = [];
    now += DAY - HOUR;
    await u.tick();
    expect(did).toEqual([]);
    now += HOUR;
    await u.tick();
    expect(inUse).toBe(NEXT);
    expect(state().previous).toBe(NEW);
  });

  test("the switch is the last step: until the selftest has passed turns stay on the old image", async () => {
    await start({
      host: {
        selftest: async () => {
          expect(inUse).toBe(OLD);
          expect(state().active).toBe("");
          return undefined;
        },
      } as unknown as TurnImageDeps["host"],
    }).tick();
    expect(inUse).toBe(NEW);
  });

  for (const step of ["build", "selftest"] as const) {
    test(`a failed ${step} keeps the old image, removes the new one and tells the owner once; three tries, then it waits for a new version`, async () => {
      const broken = () => "exit 1: boom";
      if (step === "build") buildResult = broken;
      else selftestResult = broken;
      const u = start();
      await u.tick();
      expect(inUse).toBe(OLD);
      expect(state()).toMatchObject({ active: "", built: [], failed: { tag: NEW, tries: 1, told: true, kept: false } });
      expect(images).not.toContain(NEW);
      expect(did).not.toContain("models stale");
      await u.tick(); // the same day: nothing
      const tries = () => did.filter((d) => d.startsWith("build")).length;
      expect(tries()).toBe(1);
      for (let i = 0; i < 6; i++) {
        now += DAY;
        await u.tick();
      }
      expect(tries()).toBe(3);
      expect(dms).toHaveLength(1);
      expect(dms[0]).toContain("boom");
      version = "2.1.353 (Claude Code)";
      buildResult = selftestResult = () => undefined;
      await u.tick();
      expect(inUse).toBe(NEXT);
      expect(state().failed).toBeUndefined();
    });
  }

  test("a build VM without internet costs no try: looked at hourly, one DM, and the image is built once it gets out", async () => {
    buildResult = () => ({ blocked: "vm" });
    const builds = () => did.filter((d) => d.startsWith("build")).length;
    for (let i = 1; i <= 30; i++) {
      await start().tick(); // a restart in between changes nothing
      expect(builds()).toBe(i);
      now += HOUR;
    }
    expect(inUse).toBe(OLD);
    expect(state()).toMatchObject({ active: "", testing: NEW, blockedTold: true });
    expect(state().failed).toBeUndefined();
    expect(did).not.toContain(`remove ${NEW}`);
    version = "2.1.353 (Claude Code)"; // another version is the same block: no second DM
    await start().tick();
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain("likely cause");
    buildResult = () => undefined;
    now += HOUR;
    await start().tick();
    expect(inUse).toBe(NEXT);
    expect(state().blockedTold).toBe(false);
    version = "2.1.354 (Claude Code)";
    buildResult = () => ({ blocked: "vm" });
    now += DAY;
    await start().tick();
    expect(dms).toHaveLength(2);
  });

  test("a real failure between blocked looks still counts and is told; a blocked DM that did not go out is sent later", async () => {
    dmWorks = false;
    buildResult = () => ({ blocked: "vm" });
    const u = start();
    await u.tick();
    expect(state().blockedTold).toBe(false);
    dmWorks = true;
    await u.tick();
    expect(dms).toHaveLength(1);
    buildResult = () => "exit 1: boom";
    await u.tick();
    expect(state()).toMatchObject({ blockedTold: true, testing: "", failed: { tag: NEW, tries: 1, told: true } });
    expect(dms).toHaveLength(2);
    buildResult = () => ({ blocked: "vm" });
    now += DAY;
    await u.tick();
    expect(state().failed?.tries).toBe(1);
    expect(dms).toHaveLength(2);
  });

  test("a blocked build while a restart drains sends nothing", async () => {
    buildResult = () => {
      draining = true;
      return { blocked: "vm" };
    };
    await start().tick();
    expect(dms).toEqual([]);
    expect(state()).toMatchObject({ testing: NEW, blockedTold: false });
  });

  test("out of tries, an image a person built is tested once more, within the hour", async () => {
    selftestResult = () => "exit 1";
    const u = start();
    for (let i = 0; i < 4; i++) {
      await u.tick();
      now += DAY;
    }
    await u.tick();
    did = [];
    images?.push(NEW);
    now += HOUR;
    await u.tick();
    expect(did).toEqual([`selftest 2.1.352 ${NEW}`, `remove ${NEW}`]);
    expect(dms).toHaveLength(2);
    images?.push(NEW);
    selftestResult = () => undefined;
    await u.tick();
    expect(inUse).toBe(NEW);
  });

  for (const tries of [1, 2]) {
    test(`after try ${tries}, an image a person built is tested and switched to at the next look`, async () => {
      buildResult = () => "exit 1: boom";
      const u = start();
      for (let i = 0; i < tries; i++) {
        now += DAY;
        await u.tick();
      }
      expect(state().failed?.tries).toBe(tries);
      did = [];
      now += HOUR;
      await u.tick();
      expect(did).toEqual([]); // no image by hand: no extra try within the day
      images?.push(NEW);
      now += HOUR;
      await u.tick();
      expect(did).toEqual(DONE.slice(1));
      expect(inUse).toBe(NEW);
    });
  }

  test("an image built by hand that fails is tested once, told, and costs none of the bot's own tries", async () => {
    buildResult = selftestResult = () => "exit 1: boom";
    const u = start();
    await u.tick();
    did = [];
    images?.push(NEW);
    for (let i = 0; i < 20; i++) {
      now += HOUR;
      await u.tick();
      expect(inUse).toBe(OLD);
    }
    expect(did).toEqual([`selftest 2.1.352 ${NEW}`, `remove ${NEW}`]);
    expect(state().failed?.tries).toBe(1);
    expect(dms).toHaveLength(2);
    for (let i = 0; i < 6; i++) {
      now += DAY;
      await u.tick();
    }
    expect(did.filter((d) => d.startsWith("build"))).toHaveLength(2);
    expect(dms).toHaveLength(2);
  });

  test("an image of the bot's own second try that a restart left untested is no image built by hand", async () => {
    buildResult = () => "exit 1: boom";
    await start().tick();
    now += DAY;
    buildResult = () => void (draining = true);
    await start().tick();
    expect(images).toContain(NEW);
    draining = false;
    selftestResult = () => "exit 1: boom";
    await start().tick();
    expect(state().failed?.tries).toBe(2);
    expect(dms).toHaveLength(1);
  });

  test("an image built by hand while the bot's own build is blocked is a person's: its failure is told and costs no try", async () => {
    buildResult = () => "exit 1: boom";
    await start().tick();
    buildResult = () => ({ blocked: "vm" });
    now += DAY;
    await start().tick();
    expect(dms).toHaveLength(2); // the failure, and the block
    images?.push(NEW);
    selftestResult = () => "exit 1: boom";
    now += HOUR;
    await start().tick();
    expect(images).not.toContain(NEW);
    expect(state().failed).toMatchObject({ tries: 1, told: true });
    expect(dms).toHaveLength(3);
  });

  for (const tries of [1, 3]) {
    test(`after try ${tries}, a restart during the test of an image built by hand does not lose whose it was`, async () => {
      buildResult = () => "exit 1: boom";
      for (let i = 0; i < tries; i++) {
        now += DAY;
        await start().tick();
      }
      images?.push(NEW);
      selftestResult = () => {
        draining = true;
        return "killed";
      };
      now += HOUR;
      await start().tick();
      draining = false;
      selftestResult = () => "exit 1: boom";
      await start().tick();
      expect(images).not.toContain(NEW);
      expect(state().failed).toMatchObject({ tries, told: true });
      expect(dms).toHaveLength(2);
    });
  }

  for (const tries of [1, 2]) {
    for (const running of [false, true]) {
      test(`after try ${tries}, an image that is there after a restart cut the bot's own build is a try, and its failure is told once${running ? " (a build still runs at the first look)" : ""}`, async () => {
        buildResult = () => "exit 1: boom";
        for (let i = 0; i < tries; i++) {
          now += DAY;
          await start().tick();
        }
        now += DAY;
        buildResult = () => {
          draining = true;
          return "killed";
        };
        await start().tick();
        expect(images).not.toContain(NEW);
        draining = false;
        if (running) await start({ host: { clearLeftovers: async () => false } as unknown as TurnImageDeps["host"] }).tick();
        images?.push(NEW);
        selftestResult = () => "exit 1: boom";
        const u = start();
        for (let i = 0; i < 20; i++) {
          now += HOUR;
          await u.tick();
        }
        expect(images).not.toContain(NEW);
        expect(state().failed).toMatchObject({ tries: tries + 1, told: true });
        expect(dms).toHaveLength(2);
        buildResult = () => "exit 1: boom";
        did = [];
        for (let i = 0; i < 6; i++) {
          now += DAY;
          await u.tick();
        }
        expect(did.filter((d) => d.startsWith("build"))).toHaveLength(2 - tries); // three in all
        expect(dms).toHaveLength(2);
      });
    }
  }

  test("an image that had stayed, removed by hand, does not hide whose image a cut build left", async () => {
    selftestResult = () => "exit 1: boom";
    await start({ host: { remove: async () => false } as unknown as TurnImageDeps["host"] }).tick();
    expect(state().failed).toMatchObject({ tries: 1, kept: true });
    images = [OLD];
    now += DAY;
    buildResult = () => {
      draining = true;
      return "killed";
    };
    await start().tick();
    draining = false;
    images.push(NEW);
    now += HOUR;
    await start().tick();
    expect(state().failed).toMatchObject({ tries: 2, told: true });
    expect(dms).toHaveLength(2);
  });

  /** `tries` failed tries whose image could not be removed, the owner told once. */
  const stayed = async (tries: number) => {
    selftestResult = () => "exit 1: boom";
    for (let i = 0; i < tries; i++) {
      now += DAY;
      await start({ host: { remove: async () => false } as unknown as TurnImageDeps["host"] }).tick();
    }
    expect(state().failed).toMatchObject({ tries, told: true, kept: true });
    did = [];
  };

  for (const tries of [1, 2]) {
    for (const looks of [1, 3]) {
      for (const passes of [true, false]) {
        test(`after try ${tries}, an image that had stayed, gone for ${looks} look(s) and built again by hand, is a request (it ${passes ? "passes" : "fails"})`, async () => {
          await stayed(tries);
          images = [OLD];
          const u = start();
          for (let i = 0; i < looks; i++) {
            now += HOUR;
            await u.tick();
          }
          expect(did).toEqual([]); // its being gone starts no build of the bot's own
          expect(dms).toHaveLength(1);
          images.push(NEW);
          if (passes) selftestResult = () => undefined;
          now += HOUR;
          await u.tick();
          expect(did).toEqual(passes ? DONE.slice(1) : [`selftest 2.1.352 ${NEW}`, `remove ${NEW}`]);
          expect(inUse).toBe(passes ? NEW : OLD);
          expect(dms).toHaveLength(passes ? 1 : 2);
          if (passes) return;
          expect(state().failed).toMatchObject({ tries, told: true });
          for (let i = 0; i < 6; i++) {
            now += DAY;
            await start().tick();
          }
          expect(did.filter((d) => d.startsWith("build"))).toHaveLength(3 - tries);
          expect(dms).toHaveLength(2);
        });
      }
    }

    test(`after try ${tries}, a failed image that had stayed and is gone leaves the bot its daily tries and one DM`, async () => {
      await stayed(tries);
      images = [OLD];
      const u = start();
      for (let i = 0; i < 6 * 24; i++) {
        now += HOUR;
        await u.tick();
        if (i < 22) expect(did).toEqual([]);
      }
      expect(did.filter((d) => d.startsWith("build"))).toHaveLength(3 - tries);
      expect(dms).toHaveLength(1);
    });
  }

  test("out of tries, a failed image that had stayed and is gone is built again at the next look, once", async () => {
    await stayed(3);
    images = [OLD];
    const u = start();
    for (let i = 0; i < 48; i++) {
      now += HOUR;
      await u.tick();
    }
    expect(did).toEqual([...DONE.slice(0, 2), `remove ${NEW}`]);
    expect(state().failed).toMatchObject({ tries: 3, told: true });
    expect(dms).toHaveLength(2);
  });

  test("a look that cannot list the images does not take the one that had stayed for gone", async () => {
    await stayed(1);
    const u = start();
    images = undefined;
    now += HOUR;
    await u.tick();
    expect(state().failed?.kept).toBe(true);
    images = [OLD, NEW];
    now += HOUR;
    await u.tick();
    expect(did).toEqual([]);
  });

  test("a restart during the bot's own second test of an image that had stayed tells nothing again", async () => {
    selftestResult = () => "exit 1: boom";
    const host = { remove: async () => false } as unknown as TurnImageDeps["host"];
    await start({ host }).tick();
    now += DAY;
    selftestResult = () => {
      draining = true;
      return "killed";
    };
    await start({ host }).tick();
    draining = false;
    selftestResult = () => "exit 1: boom";
    now += HOUR;
    await start({ host }).tick();
    expect(state().failed).toMatchObject({ tries: 2, told: true });
    expect(dms).toHaveLength(1);
  });

  test("a container service that goes down in every build starts no hourly retries: three tries, one DM", async () => {
    const u = start({ host: { remove: async () => false } as unknown as TurnImageDeps["host"] });
    buildResult = () => {
      images = undefined;
      return "exit 1: no service";
    };
    for (let i = 0; i < 5 * 24; i++) {
      images = [OLD];
      await u.tick();
      if (i === 1) expect(did).toHaveLength(1); // not again within the day
      now += HOUR;
    }
    expect(did).toEqual(Array(3).fill(`build 2.1.352 ${NEW}`));
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain("bin/container-build.sh --cli-version 2.1.352"); // nothing stayed, so nothing to remove
    images = [OLD, NEW];
    await u.tick();
    expect(inUse).toBe(NEW);
  });

  test("a selftest that fails with the container service down leaves its image there: no request either", async () => {
    const u = start({ host: { remove: async () => false } as unknown as TurnImageDeps["host"] });
    selftestResult = () => {
      images = undefined;
      return "exit 1: no service";
    };
    for (let i = 0; i < 5 * 24; i++) {
      images = [OLD, NEW];
      await u.tick();
      now += HOUR;
    }
    expect(did).toEqual(Array(3).fill(`selftest 2.1.352 ${NEW}`));
    expect(dms).toHaveLength(1);
  });

  test("a failed image that could not be removed is no request to try again", async () => {
    selftestResult = () => "exit 1";
    const u = start({ host: { remove: async () => false } as unknown as TurnImageDeps["host"] });
    await u.tick();
    now += HOUR;
    await u.tick();
    expect(did.filter((d) => d.startsWith("selftest"))).toHaveLength(1);
    for (let i = 0; i < 30; i++) {
      now += DAY;
      await u.tick();
    }
    expect(did.filter((d) => d.startsWith("selftest"))).toHaveLength(3);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain(`container image delete ${NEW}`);
    images = [OLD]; // a person removed it, as the DM says: one more try
    selftestResult = () => undefined;
    now += HOUR;
    await u.tick();
    expect(inUse).toBe(NEW);
  });

  test("a DM that did not go out is sent at the next look, without another try", async () => {
    buildResult = () => "exit 1";
    dmWorks = false;
    const u = start();
    await u.tick();
    expect(state().failed?.told).toBe(false);
    dmWorks = true;
    now += HOUR;
    await u.tick();
    await u.tick();
    expect(dms).toHaveLength(1);
    expect(did.filter((d) => d.startsWith("build"))).toHaveLength(1);
  });

  test("a missing active image is built and tested again at the next look, not the next day", async () => {
    const u = start();
    await u.tick();
    did = [];
    images = [OLD];
    now += HOUR;
    await u.tick();
    expect(did).toEqual(DONE);
    expect(state()).toMatchObject({ active: NEW, previous: OLD });
  });

  describe("the image in use is gone", () => {
    const outcomes = {
      "a failed build": () => void (buildResult = () => "exit 1: boom"),
      "a failed selftest": () => void (selftestResult = () => "exit 1: boom"),
      "a registry out of reach": () => void (buildResult = () => ({ blocked: "host" })),
    };
    /** Switched to NEW and then NEXT, so NEXT is in use and NEW is the previous one; then only `left` is there. */
    const lose = async (left: string[]) => {
      const u = start();
      await u.tick();
      version = "2.1.353 (Claude Code)";
      now += DAY;
      await u.tick();
      expect(state()).toMatchObject({ active: NEXT, previous: NEW });
      images = [...left];
      did = [];
      now += HOUR;
      return u;
    };
    for (const [name, breakIt] of Object.entries(outcomes)) {
      for (const [left, to] of [[[OLD, NEW], NEW], [[OLD], OLD]] as const) {
        test(`${name}: turns go to ${to} and stay there, and the DM says so`, async () => {
          const u = await lose([...left]);
          breakIt();
          for (let i = 0; i < 6; i++) {
            await u.tick();
            expect(inUse).toBe(to);
            expect(images).toContain(to);
            now += DAY;
          }
          expect(dms).toHaveLength(1);
          expect(dms[0]).toContain(`Turns run on \`${to}\`.`);
          inUse = "";
          start();
          expect(inUse).toBe(to); // a restart too
          buildResult = selftestResult = () => undefined;
          version = "2.1.354 (Claude Code)";
          await u.tick();
          expect(inUse).toBe("jarvis-turn:1-2.1.354");
          expect(state().previous).toBe(to);
        });
      }

      test(`${name} with no image left: the DM says sandboxed turns fail, and building the first image again ends it`, async () => {
        const u = await lose([]);
        breakIt();
        for (let i = 0; i < 6; i++) {
          await u.tick();
          expect(inUse).toBe(OLD); // not there: turns fail, and never run on the untested one
          now += HOUR;
        }
        expect(dms).toHaveLength(1);
        expect(dms[0]).toContain("Sandboxed turns fail until an image is there: `bin/container-build.sh`");
        expect(dms[0]).not.toContain("Turns run on");
        images?.push(OLD);
        await u.tick();
        expect(inUse).toBe(OLD);
      });
    }

    for (const left of [[OLD, NEW], [OLD], []]) {
      test(`the rebuilt image serves no turn while its selftest runs (left: ${left.join(", ") || "none"})`, async () => {
        const u = await lose(left);
        let seen = "";
        selftestResult = () => {
          seen = inUse;
          return undefined;
        };
        await u.tick();
        expect(seen).toBe(left.at(-1) ?? OLD);
        expect(did.slice(0, 2)).toEqual([`build 2.1.353 ${NEXT}`, `selftest 2.1.353 ${NEXT}`]);
        expect(inUse).toBe(NEXT);
      });
    }

    test("a look that could not build yet goes on at the next one, not the next day", async () => {
      await lose([OLD]);
      await start({ host: { clearLeftovers: async () => false } as unknown as TurnImageDeps["host"] }).tick();
      expect(inUse).toBe(OLD);
      now += HOUR;
      await start().tick();
      expect(inUse).toBe(NEXT);
    });

    test("turns leave it even when the host's CLI version cannot be read", async () => {
      const u = await lose([OLD, NEW]);
      version = "";
      await u.tick();
      expect(inUse).toBe(NEW);
      expect(did).toEqual([]);
    });
  });

  test("a rebuilt active image a restart left untested is tested before it counts as done", async () => {
    await start().tick();
    images = [OLD];
    selftestResult = () => {
      draining = true;
      return "killed";
    };
    await start().tick();
    expect(state()).toMatchObject({ testing: NEW });
    expect(state().failed).toBeUndefined();
    draining = false;
    selftestResult = () => undefined;
    did = [];
    await start().tick();
    expect(did[0]).toBe(`selftest 2.1.352 ${NEW}`);
    expect(state().testing).toBe("");
  });

  test("a restart between the switch and the refresh still refreshes the models, once", async () => {
    await expect(start({ modelsStale: () => Promise.reject(new Error("the process ended")) }).tick()).rejects.toThrow();
    expect(state()).toMatchObject({ active: NEW, catalogDue: true });
    did = [];
    const u = start();
    await u.tick();
    await u.tick();
    expect(did).toEqual(["models stale", "refresh models"]);
  });

  test("while a restart drains nothing starts: no look, no selftest after the build, no switch after the selftest", async () => {
    draining = true;
    await start().tick();
    expect(did).toEqual([]);
    draining = false;
    buildResult = () => void (draining = true);
    await start().tick();
    expect(did).toEqual([`build 2.1.352 ${NEW}`]);
    draining = false;
    selftestResult = () => void (draining = true);
    await start().tick();
    expect(did).toEqual([`build 2.1.352 ${NEW}`, `selftest 2.1.352 ${NEW}`]);
    expect(inUse).toBe(OLD);
    draining = false;
    selftestResult = () => undefined;
    await start().tick();
    expect(inUse).toBe(NEW);
  });

  test("one at a time: looks during a build share it, and a script still running elsewhere is waited for", async () => {
    const u = start();
    await Promise.all([u.tick(), u.tick(), u.tick()]);
    expect(did).toEqual(DONE);
    stored = undefined;
    images = [OLD];
    did = [];
    await start({ host: { clearLeftovers: async () => false } as unknown as TurnImageDeps["host"] }).tick();
    expect(did).toEqual([]);
    expect(state().failed).toBeUndefined();
  });

  test("a container service that is down, or a version that is not one, costs no try", async () => {
    images = undefined;
    await start().tick();
    images = [OLD];
    version = "2.1.352; rm -rf /";
    await start().tick();
    expect(did).toEqual([]);
    expect(stored).toBeUndefined();
  });

  test("it keeps the previous image and prunes only older ones it built and nothing runs on", async () => {
    const u = start();
    await u.tick();
    for (const v of ["353", "354"]) {
      version = `2.1.${v} (Claude Code)`;
      now += DAY;
      used = undefined; // unreadable: nothing goes
      await u.tick();
    }
    expect(images).toContain(NEW);
    used = [`docker.io/library/${NEW}`];
    now += DAY;
    await u.tick();
    expect(images).toContain(NEW); // a turn still runs on it
    used = [];
    now += DAY;
    await u.tick();
    expect(images).toEqual([OLD, "node:22", NEXT, "jarvis-turn:1-2.1.354"]); // the hand-built one is not the bot's to remove
    expect(state().built).toEqual([NEXT, "jarvis-turn:1-2.1.354"]);
  });

  test("the host going back to the previous version switches back without a build", async () => {
    const u = start();
    await u.tick();
    version = "2.1.353 (Claude Code)";
    now += DAY;
    await u.tick();
    did = [];
    version = "2.1.352 (Claude Code)";
    now += DAY;
    await u.tick();
    expect(did).toEqual(DONE.slice(1));
    expect(state()).toMatchObject({ active: NEW, previous: NEXT });
  });
});
