import type { SessionEvent } from "@microsoft/copilot-sdk";
import * as Predicate from "effect/Predicate";

import type { CopilotSdkTodo } from "./copilotSdkClient.ts";

/** The agent an event belongs to; undefined for the main agent. */
export const agentOf = (
  event: SessionEvent,
): { readonly agentId?: string; readonly parentToolCallId?: string } | undefined => {
  const { agentId } = event;
  const parentToolCallId =
    Predicate.hasProperty(event.data, "parentToolCallId") &&
    Predicate.isString(event.data.parentToolCallId)
      ? event.data.parentToolCallId
      : undefined;
  if (agentId === undefined && parentToolCallId === undefined) return undefined;
  return {
    ...(agentId === undefined ? {} : { agentId }),
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
  };
};

/**
 * Text a Copilot Fusion phase wrote that Copilot may still throw away. What it keeps arrives again
 * as an ordinary message.
 */
const isProvisional = (event: SessionEvent) =>
  (event.type === "assistant.message_delta" ||
    event.type === "assistant.message" ||
    event.type === "assistant.reasoning_delta" ||
    event.type === "assistant.reasoning") &&
  event.ephemeral === true &&
  agentOf(event) === undefined &&
  event.data.fusion !== undefined &&
  event.data.fusion.commitId === undefined;

type TextKind = "assistant" | "reasoning";

export type ReplyChange =
  | {
      readonly type: "text";
      readonly kind: TextKind;
      readonly segment: string;
      readonly delta: string;
    }
  /** These segments never counted: a retry replaced them. */
  | { readonly type: "withdraw"; readonly segments: ReadonlyArray<string> }
  /** Copilot finished the message; its segments get no more text. */
  | { readonly type: "close" };

export interface ReplyTracker {
  readonly observe: (event: SessionEvent) => ReadonlyArray<ReplyChange>;
  /** A row was added below the text, so what follows starts a new segment. */
  readonly split: () => void;
}

/** Which of one agent's text counts. The caller passes only that agent's events. */
export function makeReplyTracker(): ReplyTracker {
  let segments = 0;
  /** The segment that more text of the same message or thought is added to. */
  let open: { readonly source: string; readonly segment: string } | undefined;
  /** What each message and thought was streamed into, by kind and Copilot's id. */
  const streamed = new Map<string, ReadonlyArray<string>>();
  /** What the message in progress shows so far, its thoughts included. */
  let attempt: ReadonlyArray<string> = [];
  /** A retried message starts over: what it showed so far goes once its new output arrives. */
  let retried = false;
  let restarting = false;

  const endMessage = () => {
    open = undefined;
    attempt = [];
    retried = false;
    restarting = false;
  };
  const endTurn = () => {
    endMessage();
    streamed.clear();
  };
  const withdraw = (withdrawn: ReadonlyArray<string>): ReadonlyArray<ReplyChange> => {
    if (withdrawn.length === 0) return [];
    open = undefined;
    attempt = attempt.filter((segment) => !withdrawn.includes(segment));
    for (const [source, shown] of streamed) {
      const kept = shown.filter((segment) => !withdrawn.includes(segment));
      if (kept.length === 0) streamed.delete(source);
      else streamed.set(source, kept);
    }
    return [{ type: "withdraw", segments: withdrawn }];
  };
  const withdrawRetried = () => {
    if (!restarting) return [];
    restarting = false;
    return withdraw(attempt);
  };
  const show = (kind: TextKind, id: string, delta: string): ReadonlyArray<ReplyChange> => {
    if (delta === "") return [];
    const withdrawn = withdrawRetried();
    const source = `${kind}:${id}`;
    // Copilot can discard one message or thought and keep the one before it.
    if (open?.source !== source) {
      open = { source, segment: `segment-${segments++}` };
      attempt = [...attempt, open.segment];
      streamed.set(source, [...(streamed.get(source) ?? []), open.segment]);
    }
    return [...withdrawn, { type: "text", kind, segment: open.segment, delta }];
  };
  /**
   * A retry can answer without streaming, and a Fusion phase streams only text that is withheld.
   * Any other text was streamed before it arrives whole.
   */
  const showWhole = (kind: TextKind, id: string, text: string, isCommitted: boolean) => {
    if (text.trim() === "" || !(retried || isCommitted)) return [];
    const withdrawn = withdrawRetried();
    return streamed.has(`${kind}:${id}`) ? withdrawn : [...withdrawn, ...show(kind, id, text)];
  };

  return {
    split: () => {
      open = undefined;
    },
    observe: (event) => {
      if (isProvisional(event)) return [];
      switch (event.type) {
        case "assistant.message_delta":
          return show("assistant", event.data.messageId, event.data.deltaContent);
        case "assistant.reasoning_delta":
          return show("reasoning", event.data.reasoningId, event.data.deltaContent);
        case "assistant.reasoning": {
          const { reasoningId, content, fusion } = event.data;
          return showWhole("reasoning", reasoningId, content, fusion?.commitId !== undefined);
        }
        case "assistant.message": {
          const { messageId, content, reasoningText = "", fusion } = event.data;
          // The new output can also be a tool call alone.
          const changes = [
            ...withdrawRetried(),
            // The thought's own event comes after the message, too late to go above it.
            ...(attempt.length === 0
              ? showWhole("reasoning", messageId, reasoningText, false)
              : []),
            ...showWhole("assistant", messageId, content, fusion?.commitId !== undefined),
          ];
          endMessage();
          return [...changes, { type: "close" }];
        }
        // Copilot had no capacity on the chosen service tier, and asks again after this wait.
        case "assistant.service_tier_wait": {
          const { discardedMessageIds = [], discardedReasoningIds = [] } = event.data;
          retried = true;
          return withdraw(
            [
              ...discardedMessageIds.map((id) => `assistant:${id}`),
              ...discardedReasoningIds.map((id) => `reasoning:${id}`),
            ].flatMap((source) => streamed.get(source) ?? []),
          );
        }
        case "assistant.turn_start":
          endMessage();
          return [];
        case "user.message":
        case "assistant.idle":
        case "abort":
          endTurn();
          return [];
        default: {
          // The SDK's types leave this event out. Copilot streams the reply again from its start.
          const type: string = event.type;
          if (type === "assistant.turn_retry") {
            retried = true;
            restarting ||=
              Predicate.hasProperty(event.data, "reason") &&
              event.data.reason === "streaming_error";
          }
          return [];
        }
      }
    },
  };
}

