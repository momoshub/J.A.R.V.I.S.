/**
 * The owner's playground, for everything the owner types as a COMMAND in a playground thread.
 *
 * `handleMessage` contains the owner's chat turns there. A command is another way to start a model (`ask`, `btw`, `workflow`, the
 * errands, `quick-review`, the adapter commands, ...), each building its own policy, and most build the OWNER's (`toolPolicy("owner")`)
 * because the owner is who typed it. Listing them one by one leaves the next new command uncontained, so the class is closed here
 * instead: a command the owner runs in a live playground thread gets deps whose `toolPolicy` and `llm` can only produce the
 * playground's reduced, container-required policy, whatever the command asks for. A command that needs the host login (`useHostLogin`)
 * is refused by the spawn itself (`requireContainer`), never run on the host.
 */
import { isPlaygroundActor, playgroundRoleRefusal } from "../domain/playground.ts";
import { seededBook } from "../domain/roleSeed.ts";
import type { RoleBook } from "../domain/roles.ts";
import type { ToolPolicy } from "../domain/toolPolicy.ts";
import type { UserRole } from "../domain/types.ts";
import type { PlaygroundRepo } from "../infrastructure/db/playgroundRepo.ts";
import type { Clock, LlmCompleteParams, LlmPort } from "./ports.ts";

type Guarded = {
  playground?: Pick<PlaygroundRepo, "active">;
  ownerSlackId?: string;
  clock: Clock;
  roles?: RoleBook;
  toolPolicy?: (role: UserRole, channelId?: string) => ToolPolicy;
  llm?: LlmPort;
};

/**
 * Why this thing may not run here, or undefined: the owner in a live playground thread, or a contained turn's own bridged actor, asked
 * for something that would run a model on the host OUTSIDE `dispatchCommand`'s deps (a workflow's worker and front, a review round the
 * review inbox starts later). Refused outright, with nothing recorded, rather than half-contained.
 */
export const playgroundRefusal = (deps: Pick<Guarded, "playground" | "ownerSlackId" | "clock">, channelId: string, threadTs: string | undefined, actor: { slackId: string }, what: string): string | undefined =>
  !!deps.ownerSlackId &&
  ((!!threadTs && actor.slackId === deps.ownerSlackId && !!deps.playground?.active(channelId, threadTs, deps.clock())) || isPlaygroundActor(deps.ownerSlackId, actor.slackId))
    ? `🧪 This thread is a playground: ${what} would run on the host outside the container, so it does not run here. Nothing ran. (The owner: \`playground off\` first, or use another thread.)`
    : undefined;

/** The same deps, or a copy whose model calls are the playground's (when this actor is the owner and the thread is a live playground). */
export const containedDeps = <D extends Guarded>(deps: D, actor: { slackId: string; role: UserRole }, channelId: string, threadTs: string | undefined): D => {
  if (!deps.ownerSlackId) return deps;
  // Two ways in: the owner typing in a live playground thread (its role is the playground's), and the playground's own bridged actor, a
  // contained turn running a command through the broker (`ticket`, `investigate`, ... build the OWNER's policy whoever asks). The second
  // is contained whether or not the playground is still live: its turn's ticket may outlive the expiry, and its role is the ticket's.
  const entry =
    actor.slackId === deps.ownerSlackId
      ? threadTs
        ? deps.playground?.active(channelId, threadTs, deps.clock())
        : undefined
      : isPlaygroundActor(deps.ownerSlackId, actor.slackId)
        ? { role: actor.role }
        : undefined;
  if (!entry) return deps;
  const why = playgroundRoleRefusal(deps.roles ?? seededBook(), entry.role);
  const policyOf = (channel?: string): ToolPolicy => {
    if (why) throw new Error(`this thread is a playground, but its role no longer qualifies: ${why}`);
    if (!deps.toolPolicy) throw new Error("this thread is a playground and this process cannot build the contained policy");
    return { ...deps.toolPolicy(entry.role, channel ?? channelId), requireContainer: true };
  };
  // Not the caller's policy, not the owner's own-message bit or a watch grant on the bill: only the reduced policy (and its time or model).
  const force = (p: LlmCompleteParams): LlmCompleteParams => {
    const { ownMessage: _own, watchGrant: _grant, ...bill } = p.bill ?? ({} as NonNullable<LlmCompleteParams["bill"]>);
    return {
      ...p,
      policy: { ...policyOf(), ...(p.policy?.timeoutMs ? { timeoutMs: p.policy.timeoutMs } : {}), ...(p.policy?.model ? { model: p.policy.model } : {}) },
      ...(p.bill ? { bill } : {}),
    };
  };
  const llm = deps.llm;
  return {
    ...deps,
    toolPolicy: (_role: UserRole, channel?: string) => policyOf(channel),
    ...(llm
      ? {
          llm: {
            complete: (p: LlmCompleteParams) => llm.complete(force(p)),
            ...(llm.stream ? { stream: (p: LlmCompleteParams, sink: Parameters<NonNullable<LlmPort["stream"]>>[1]) => llm.stream!(force(p), sink) } : {}),
          },
        }
      : {}),
  };
};
