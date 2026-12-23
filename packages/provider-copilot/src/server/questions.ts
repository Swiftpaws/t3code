import type {
  ElicitationContext,
  ElicitationFieldValue,
  ElicitationResult,
  ElicitationSchema,
  ElicitationSchemaField,
  UserInputRequest,
} from "@microsoft/copilot-sdk";
import type {
  OrchestrationV2UserInputQuestion,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

type Option = OrchestrationV2UserInputQuestion["options"][number] & { readonly value: string };

export interface QuestionForm<Reply> {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  /** `undefined` when the answers do not make a reply, which declines. */
  readonly reply: (answers: ProviderUserInputAnswers) => Reply | undefined;
}

const quoted = ({ label, description, value }: Option): Option => {
  const text = JSON.stringify(value);
  return { label: text, description: description === label ? text : description, value };
};

/** Labels tell the options apart: those that would look the same show their quoted values. */
const distinct = (options: ReadonlyArray<Option>): ReadonlyArray<Option> => {
  const counts = new Map<string, number>();
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
  if (counts.size === options.length) return options;
  const relabeled = options.map((option) =>
    counts.get(option.label) === 1 ? option : quoted(option),
  );
  return new Set(relabeled.map(({ label }) => label)).size === options.length
    ? relabeled
    : options.map(quoted);
};

const choices = (
  entries: ReadonlyArray<{ readonly const: string; readonly title?: string }>,
): ReadonlyArray<Option> =>
  distinct(
    entries.map((entry) => {
      const label = entry.title?.trim() || entry.const.trim() || JSON.stringify(entry.const);
      return { label, description: label, value: entry.const };
    }),
  );

const plainChoices = (values: ReadonlyArray<string>) =>
  choices(values.map((value) => ({ const: value })));

/** Copilot's own `ask_user` question. */
export function userInputQuestion({
  question,
  choices: offered = [],
  allowFreeform = true,
}: UserInputRequest): QuestionForm<{ readonly answer: string; readonly wasFreeform: boolean }> {
  const text = question.trim() || "Question 1";
  const takesText = offered.length === 0 || allowFreeform;
  return {
    questions: [
      {
        id: "answer",
        header: text,
        question: text,
        options: plainChoices(offered),
        ...(takesText ? {} : { allowCustomAnswer: false }),
      },
    ],
    reply: ({ answer }) => {
      if (!Predicate.isString(answer)) return undefined;
      if (offered.includes(answer)) return { answer, wasFreeform: false };
      return offered.length === 0 || (allowFreeform && answer.trim() !== "")
        ? { answer, wasFreeform: true }
        : undefined;
    },
  };
}

interface Field {
  readonly kind: "text" | "number" | "boolean" | "choice" | "choices";
  readonly options: ReadonlyArray<Option>;
  /** Only for `choices`. */
  readonly minItems: number;
  /** The typed value of an answer; `undefined` when it does not fit. */
  readonly read: (answer: unknown) => ElicitationFieldValue | undefined;
}

const choiceField = (options: ReadonlyArray<Option>): Field | undefined =>
  options.length === 0
    ? undefined
    : {
        kind: "choice",
        options,
        minItems: 0,
        read: (answer) => options.find(({ value }) => value === answer)?.value,
      };

function choicesField(
  options: ReadonlyArray<Option>,
  minItems = 0,
  maxItems = Infinity,
): Field | undefined {
  const values = new Set<unknown>(options.map(({ value }) => value));
  // Nothing could be chosen, or never enough.
  if (values.size === 0 || maxItems === 0 || minItems > Math.min(maxItems, values.size)) {
    return undefined;
  }
  return {
    kind: "choices",
    options,
    minItems,
    read: (answer) => {
      if (!Array.isArray(answer)) return undefined;
      const selected = [...new Set(answer.filter(Predicate.isString))].filter((value) =>
        values.has(value),
      );
      // An empty selection is an answer; a selection of unknown options is not.
      if (selected.length === 0 && answer.length > 0) return undefined;
      return selected.length >= minItems && selected.length <= maxItems ? selected : undefined;
    },
  };
}

/** `undefined` for a field T3 Code has no question for. */
function readField(field: ElicitationSchemaField): Field | undefined {
  switch (field.type) {
    case "string": {
      if ("oneOf" in field) return choiceField(choices(field.oneOf));
      if ("enum" in field) return choiceField(plainChoices(field.enum));
      const isEmptyAllowed = (field.minLength ?? 0) === 0;
      return {
        kind: "text",
        options: [],
        minItems: 0,
        // The client answers a skipped question with "".
        read: (answer) =>
          Predicate.isString(answer) && (answer !== "" || isEmptyAllowed) ? answer : undefined,
      };
    }
    case "array": {
      const { items, minItems, maxItems } = field;
      const options = "anyOf" in items ? choices(items.anyOf) : plainChoices(items.enum);
      return choicesField(options, minItems, maxItems);
    }
    case "boolean":
      return {
        kind: "boolean",
        options: [
          { label: "true", description: "Yes", value: "true" },
          { label: "false", description: "No", value: "false" },
        ],
        minItems: 0,
        read: (answer) =>
          answer === true || answer === "true"
            ? true
            : answer === false || answer === "false"
              ? false
              : undefined,
      };
    case "number":
    case "integer":
      return {
        kind: "number",
        options: [],
        minItems: 0,
        read: (answer) => {
          const value =
            Predicate.isString(answer) && answer.trim() !== "" ? Number(answer) : answer;
          return Predicate.isNumber(value) &&
            (field.type === "integer" ? Number.isInteger(value) : Number.isFinite(value))
            ? value
            : undefined;
        },
      };
    default:
      return undefined;
  }
}

const OPENED_LINK = "I opened the link";

/** The question card shows forms only, so a link becomes a question with one answer. */
const linkForm = (url = ""): ElicitationSchema | undefined =>
  /^https?:\/\//i.test(url)
    ? {
        type: "object",
        properties: { link: { type: "string", description: url, enum: [OPENED_LINK] } },
        required: ["link"],
      }
    : undefined;

/** A form an MCP server asks the user to fill in; `undefined` for one T3 Code cannot show. */
export function elicitationQuestions(
  request: ElicitationContext,
): QuestionForm<ElicitationResult> | undefined {
  const isLink = request.mode === "url";
  const schema = isLink ? linkForm(request.url) : request.requestedSchema;
  if (schema === undefined) return undefined;
  const required = new Set(schema.required);
  const fields = new Map<string, Field>();
  for (const [id, property] of Object.entries(schema.properties)) {
    const field = readField(property);
    // The contract trims ids, and an answer comes back under the trimmed one.
    if (field === undefined || id === "" || id.trim() !== id) return undefined;
    fields.set(id, field);
  }
  // An optional `<id>__other` or `<id>_other` text field is the free-text answer to an optional
  // choice `<id>`: both are one question.
  const others = new Map<string, string>();
  for (const [id, field] of fields) {
    if (field.kind !== "choice" || required.has(id)) continue;
    const other = [`${id}__other`, `${id}_other`].find(
      (candidate) => fields.get(candidate)?.kind === "text" && !required.has(candidate),
    );
    if (other !== undefined) others.set(id, other);
  }
  const folded = new Set(others.values());

  const source = request.elicitationSource === undefined ? "" : `${request.elicitationSource}: `;
  const asked = [...fields].filter(([id]) => !folded.has(id));
  const questions = asked.map(([id, { kind, options, minItems }], index) => {
    const { title, description } = schema.properties[id]!;
    const header = title?.trim() || `Question ${index + 1}`;
    // Only the field's own text is shown, so the first question carries the message too.
    const text = description?.trim()
      ? index === 0 && request.message !== ""
        ? `${request.message}\n${description}`
        : description
      : request.message;
    return {
      id,
      header,
      question: `${source}${text}`.trim() || header,
      options,
      ...(kind === "text" || kind === "number" || others.has(id)
        ? {}
        : { allowCustomAnswer: false }),
      ...(kind === "choices"
        ? {
            multiSelect: true,
            ...(minItems > 1 ? { minSelections: minItems } : {}),
            // An empty selection answers "none" unless the form demands a choice.
            ...(minItems > 0 && required.has(id) ? { required: true } : {}),
          }
        : required.has(id)
          ? {}
          : { required: false }),
    };
  });

  return {
    questions,
    reply: (answers) => {
      const content: Array<[string, ElicitationFieldValue]> = [];
      for (const [id, field] of asked) {
        const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
        const value = field.read(answer);
        const other = others.get(id);
        const typed = other === undefined ? undefined : fields.get(other)?.read(answer);
        if (value !== undefined) content.push([id, value]);
        else if (other !== undefined && typed !== undefined) content.push([other, typed]);
        else if (required.has(id)) return { action: "cancel" };
      }
      return isLink
        ? { action: "accept" }
        : { action: "accept", content: Object.fromEntries(content) };
    },
  };
}
