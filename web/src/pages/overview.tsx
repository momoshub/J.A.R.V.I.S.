import { Form, Link, useActionData, useLoaderData, useRouteLoaderData, useSearchParams, type LoaderFunctionArgs } from "react-router";
import { get, post, type Bootstrap, type ModelCard as ModelCardData, type ModelRun, type Overview, type StatsView } from "../api.ts";
import { guard } from "../routes/guard.ts";
import { DayChart, RankBars } from "../ui/charts.tsx";
import { Banner } from "../ui/feedback.tsx";
import { ModelSelect } from "../ui/modelSelect.tsx";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const days = new URL(request.url).searchParams.get("days") ?? "30";
  const [overview, stats, model] = await Promise.all([
    get<Overview>("overview"),
    // Like the charts: a failed read hides the Model card, never the page.
    get<ModelCardData>("model").catch((): ModelCardData | null => null),
    // The charts are extra: a failed stats query must not take the counts and tiles down with it.
    get<StatsView>(`stats?days=${encodeURIComponent(days)}`).catch(
      (e: unknown): StatsView => ({ recording: false, error: e instanceof Error ? e.message : String(e) }),
    ),
  ]);
  return { overview, stats, model };
};

/** The Model card's save; the root loader runs again after it, so the header's model label follows. */
export const action = guard(async ({ request }) => {
  const fd = await request.formData();
  await post("model", { model: fd.get("model") });
  return { ok: true };
});

const WINDOWS = [7, 30, 90];

const money = (usd: number): string =>
  usd >= 100 ? `$${Math.round(usd)}` : usd >= 10 ? `$${usd.toFixed(1)}` : usd > 0 ? `$${usd.toFixed(2)}` : "$0";

const sum = <T,>(rows: readonly T[], f: (r: T) => number): number => rows.reduce((a, r) => a + f(r), 0);

function Activity({ stats }: { stats: Extract<StatsView, { recording: true }> }) {
  const [params, setParams] = useSearchParams();
  const days = stats.days;
  const messages = sum(stats.messages, (d) => d.user + d.assistant);
  const turns = sum(stats.turns, (d) => d.ok + d.failed);
  const failed = sum(stats.turns, (d) => d.failed);
  const cost = sum(stats.spend, (d) => d.costUsd);
  const tiles = [
    { n: String(messages), l: `messages, last ${days}d` },
    { n: String(turns), l: failed ? `brain runs, ${failed} did not finish ok` : "brain runs, all ok" },
    { n: money(cost), l: "list-price model time" },
    { n: String(stats.activeThreads.day), l: `threads live today, ${stats.activeThreads.week} in the last 7 days` },
  ];
  return (
    <>
      <div className="section-head">
        <h2>Activity</h2>
        <div className="seg" role="radiogroup" aria-label="window">
          {WINDOWS.map((w) => (
            <button
              key={w}
              role="radio"
              aria-checked={days === w}
              className={days === w ? "seg-on" : ""}
              onClick={() => {
                const next = new URLSearchParams(params);
                next.set("days", String(w));
                setParams(next, { preventScrollReset: true });
              }}
            >
              {w}d
            </button>
          ))}
        </div>
      </div>
      <div className="cards">
        {tiles.map((t) => (
          <div className="card stat" key={t.l}>
            <div className="stat-n">{t.n}</div>
            <div className="stat-l">{t.l}</div>
          </div>
        ))}
      </div>
      <div className="card chart-card">
        <div className="chart-title">
          <b>Messages per day</b>
          <span className="muted">every stored turn, people and bot</span>
        </div>
        <DayChart
          kind="area"
          label="Messages per day"
          data={stats.messages.map((d) => ({
            date: d.date,
            value: d.user + d.assistant,
            detail: `${d.user} from people · ${d.assistant} from the bot`,
          }))}
        />
      </div>
      <div className="chart-pair">
        <div className="card chart-card">
          <div className="chart-title">
            <b>Brain runs per day</b>
            <span className="muted">chat turns</span>
          </div>
          <DayChart
            kind="bar"
            label="Brain runs per day"
            data={stats.turns.map((d) => ({
              date: d.date,
              value: d.ok + d.failed,
              detail: d.failed ? `${d.ok} ok · ${d.failed} failed or stopped` : `${d.ok} ok`,
            }))}
          />
        </div>
        <div className="card chart-card">
          <div className="chart-title">
            <b>Spend per day</b>
            <span className="muted">list price, not an invoice</span>
          </div>
          <DayChart
            kind="area"
            label="Spend per day"
            format={money}
            data={stats.spend.map((d) => ({ date: d.date, value: d.costUsd, detail: `${d.runs} runs` }))}
          />
        </div>
      </div>
      <div className="chart-pair">
        <div className="card chart-card">
          <div className="chart-title">
            <b>Top commands</b>
            <span className="muted">
              runs, last {days}d · <Link to="/commands">command log</Link>
            </span>
          </div>
          <RankBars
            empty="No commands ran in this window."
            rows={stats.topCommands.map((c) => ({
              key: c.key,
              label: <code>{c.key}</code>,
              value: c.runs,
              note: c.failed ? `${c.failed} failed` : undefined,
            }))}
          />
        </div>
        <div className="card chart-card">
          <div className="chart-title">
            <b>Most active people</b>
            <span className="muted">turns plus commands, last {days}d</span>
          </div>
          <RankBars
            empty="Nobody talked to the bot in this window."
            rows={stats.topUsers.map((u) => ({
              key: u.key,
              label: u.label,
              value: u.turns + u.commands,
              note: `${u.turns} turns · ${u.commands} commands`,
            }))}
          />
        </div>
      </div>
    </>
  );
}

