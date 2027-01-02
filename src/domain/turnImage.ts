/**
 * The image a contained turn runs in (`TURN_SANDBOX=container`), kept at the host's claude CLI version: the pure rules.
 *
 * One tag per image version and CLI version (`jarvis-turn:1-2.1.352`), so a build never overwrites the image in use.
 * What is active lives in one setting (`turn_image`); `application/turnImage.ts` moves it.
 */
const REPO = "jarvis-turn";
/** `IMAGE_VERSION` of `bin/container-build.sh` (a test holds the two together). */
export const TURN_IMAGE_VERSION = 1;
/** What `bin/container-build.sh` builds without arguments: the image until the bot has switched once. */
export const DEFAULT_TURN_IMAGE = `${REPO}:${TURN_IMAGE_VERSION}`;

const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const TAG = /^jarvis-turn:[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$/;

/** The version in `claude --version` output (`2.1.352 (Claude Code)`), or undefined for any other text: it goes on a command line. */
export const parseCliVersion = (text: string): string | undefined => {
  const version = text.trim().replace(/ \(Claude Code\)$/, "");
  return VERSION.test(version) ? version : undefined;
};

export const turnImageTag = (cliVersion: string): string => `${DEFAULT_TURN_IMAGE}-${cliVersion}`;

/** The command that builds `image`, for a person to run. */
export const buildCommandOf = (image: string): string => {
  if (image === DEFAULT_TURN_IMAGE) return "bin/container-build.sh";
  const version = image.startsWith(`${DEFAULT_TURN_IMAGE}-`) ? image.slice(DEFAULT_TURN_IMAGE.length + 1) : "";
  return `bin/container-build.sh --cli-version ${VERSION.test(version) ? version : "<claude version>"} --tag ${image}`;
};

/** `container list` and `container image list` name a local image `docker.io/library/<name>`. */
export const shortImageName = (ref: string): string => ref.replace(/^docker\.io\/library\//, "");

/** A wanted image that could not be built or did not pass its selftest. */
export type FailedImage = {
  readonly tag: string;
  readonly tries: number;
  readonly why: string;
  /** The owner has the DM. */
  readonly told: boolean;
  /** The image is still there (it is the previous one, or could not be removed), so its being there is no request to try again. Out of tries, its being gone is. */
  readonly kept: boolean;
};

export type TurnImageState = {
  /** Empty: `DEFAULT_TURN_IMAGE`. */
  readonly active: string;
  readonly previous: string;
  /** Tags the bot built and has not removed: the only ones it may prune. */
  readonly built: readonly string[];
  /** The tag being built or tested: its image may be there, but it has not passed a selftest. Empty: none. */
  readonly testing: string;
  /**
   * Who asked for the try in `testing`; `built`: the bot did, and it knows the image, as it saw its build end well
   * or found the image there at the start. Absent once the build was blocked: nothing was built, so an image there is a
   * person's.
   */
  readonly testingBy?: "bot" | "built" | "person";
  readonly failed?: FailedImage;
  /** The owner has the DM that a build could not be tried; the next one waits until a build got through. */
  readonly blockedTold: boolean;
  /** When the last daily check ended. */
  readonly checkedAt: number;
  /** A switch whose model refresh has not been asked for yet. */
  readonly catalogDue: boolean;
};

export const EMPTY_TURN_IMAGE: TurnImageState = { active: "", previous: "", built: [], testing: "", blockedTold: false, checkedAt: 0, catalogDue: false };

const isTag = (v: unknown): v is string => typeof v === "string" && TAG.test(v);
const isTagOrEmpty = (v: unknown): v is string => v === "" || isTag(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const isFailed = (v: unknown): v is FailedImage => {
  const f = v as FailedImage | null;
  return typeof f === "object" && f !== null && isTag(f.tag) && isCount(f.tries) && typeof f.why === "string" && typeof f.told === "boolean" && typeof f.kept === "boolean";
};

/** The stored setting; anything that is not exactly this shape is the empty state (the default image, nothing to prune). */
export const parseTurnImageState = (raw: string | undefined): TurnImageState => {
  if (!raw) return EMPTY_TURN_IMAGE;
  let s: Partial<TurnImageState> | null;
  try {
    s = JSON.parse(raw) as Partial<TurnImageState> | null;
  } catch {
    return EMPTY_TURN_IMAGE;
  }
  if (typeof s !== "object" || s === null) return EMPTY_TURN_IMAGE;
  const { active, previous, built, testing, testingBy, failed, blockedTold, checkedAt, catalogDue } = s;
  if (!isTagOrEmpty(active) || !isTagOrEmpty(previous) || !isTagOrEmpty(testing) || !Array.isArray(built) || !built.every(isTag)) return EMPTY_TURN_IMAGE;
  if (!isCount(checkedAt) || typeof catalogDue !== "boolean" || typeof blockedTold !== "boolean" || (failed !== undefined && !isFailed(failed))) return EMPTY_TURN_IMAGE;
  if (testingBy !== undefined && testingBy !== "bot" && testingBy !== "built" && testingBy !== "person") return EMPTY_TURN_IMAGE;
  return { active, previous, built, testing, blockedTold, checkedAt, catalogDue, ...(testingBy ? { testingBy } : {}), ...(failed ? { failed } : {}) };
};

export const activeImageOf = (s: TurnImageState): string => s.active || DEFAULT_TURN_IMAGE;

/**
 * Where turns go when the active image is gone: the previous image if it is there and nothing speaks against it (it is not
 * the one being tested or the one that failed), else the default image, there or not. Never an untested one.
 */
export const fallbackImage = (s: TurnImageState, images: readonly string[]): string =>
  s.previous && images.includes(s.previous) && s.previous !== s.testing && s.previous !== s.failed?.tag ? s.previous : DEFAULT_TURN_IMAGE;

/** What may go: built by the bot, neither active nor previous nor the default image (every build starts from it), and no container on it. `used` unreadable: nothing. */
export const prunableImages = (s: TurnImageState, used: readonly string[] | undefined): string[] =>
  used ? s.built.filter((tag) => tag !== DEFAULT_TURN_IMAGE && tag !== activeImageOf(s) && tag !== s.previous && !used.map(shortImageName).includes(tag)) : [];

/** Three tries per version, then it waits for the next version or a person. */
export const MAX_IMAGE_TRIES = 3;

/** `serving` undefined: the image in use is gone and there was none to go back to. */
const servingLine = (serving: string | undefined): string =>
  serving ? `Turns run on \`${serving}\`.` : `Sandboxed turns fail until an image is there: \`${buildCommandOf(DEFAULT_TURN_IMAGE)}\` in the bot's folder builds the first one again.`;

export const imageFailedMessage = (f: FailedImage, serving: string | undefined): string =>
  [
    `The sandbox image \`${f.tag}\` is not in use: ${f.why.replace(/[`\s]+/g, " ").trim()}`,
    `${servingLine(serving)} On my own I try ${MAX_IMAGE_TRIES} times in all. I write about another failure of this version only when a retry you ask for fails, or an image that a restart keeps me from telling apart from yours.`,
    f.kept
      ? `To retry after that, remove the image with \`container image delete ${f.tag}\` and do not build it yourself: I build and test it again at my next hourly look.`
      : `To retry sooner or after that, run \`${buildCommandOf(f.tag)}\` in the bot's folder. I test the image at my next hourly look and switch if it passes, as long as \`claude\` still has this version.`,
  ].join("\n");

/** Who could not reach the npm registry, so that nothing was tried. */
export type BlockedSide = "host" | "vm";

export const imageBlockedMessage = (tag: string, serving: string | undefined, side: BlockedSide): string =>
  [
    `I cannot build the sandbox image \`${tag}\`: ${side === "host" ? "this host does not reach the npm registry." : "the build VM does not reach the npm registry. A likely cause is a VPN that takes all traffic."}`,
    `${servingLine(serving)} I look again every hour and do not write about this again until a build has got through.`,
  ].join("\n");
