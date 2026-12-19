import type { AutoReview } from "./autoReview.ts";
import type { ReviewRounds } from "./reviewRounds.ts";
import type { GithubApp } from "./githubApp.ts";
import type { GithubActions } from "./githubAppActions.ts";
import type { ToolTraceSink } from "./ports.ts";

/**
 * What the composition root builds after something that already needs it: a closure reads the field when it runs,
 * the wiring that builds the thing sets it, so no reader depends on the order of construction.
 */
export type LateBound = {
  /** The owner's press on a review whose asker is not a known, linked user resolves through it (githubWiring). */
  autoReview?: AutoReview;
  /** A review that finishes reports to the rounds, and they start reviews through `deps` (githubWiring). */
  reviewRounds?: ReviewRounds;
  /** Set once the GitHub App is wired; the dashboard reaches it through this (githubWiring). */
  githubApp?: GithubApp;
  githubActions?: GithubActions;
  /** Orca workers a thread starts are linked to it as their launch goes by (watchWiring builds the bridge). */
  orcaQuestions?: { observe: ToolTraceSink };
};