/**
 * The query of a call that changes the todo table; other SQL is work like any other. Copilot tells
 * them apart by the same words when it reports a change.
 */
const todoWrite = (toolName: string, input: unknown) => {
  if (toolName !== "sql") return undefined;
  const query =
    Predicate.hasProperty(input, "query") && Predicate.isString(input.query) ? input.query : "";
  return /\b(todos|todo_deps)\b/i.test(query) &&
    /\b(insert|update|delete|replace|create|alter|drop)\b/i.test(query)
    ? query
    : undefined;
};

/** Calls that come with an answer without being more work. */
const BOOKKEEPING_TOOLS = new Set(["task_complete", "report_intent"]);

/** Autopilot reports what it did in a summary, which is shown only when no reply says so. */
export function makeAutopilotSummary() {
  let answered = false;
  let summary: string | undefined;
  return {
    observe: (event: SessionEvent) => {
      if (agentOf(event) !== undefined || isProvisional(event)) return;
      switch (event.type) {
        case "assistant.message":
          if (event.data.content.trim() !== "") {
            answered = true;
            summary = undefined;
          }
          // Text ahead of more work is progress, not the answer.
          if (
            event.data.toolRequests?.some(
              (call) =>
                !BOOKKEEPING_TOOLS.has(call.name) &&
                todoWrite(call.name, call.arguments) === undefined,
            )
          ) {
            answered = false;
          }
          return;
        case "user.message":
          summary = undefined;
          // Autopilot's own nudge to finish leaves the answer standing.
          if (event.data.source !== "autopilot") answered = false;
          return;
        case "session.task_complete":
          summary =
            event.data.success === true && !answered
              ? event.data.summary?.trim() || undefined
              : undefined;
          return;
        case "abort":
          summary = undefined;
      }
    },
    take: () => {
      const text = summary;
      summary = undefined;
      return text;
    },
  };
}

/** Copilot can finish planning without writing a plan file, or with nothing to show at all. */
export const proposedPlan = ({
  data,
}: Extract<SessionEvent, { type: "exit_plan_mode.requested" }>): string | undefined =>
  data.planContent.trim() || data.summary.trim() || undefined;

export const PLAN_DECLINED_FEEDBACK =
  "T3 Code is showing this plan to the user. Stop now and wait for their decision.";

/**
 * Marks a steer in Copilot's history; how it was delivered depends on what the CLI was doing.
 * Existing sessions hold it, so it never changes.
 */
export const STEER_TURN_ID = "t3-code-steer";

/** The model's todo table as steps. Its columns are only a convention, so any may be absent. */
export const todoSteps = (todos: ReadonlyArray<CopilotSdkTodo>) =>
  todos.map(({ id, title, status }, index) => {
    const name = title?.trim() || id?.trim() || "Task";
    return {
      id: `step-${index + 1}`,
      text: status === "blocked" ? `${name} (blocked)` : name,
      status:
        status === "done" || status === "completed"
          ? ("completed" as const)
          : status === "in_progress"
            ? ("running" as const)
            : ("pending" as const),
    };
  });

