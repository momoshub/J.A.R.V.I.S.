/**
 * Keeps the sandbox image (`TURN_SANDBOX=container`) at the host's claude CLI version, so a model that needs a newer CLI
 * also runs in a contained turn.
 *
 * Once a day it compares the two. Different: build a new image under its own tag, run the container selftest against it,
 * and switch only when that passes. The old image stays for a rollback, and turns already running on it are left alone.
 * A failure keeps the old image and is told to the owner once per version; an image a person then builds by hand is tested
 * at the next look, and the owner hears when it fails. When the image in use is gone, turns first go
 * back to the last one that worked. An operator's `TURN_SANDBOX_IMAGE` is a pin: none of this is wired then.
 */
import {
  MAX_IMAGE_TRIES,
  activeImageOf,
  fallbackImage,
  imageBlockedMessage,
  imageFailedMessage,
  parseCliVersion,
  parseTurnImageState,
  prunableImages,
  turnImageTag,
  type BlockedSide,
  type TurnImageState,
} from "../domain/turnImage.ts";

/** Undefined: it went well. Otherwise why not. */
export type ImageOutcome = string | undefined;
/** The npm registry was out of reach: nothing was tried, so it is no failure of this image. */
export type BuildBlocked = { readonly blocked: BlockedSide };

/** What the updater needs from the host's container CLI. */
export type TurnImageHost = {
  /** Every local image, or undefined when it cannot be told (the container service is down). */
  readonly images: () => Promise<readonly string[] | undefined>;
  /** The images of every container there is, or undefined when it cannot be told. */
  readonly used: () => Promise<readonly string[] | undefined>;
  /** Remove what dead builds and selftests left. False: one is still running. */
  readonly clearLeftovers: () => Promise<boolean>;
  readonly build: (cliVersion: string, tag: string) => Promise<ImageOutcome | BuildBlocked>;
  readonly selftest: (cliVersion: string, tag: string) => Promise<ImageOutcome>;
  /** True once the image is gone. */
  readonly remove: (tag: string) => Promise<boolean>;
};

export type TurnImageDeps = {
  readonly clock: () => number;
  readonly load: () => string | undefined;
  readonly save: (json: string) => void;
  readonly host: TurnImageHost;
  /** `claude --version` on the host. */
  readonly cliVersion: () => Promise<string>;
  /** The image new turns start in from now on. */
  readonly useImage: (tag: string) => void;
  /** Make a model refresh due, aliases included; resolves once that is stored. */
  readonly modelsStale: () => Promise<void>;
  readonly refreshModels: () => Promise<void>;
  readonly isDraining: () => boolean;
  /** True once the owner has it. */
  readonly tellOwner: (text: string) => Promise<boolean>;
  readonly log: (line: string) => void;
};