const ranOn = (r: ModelRun) => (
  <>
    <code>{r.model || "unknown"}</code> <span className="muted">({r.kind}, {new Date(r.at).toLocaleString()})</span>
  </>
);

/**
 * The default main chat model, saved live. Everything that pins a model above it is named here, so a save that cannot
 * change what a turn runs on never looks like it did.
 */
function ModelCard({ card }: { card: ModelCardData }) {
  const result = useActionData() as { error?: string; ok?: boolean } | undefined;
  const { pins } = card;
  return (
    <div className="card">
      <h2>Model</h2>
      <div className="card-body">
        <p className="muted">
          What a chat turn runs on when nothing pins its own model. Saved live, no restart. Precedence: a role or channel model, then the <b>chat</b> task's
          model, then this default, then <code>CLAUDE_MODEL</code>.
        </p>
        <Banner error={result?.error} />
        {result?.ok && <div className="banner ok">Saved.</div>}
        {card.editable ? (
          <Form method="post" className="row" key={card.default}>
            <ModelSelect name="model" stored={card.default} options={card.options} inheritLabel={`default (inherit CLAUDE_MODEL: ${card.envDefault})`} />
            <button type="submit">save model</button>
          </Form>
        ) : (
          <div className="banner error">
            This default is for the claude-cli provider only. With <code>LLM_PROVIDER=anthropic</code> the bot runs on <code>{card.envDefault}</code> (
            <code>ANTHROPIC_MODEL</code>).
          </div>
        )}
        <p>
          Unpinned chat turns run on <code>{card.effective}</code>
          {card.default ? <span className="muted"> (this default; CLAUDE_MODEL is {card.envDefault})</span> : <span className="muted"> (CLAUDE_MODEL)</span>}
        </p>
        {pins.chatTask && (
          <p className="banner error">
            The task <b>chat</b> pins <code>{pins.chatTask}</code>, it wins over this default. Clear it on the <Link to="/tasks">Tasks</Link> page for this default to apply.
          </p>
        )}
        {pins.roles.length > 0 && (
          <p className="muted">
            Roles with their own model, which wins over this default for their turns:{" "}
            {pins.roles.map((r, i) => (
              <span key={r.role}>
                {i > 0 && ", "}
                <b>{r.role}</b> <code>{r.model}</code>
              </span>
            ))}
            .
          </p>
        )}
        {pins.channels > 0 && (
          <p className="muted">
            {pins.channels} channel{pins.channels === 1 ? "" : "s"} pin their own model (<code>model here</code>), which wins there.
          </p>
        )}
        <p>Last main turn ran on: {card.lastChat ? ranOn(card.lastChat) : <span className="muted">no chat turn recorded yet</span>}</p>
        {card.lastRun && card.lastRun.kind !== "chat" && <p className="muted">Newest run of any kind: {ranOn(card.lastRun)}</p>}
      </div>
    </div>
  );
}

export function OverviewPage() {
  const { overview, stats, model } = useLoaderData() as { overview: Overview; stats: StatsView; model: ModelCardData | null };
  const boot = useRouteLoaderData("root") as Bootstrap;
  const cards = [
    { n: overview.users, l: "allowed users" },
    { n: overview.conversations, l: "conversations" },
    { n: overview.messages, l: "stored turns" },
    { n: overview.learnings, l: overview.memory ? "memory items" : "learnings" },
  ];
  const tiles = [
    { to: "/users", t: "Users", d: "Who may talk to the bot, and with which role" },
    { to: "/learnings", t: "Memory", d: "Teach a fact, edit the adapter, revert a revision" },
    { to: "/identity", t: "Identity", d: "Name, persona and system prompt" },
    { to: "/console", t: "Console", d: "Read, reply to and edit Slack messages" },
    { to: "/commands", t: "Commands", d: "Turn commands on or off, see what ran" },
    { to: "/spend", t: "Spend", d: "What the model consumed, by person and command" },
    { to: "/architecture", t: "Architecture", d: "How it is built - play a request through the system" },
  ];
  return (
    <>
      <div className="hero">
        <h1>Good to see you</h1>
        <p className="muted">{boot?.botName ?? "The bot"} at a glance. Everything below is live from its own database.</p>
      </div>
      <div className="cards">
        {cards.map((c) => (
          <div className="card stat" key={c.l}>
            <div className="stat-n">{c.n}</div>
            <div className="stat-l">{c.l}</div>
          </div>
        ))}
      </div>
      {model && <ModelCard card={model} />}
      {stats.recording ? (
        <Activity stats={stats} />
      ) : (
        stats.error && <div className="banner error">Activity charts are unavailable: {stats.error}</div>
      )}
      <h2>Jump to</h2>
      <div className="tiles">
        {tiles.map((t) => (
          <Link className="card tile" to={t.to} key={t.to}>
            <b>{t.t}</b>
            <span>{t.d}</span>
          </Link>
        ))}
      </div>
    </>
  );
}
