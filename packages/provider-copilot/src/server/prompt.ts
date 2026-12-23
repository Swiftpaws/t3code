import type { ProviderInteractionMode } from "@t3tools/contracts";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  buildRuntimeInstructions,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@t3tools/provider-core/server/runtimeInstructions";

type AppNote = NonNullable<ProviderAdapterTurnInput["appContext"]>[number];

/** What the model has been told in this session and still remembers. */
export interface PromptMemory {
  readonly notes: Map<string, string>;
  interactionMode: ProviderInteractionMode | undefined;
  runtimeInfo: string | undefined;
}

export const emptyMemory = (): PromptMemory => ({
  notes: new Map(),
  interactionMode: undefined,
  runtimeInfo: undefined,
});

/** For the system prompt of a session. `capabilities` is unset without T3 Code's own tools. */
export const sessionInstructions = (capabilities: ReadonlySet<string> | undefined) =>
  [
    ...(capabilities === undefined ? [] : [T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim()]),
    ...(capabilities?.has("preview") ? [T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()] : []),
    ...(capabilities?.has("device") ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS.trim()] : []),
    PULL_REQUEST_LINKING_INSTRUCTIONS,
  ].join("\n\n");

const appNote = ({ key, text, updatedAt }: AppNote) =>
  updatedAt === undefined
    ? `<external_${key}>${text}</external_${key}>`
    : `<external_${key} updated_at="${updatedAt}">${text}</external_${key}>`;

/** Copilot reads a command only at the very start, so nothing goes ahead of one. */
const isCommand = (text: string) => text.trimStart().startsWith("/");

const withNotes = (text: string, memory: PromptMemory, appContext: ReadonlyArray<AppNote> = []) => {
  const unsent = isCommand(text)
    ? []
    : appContext.filter((note) => memory.notes.get(note.key) !== note.text);
  return {
    prompt: unsent.length === 0 ? text : `${unsent.map(appNote).join("\n")}\n\n${text}`,
    notes: new Map(unsent.map((note) => [note.key, note.text])),
  };
};

/** A message into a running turn. `notes` are the ones it tells the model. */
export const steerPrompt = withNotes;

/** The message, and around it what the model has not been told or has forgotten. */
export const turnPrompt = (
  text: string,
  memory: PromptMemory,
  {
    appContext,
    agentFeedback = "off",
    modelSelection,
    runtimePolicy,
  }: Pick<
    ProviderAdapterTurnInput,
    "appContext" | "agentFeedback" | "modelSelection" | "runtimePolicy"
  >,
) => {
  if (isCommand(text)) return { prompt: text, remember: () => undefined };
  const { interactionMode } = runtimePolicy;
  const state = (mode: ProviderInteractionMode) => ({
    interactionMode: mode,
    hasT3Mcp: false,
    hasDeviceTools: false,
    hasBrowserTools: false,
  });
  const request = t3AcpPromptWithInstructions({
    prompt: text,
    state: state(interactionMode),
    ...(memory.interactionMode === undefined
      ? {}
      : { previousState: state(memory.interactionMode) }),
  });
  const { prompt, notes } = withNotes(request, memory, appContext);
  const runtimeInfo = buildRuntimeInstructions({
    harness: "GitHub Copilot",
    agentFeedback,
    model: modelSelection.model,
    // The session's system prompt has it.
    pullRequestLinking: false,
    runtimePolicy,
  });
  return {
    prompt: memory.runtimeInfo === runtimeInfo ? prompt : `${prompt}\n\n${runtimeInfo}`,
    remember: () => {
      for (const [key, note] of notes) memory.notes.set(key, note);
      memory.interactionMode = interactionMode;
      memory.runtimeInfo = runtimeInfo;
    },
  };
};
