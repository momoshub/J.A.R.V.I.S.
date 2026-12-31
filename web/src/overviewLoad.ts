// No import of api.ts: the root typecheck covers the test of this file, and api.ts needs the DOM lib.

/** What the Overview page loads; each key holds its own response (a test pins this, since the loader data is cast). */
export type OverviewData<O, M, S> = { overview: O; model: M | null; stats: S };

type Read = <T>(path: string) => Promise<T>;

/** The stats view a failed stats read stands in for, as the API's `{ recording: false }` shape. */
type NotRecording = { recording: false; error?: string };

/** The Overview's three reads in parallel. The Model card and the charts are extra: a failed read hides them, never the page. */
export const loadOverview = async <O, M, S>(read: Read, days: string): Promise<OverviewData<O, M, S | NotRecording>> => {
  const [overview, model, stats] = await Promise.all([
    read<O>("overview"),
    read<M>("model").catch((): M | null => null),
    read<S>(`stats?days=${encodeURIComponent(days)}`).catch(
      (e: unknown): NotRecording => ({ recording: false, error: e instanceof Error ? e.message : String(e) }),
    ),
  ]);
  return { overview, model, stats };
};
