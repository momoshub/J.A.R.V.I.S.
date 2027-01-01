import { useEffect, useRef, useState } from "react";
import { aliasLabel, choiceOf, CUSTOM, customProblem, submittedModel, type ModelOptions } from "../modelChoice.ts";

/**
 * One model picker for the overview's Model card and each row of the Tasks page: default, the aliases, the known ids,
 * or "custom id..." with a text input checked against the API's pattern. Submits one field, `name`, as the form's own.
 */
export function ModelSelect({
  name,
  stored,
  options,
  inheritLabel = "default (inherit)",
}: {
  name: string;
  /** The saved value; one not in the lists opens as custom. */
  stored: string;
  options: ModelOptions;
  inheritLabel?: string;
}) {
  const [choice, setChoice] = useState(() => choiceOf(stored, options));
  const [custom, setCustom] = useState(() => (choiceOf(stored, options) === CUSTOM ? stored : ""));
  const input = useRef<HTMLInputElement>(null);
  const problem = choice === CUSTOM ? customProblem(custom, options) : "";
  // The browser blocks the submit while the custom id is invalid, whichever button sends it.
  useEffect(() => input.current?.setCustomValidity(problem), [problem, choice]);
  return (
    <>
      <input type="hidden" name={name} value={submittedModel(choice, custom)} />
      <select value={choice} onChange={(e) => setChoice(e.currentTarget.value)} aria-label="model">
        <option value="">{inheritLabel}</option>
        <optgroup label="aliases: the latest of a family">
          {options.aliases.map((m) => (
            <option key={m} value={m}>
              {aliasLabel(m, options)}
            </option>
          ))}
        </optgroup>
        <optgroup label="model ids">
          {options.ids.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </optgroup>
        <option value={CUSTOM}>custom id...</option>
      </select>
      {choice === CUSTOM && (
        <>
          <input
            ref={input}
            value={custom}
            onChange={(e) => setCustom(e.currentTarget.value)}
            placeholder="e.g. claude-opus-5-6"
            spellCheck={false}
            aria-label="custom model id"
            aria-invalid={problem ? true : undefined}
          />
          {problem && <span className="muted">{problem}</span>}
        </>
      )}
    </>
  );
}