/**
 * Which todos belong to the conversation. A rewind or fork cuts Copilot's history but not its todo
 * table, so a row from before `since` counts only when a call still in the history wrote it: one
 * that names its id, or one that ran in the second the row was made.
 */
export function makeTodoScope(history: ReadonlyArray<SessionEvent> = [], since = 0) {
  const writes = new Map<string, { readonly query: string; readonly from: number; to: number }>();
  const observe = (event: SessionEvent) => {
    // Compaction drops `tool.execution_start` from the open session's history, not these.
    if (event.type === "assistant.message") {
      const at = Date.parse(event.timestamp);
      for (const call of event.data.toolRequests ?? []) {
        const query = todoWrite(call.name, call.arguments);
        if (query !== undefined) writes.set(call.toolCallId, { query, from: at, to: at });
      }
    } else if (event.type === "tool.execution_complete") {
      const write = writes.get(event.data.toolCallId);
      if (write !== undefined) write.to = Date.parse(event.timestamp);
    }
  };
  history.forEach(observe);
  const includes = ({ id, createdAt }: CopilotSdkTodo) => {
    const second = Date.parse(`${createdAt?.replace(" ", "T")}Z`);
    if (Number.isNaN(second) || second >= since) return true;
    return [...writes.values()].some(
      ({ query, from, to }) =>
        (from < Math.min(second + 1000, since) && to >= second) ||
        (id !== undefined && (query.includes(`'${id}'`) || query.includes(`"${id}"`))),
    );
  };
  return { observe, includes };
}

/** Notes on what the user has open, which T3 Code puts ahead of everything else. */
const APP_NOTES = /^(?:<(external_[^\s>]+)(?: [^>]*)?>[\s\S]*?<\/\1>\s*)+/;
const T3_INSTRUCTIONS = /^<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*/;
const USER_REQUEST =
  /^(?:<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>\s*)?<user_request>\r?\n([\s\S]*?)\r?\n<\/user_request>(?:\r?\n\r?\n<runtime_info>[\s\S]*)?$/;
const RUNTIME_INFO = /\r?\n\r?\n<runtime_info>[\s\S]*$/;

/** The user's own text out of a prompt in Copilot's history, where T3 Code wrapped it. */
export const withoutT3Instructions = (prompt: string) => {
  const told = prompt.replace(APP_NOTES, "");
  return (
    USER_REQUEST.exec(told)?.[1] ?? told.replace(T3_INSTRUCTIONS, "").replace(RUNTIME_INFO, "")
  );
};

/** The conversation as a snapshot shows it. History leaves out streaming deltas. */
export const historyMessages = (history: ReadonlyArray<SessionEvent>) =>
  history.flatMap((event) => {
    if (agentOf(event) !== undefined) return [];
    const message =
      event.type === "user.message"
        ? {
            id: event.data.messageId ?? event.id,
            role: "user" as const,
            text: withoutT3Instructions(event.data.content),
            isReasoning: false,
          }
        : event.type === "assistant.message"
          ? {
              id: event.data.messageId,
              role: "assistant" as const,
              text: event.data.content,
              isReasoning: false,
            }
          : event.type === "assistant.reasoning"
            ? {
                id: event.data.reasoningId,
                role: "assistant" as const,
                text: event.data.content,
                isReasoning: true,
              }
            : undefined;
    return message === undefined || message.text.trim() === "" ? [] : [message];
  });

/**
 * The event the turn ends before; `undefined` in `found` when the turn is the last one. Messages
 * sent into the turn stay with it. Copilot names the `source` of the ones it injects;
 * `parentAgentTaskId` is no sign, every user message carries it.
 */
export const turnBoundary = (
  history: ReadonlyArray<SessionEvent>,
  turnEventId: string,
):
  | { readonly found: false }
  | { readonly found: true; readonly nextEventId: string | undefined } => {
  const start = history.findIndex(({ id }) => id === turnEventId);
  if (start < 0) return { found: false };
  const rest = history.slice(start + 1);
  const next =
    history[start]?.type === "assistant.turn_end"
      ? rest[0]
      : rest.find(
          (event) =>
            event.type === "user.message" &&
            agentOf(event) === undefined &&
            event.data.delivery !== "steering" &&
            event.data.clientTurnId !== STEER_TURN_ID &&
            event.data.isAutopilotContinuation !== true &&
            (event.data.source === undefined || event.data.source === "user"),
        );
  return { found: true, nextEventId: next?.id };
};
