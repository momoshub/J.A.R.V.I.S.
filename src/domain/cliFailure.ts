/**
 * What a claude CLI run that exited non-zero says went wrong.
 *
 * The CLI puts an API error (a refused model, an overload, the turn limit) in its json result on stdout and its own refusals
 * (a session in use, a bad flag) on stderr. It also writes warnings to stderr on runs that are fine, so stderr alone can hide
 * the real error. The text reaches logs and Slack: every part is clipped, and only text the CLI marks as an error is quoted
 * from a result - never an answer.
 */

/** The CLI's note that it has no entry for a model id. Printed on good runs too, so it is never the failure. The whole line, nothing looser. */
const UNRECOGNIZED_MODEL_LINE = /^\[claude-code:unrecognized_model\] \{.*\}$/;

const STDOUT_MAX = 500;
const STDERR_MAX = 2000;

const clipHead = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}...` : text);

/** Both ends are kept: a stack trace ends with what matters as often as it starts with it. */
const clipMiddle = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max / 2)}\n...\n${text.slice(-max / 2)}` : text;

/** The error text of a result the CLI marks as an error: `result`, or the `errors` list of a result that has none. */
const resultError = (result: Readonly<Record<string, unknown>> | undefined): string => {
  if (result?.is_error !== true) return "";
  if (typeof result.result === "string" && result.result.trim()) return result.result.trim();
  const errors = Array.isArray(result.errors) ? result.errors : [];
  return errors.filter((e): e is string => typeof e === "string" && e.trim() !== "").map((e) => e.trim()).join("; ");
};

const parsedResult = (stdout: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    // not json: the caller decides what to make of the raw text
    return undefined;
  }
};

export type CliExit = {
  readonly exitCode: number;
  readonly stderr: string;
  /** The one-shot run's whole output. */
  readonly stdout?: string;
  /** The streamed run's last result event. */
  readonly result?: Readonly<Record<string, unknown>>;
};

const detailOf = ({ stderr, stdout = "", result }: CliExit): string => {
  const lines = stderr.split("\n");
  const kept = lines.filter((line) => !UNRECOGNIZED_MODEL_LINE.test(line.trim()));
  const said = kept.join("\n").trim();
  const raw = stdout.trim();
  const json = result ?? parsedResult(raw);

  const error = clipHead(resultError(json), STDOUT_MAX);
  if (error) return said && !error.includes(said) ? `${error}; stderr: ${clipMiddle(said, STDERR_MAX)}` : error;
  if (said) return clipMiddle(said, STDERR_MAX);
  if (json) return `no error text (result ${clipHead(String(json.subtype ?? "unknown"), 60)})`;
  // Json cut off by a kill may hold part of an answer: said to be there, not quoted.
  if (raw.startsWith("{")) return "no error text (incomplete json output)";
  if (raw) return clipHead(raw, STDOUT_MAX);
  return kept.length < lines.length ? "no output besides the unrecognized_model warning" : "no output";
};

/**
 * The error for a non-zero exit. It carries the raw stderr beside the message, because what the CLI refused is decided on
 * stderr alone (`cliRefusalText`): the message now also quotes the result, whose prose can say "session not found" about
 * anything. Not enumerable, so printing or serializing the error does not spill it.
 */
export const cliExitError = (exit: CliExit): Error =>
  Object.defineProperty(new Error(`claude CLI exited with code ${exit.exitCode}: ${detailOf(exit)}`), "cliStderr", { value: exit.stderr, enumerable: false });

/** The text a refusal of the CLI itself is looked for in: the stderr of a failed exit, else the error's message. */
export const cliRefusalText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err ?? "");
  const { cliStderr } = err as { cliStderr?: unknown };
  return typeof cliStderr === "string" ? cliStderr : err.message;
};