const DAY_MS = 24 * 60 * 60_000;

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const createTurnImageUpdater = (deps: TurnImageDeps) => {
  const { clock, host, log } = deps;
  const state = (): TurnImageState => parseTurnImageState(deps.load());
  const save = (change: Partial<TurnImageState>): TurnImageState => {
    const next = { ...state(), ...change };
    deps.save(JSON.stringify(next));
    return next;
  };
  // Before the first turn and the first keeper of this process.
  deps.useImage(activeImageOf(state()));

  /** The refresh a switch owes. Flagged in the same write as the switch, so a restart in between does not lose it. */
  const settleModels = async (): Promise<void> => {
    if (!state().catalogDue) return;
    await deps.modelsStale();
    save({ catalogDue: false });
    if (!deps.isDraining()) await deps.refreshModels();
  };

  const tell = (text: string): Promise<boolean> =>
    deps.tellOwner(text).catch((e: unknown) => {
      log(`the owner could not be told: ${why(e)}`);
      return false;
    });

  /** `serving`: the image turns run in meanwhile, undefined when it is gone and they fail. */
  const tellFailure = async (serving: string | undefined): Promise<void> => {
    const { failed } = state();
    if (!failed || failed.told) return;
    if (await tell(imageFailedMessage(failed, serving))) save({ failed: { ...failed, told: true } });
  };

  /** Only the bot's own older images; the active one, the previous one and any a container runs on stay. */
  const prune = async (): Promise<void> => {
    const gone: string[] = [];
    for (const tag of prunableImages(state(), await host.used())) if (await host.remove(tag)) gone.push(tag);
    if (gone.length === 0) return;
    save({ built: state().built.filter((t) => !gone.includes(t)) });
    log(`removed ${gone.join(", ")}`);
  };

  /**
   * `wasThere`: it got as far as an image. `byHand`: a person asked for this try, so it is none of the bot's own. `tellAgain`:
   * it is or may be a person's image, so its failure is told whatever was told before.
   */
  const fail = async (tag: string, reason: string, t: { wasThere: boolean; byHand: boolean; tellAgain: boolean; serving: string | undefined }): Promise<void> => {
    const s = state();
    const last = s.failed?.tag === tag ? s.failed : undefined;
    // The tag is the bot's own naming, so a failed image there goes whoever built it; the previous one stays for a rollback.
    const removed = tag !== s.previous && (await host.remove(tag));
    const images = removed ? [] : await host.images();
    // No list: a build that failed left no image, a failed selftest did.
    const kept = images ? images.includes(tag) : t.wasThere;
    save({
      built: s.built.filter((t) => t !== tag || kept),
      testing: "",
      testingBy: undefined,
      failed: { tag, tries: (last?.tries ?? 0) + (t.byHand ? 0 : 1), why: reason.slice(0, 500), told: !t.tellAgain && (last?.told ?? false), kept },
      checkedAt: clock(),
    });
    log(`${tag} is not in use: ${reason}`);
    await tellFailure(t.serving);
  };

  /** Costs no try. `testing` stays set, so the next hourly look goes on with it. */
  const blocked = async (tag: string, side: BlockedSide, serving: string | undefined): Promise<void> => {
    log(`${tag} cannot be built: the ${side === "host" ? "host" : "build VM"} does not reach the npm registry, trying again in an hour`);
    save({ testingBy: undefined });
    if (!state().blockedTold && (await tell(imageBlockedMessage(tag, serving, side)))) save({ blockedTold: true });
  };

  /**
   * The image in use is gone: turns go to the last one that worked, and the wanted one is built and tested like any other
   * update, so it never serves a turn untested. With none left this names the default image, and turns fail until it or a
   * tested one is there.
   */
  const fallBack = (images: readonly string[]): void => {
    const s = state();
    const gone = activeImageOf(s);
    const to = fallbackImage(s, images);
    if (to === gone) return;
    // `checkedAt`: a new image is wanted now, not at the next daily check.
    save({ active: to, previous: to === s.previous ? "" : s.previous, checkedAt: 0 });
    deps.useImage(to);
    log(`${gone} is gone, turns now use ${to}${images.includes(to) ? "" : ", which is missing too"}`);
  };

  const look = async (): Promise<void> => {
    await settleModels();
    const images = await host.images();
    if (!images) return log("the local images cannot be listed, trying again in an hour");
    if (!images.includes(activeImageOf(state()))) fallBack(images);
    const before = state();
    const active = activeImageOf(before);
    const missing = !images.includes(active);
    const serving = missing ? undefined : active;
    await tellFailure(serving);
    const version = parseCliVersion(await deps.cliVersion());
    if (!version) return log("`claude --version` gave no version I can read, trying again in an hour");
    const wanted = turnImageTag(version);

    const last = before.failed?.tag === wanted ? before.failed : undefined;
    const spent = !!last && last.tries >= MAX_IMAGE_TRIES;
    // The failed image that had stayed is gone: one that is there later is a new one, so a request. Out of tries its being
    // gone is the request itself, below.
    const failed = last?.kept && !spent && !images.includes(wanted) ? save({ failed: { ...last, kept: false } }).failed : last;
    // A restart cut the last attempt short: the image may be there, but it has not passed.
    const halfDone = before.testing === wanted;
    const startedBy = halfDone ? before.testingBy : undefined;
    // A person built the image after a failed try, or while the bot's own build was blocked: that asks for a look now. Out
    // of tries, removing the one that had stayed asks too. A try that was cut short stays whose it was.
    const asked = !!failed && (images.includes(wanted) ? !failed.kept || halfDone : failed.kept && spent);
    const byHand = !!failed && (startedBy === "person" || (!startedBy && asked));
    // A restart cut the bot's own build and the image is there now: that build may have ended, or a person made it. It
    // counts as the bot's try, so the limit holds, but its failure is told.
    const unsure = !!failed && startedBy === "bot" && images.includes(wanted);
    const sinceCheck = clock() - before.checkedAt;
    // No image at all stops every contained turn: that does not wait for the daily check.
    if (!byHand && !missing && !halfDone && sinceCheck >= 0 && sinceCheck < DAY_MS) return;
    if (wanted === active) {
      await prune();
      save({ checkedAt: clock() });
      return;
    }
    if (spent && !byHand) return;
    if (!(await host.clearLeftovers())) return log("a build or selftest is already running, waiting for it");

    save({ testing: wanted, testingBy: byHand ? "person" : images.includes(wanted) && !unsure ? "built" : "bot", built: [...new Set([...before.built, wanted])] });
    // `isDraining` again after each step: a restart is waiting, so nothing new starts, and the next process goes on from here.
    if (deps.isDraining()) return;
    if (!images.includes(wanted)) {
      log(`building ${wanted} (active: ${active}${missing ? ", missing" : ""})`);
      const error = await host.build(version, wanted);
      if (!error && !byHand) save({ testingBy: "built" });
      if (deps.isDraining()) return;
      if (typeof error === "object") return blocked(wanted, error.blocked, serving);
      if (error) return fail(wanted, `the build failed: ${error}`, { wasThere: false, byHand, tellAgain: byHand, serving });
      save({ blockedTold: false });
    }
    const error = await host.selftest(version, wanted);
    if (deps.isDraining()) return;
    if (error) return fail(wanted, `the selftest failed: ${error}`, { wasThere: true, byHand, tellAgain: byHand || unsure, serving });

    // An image that is gone is nothing to roll back to.
    const previous = missing ? before.previous : active;
    save({ active: wanted, previous: previous === wanted ? "" : previous, testing: "", testingBy: undefined, failed: undefined, checkedAt: clock(), catalogDue: true });
    deps.useImage(wanted);
    log(`switched to ${wanted}${previous ? `, kept ${previous}` : ""}`);
    await prune();
    await settleModels();
  };

  let running: Promise<void> | undefined;
  return {
    /** One look: cheap unless the daily check is due or the active image is gone. One at a time. */
    tick: (): Promise<void> => {
      if (deps.isDraining()) return Promise.resolve();
      running ??= look().finally(() => (running = undefined));
      return running;
    },
  };
};

export type TurnImageUpdater = ReturnType<typeof createTurnImageUpdater>;
