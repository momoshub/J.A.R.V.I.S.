import { Form, useActionData, useLoaderData } from "react-router";
import { get, post, type Tasks } from "../api.ts";
import { guard } from "../routes/guard.ts";
import { Banner } from "../ui/feedback.tsx";

export const loader = async () => get<Tasks>("tasks");

export const action = guard(async ({ request }) => {
  const fd = await request.formData();
  await post("tasks", { id: fd.get("id"), model: fd.get("model"), effort: fd.get("effort") });
  return { ok: true };
});

export function TasksPage() {
  const data = useLoaderData() as Tasks;
  const result = useActionData() as { error?: string; ok?: boolean } | undefined;
  return (
    <>
      <h1>Tasks</h1>
      <p className="muted">
        The model and thinking effort each kind of turn the bot starts itself runs with. Blank keeps today's behaviour: the role, channel or default model, and the claude CLI's own effort.
      </p>
      <Banner error={result?.error} />
      {result?.ok && <div className="banner ok">Saved.</div>}
      <datalist id="task-models">
        {["opus", "sonnet", "haiku"].map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      {data.tasks.map((t) => (
        <Form method="post" key={t.id} className="stack">
          <input type="hidden" name="id" value={t.id} />
          <div className="grid2">
            <label>
              <span>
                <b>{t.id}</b> - {t.summary}
              </span>
              <input name="model" defaultValue={t.model} placeholder="model alias or id (default)" list="task-models" spellCheck={false} />
            </label>
            <label>
              <span>effort</span>
              <select name="effort" defaultValue={t.effort}>
                <option value="">default</option>
                {data.efforts.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="row">
            <button type="submit">save {t.id}</button>
          </div>
        </Form>
      ))}
    </>
  );
}
