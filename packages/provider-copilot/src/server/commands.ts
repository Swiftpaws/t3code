import type { CopilotSdkCommand, CopilotSdkCommandResult } from "./copilotSdkClient.ts";

/** The command a message is, read from the user's own words. */
export function slashCommand(text: string) {
  // Plugin skills are named `plugin:skill`.
  const match = /^\/([\w:-]+)(?:\s+([\s\S]*\S))?\s*$/.exec(text.trimStart());
  return match === null ? undefined : { name: match[1]!, input: match[2] };
}

/** Commands T3 Code answers itself, by their native names and aliases. */
const T3_OWNED_COMMANDS: ReadonlyMap<
  string,
  "permissions" | "model" | "reset-approvals" | "plan" | "fleet" | "schedule"
> = new Map([
  ["allow-all", "permissions"],
  ["yolo", "permissions"],
  ["permissions", "permissions"],
  ["model", "model"],
  ["models", "model"],
  ["reset-allowed-tools", "reset-approvals"],
  ["plan", "plan"],
  ["fleet", "fleet"],
  ["after", "schedule"],
  ["every", "schedule"],
  ["loop", "schedule"],
]);

/**
 * Copilot would change the thread's settings or plan behind T3 Code, or go on working after the
 * turn ended. A skill with one of these names cannot run: Copilot runs its command instead.
 */
export const t3OwnedCommand = (name: string) => T3_OWNED_COMMANDS.get(name.toLowerCase());

/**
 * The names a session runs as skills. Copilot matches a command by name or alias in any case, so
 * a skill that shares one with another command would run that command and is left out.
 */
export const skillNames = (
  commands: ReadonlyArray<Pick<CopilotSdkCommand, "name" | "kind" | "aliases">>,
): ReadonlySet<string> => {
  const taken = new Set(
    commands
      .flatMap(({ name, kind, aliases = [] }) => (kind === "skill" ? [] : [name, ...aliases]))
      .map((name) => name.toLowerCase()),
  );
  return new Set(
    commands
      .filter(({ name, kind }) => kind === "skill" && !taken.has(name.toLowerCase()))
      .map(({ name }) => name),
  );
};

/**
 * The composer writes a picked skill as `$name`; Copilot runs one as `/name`, and only at the start
 * of a prompt. So the result leaves out the first `inlineContextLength` characters, which T3 Code
 * put ahead of the user's words.
 */
export function skillCommandText(
  text: string,
  isSkill: (name: string) => boolean,
  inlineContextLength = 0,
) {
  const own = text.slice(inlineContextLength);
  const match = /^\s*\p{Sc}([\w:-]+)(?=\s|$)/u.exec(own);
  return match !== null && isSkill(match[1]!) ? `/${match[1]}${own.slice(match[0].length)}` : text;
}

export function commandResultText(result: CopilotSdkCommandResult): string | undefined {
  switch (result.kind) {
    case "text":
      return result.text;
    case "completed":
    case "set-plan-model":
      return result.message;
    case "add-timeline-entry":
      return result.entry.text;
    case "select-subcommand":
      return [result.title, ...result.options.map((option) => `- ${option.name}`)].join("\n");
    case "show-dialog":
      return "Choose a model with T3 Code's model picker.";
    default:
      return undefined;
  }
}
