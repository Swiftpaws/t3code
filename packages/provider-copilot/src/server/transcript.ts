import type { SessionEvent, ToolExecutionCompleteData } from "@microsoft/copilot-sdk";
import type {
  NodeId,
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { GITHUB_COPILOT_PROVIDER as driver } from "./capabilities.ts";
import { makeReplyTracker, type ReplyTracker } from "./conversation.ts";
import {
  type CopilotToolCall,
  copilotToolTurnItem,
  endedToolCall,
  interruptedToolCall,
} from "./toolItems.ts";

const TEXT_INTERVAL = "50 millis";
const SUBAGENT_TEXT_INTERVAL = "400 millis";

/** Whose rows these are: the turn's, or those of a subagent's own thread. */
export interface Place {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId | null;
}

interface TextRow {
  readonly nativeId: string;
  readonly kind: "assistant" | "reasoning";
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  text: string;
  /** What the row shows; undefined while it has none. */
  shown: string | undefined;
  status: "running" | "completed" | "cancelled";
  isAnswer: boolean;
}

interface ToolRow {
  call: CopilotToolCall;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  output?: unknown;
  isFileSearched?: boolean | undefined;
}

export interface Transcript {
  readonly place: Place;
  readonly isSubagent: boolean;
  readonly textId: (kind: TextRow["kind"], segment: string) => string;
  readonly toolId: (toolCallId: string) => string;
  readonly reply: ReplyTracker;
  readonly texts: Map<string, TextRow>;
  readonly tools: Map<string, ToolRow>;
  /** The replies since the last row of another kind. */
  answers: Array<TextRow>;
  nextOrdinal: number;
  isFlushScheduled: boolean;
}

export const strongRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });
export const weakRef = (nativeId: string) => ({ driver, nativeId, strength: "weak" as const });

/** Two Copilot accounts can hold a session, a call or a message of the same id. */
export const makeNativeIds = (
  { derive }: Pick<Context.Service.Shape<typeof IdAllocator.IdAllocatorV2>, "derive">,
  instanceId: ProviderInstanceId,
) => {
  const scoped = (nativeId: string) =>
    `provider-instance:${encodeURIComponent(instanceId)}:${nativeId}`;
  return {
    turnIdOf: (nativeId: string) => derive.providerTurn({ driver, nativeTurnId: scoped(nativeId) }),
    nodeIdOf: (nativeId: string) =>
      derive.nodeFromProviderItem({ driver, nativeItemId: scoped(nativeId) }),
    messageIdOf: (nativeId: string) =>
      derive.messageFromProviderItem({ driver, nativeItemId: scoped(nativeId) }),
    itemIdOf: (nativeId: string) =>
      derive.turnItemFromProviderItem({ driver, nativeItemId: scoped(nativeId) }),
  };
};

export const makeNode = (
  place: Place,
  node: Pick<
    OrchestrationV2ExecutionNode,
    "id" | "kind" | "status" | "nativeItemRef" | "startedAt" | "completedAt"
  > &
    Partial<
      Pick<OrchestrationV2ExecutionNode, "countsForRun" | "parentNodeId" | "runtimeRequestId">
    >,
): OrchestrationV2ExecutionNode => ({
  countsForRun: false,
  parentNodeId: place.rootNodeId,
  runtimeRequestId: null,
  ...node,
  threadId: place.threadId,
  runId: place.runId,
  rootNodeId: place.rootNodeId,
  providerThreadId: place.providerThreadId,
  providerTurnId: place.providerTurnId,
  checkpointScopeId: null,
});

export const itemBase = (
  { threadId, runId, providerThreadId, providerTurnId }: Place,
  item: Pick<
    OrchestrationV2TurnItem,
    "id" | "nodeId" | "nativeItemRef" | "ordinal" | "startedAt" | "completedAt" | "updatedAt"
  >,
) => ({ ...item, threadId, runId, providerThreadId, providerTurnId, parentItemId: null });

export const makeTranscript = (
  place: Place,
  firstOrdinal: number,
  ids: Pick<Transcript, "isSubagent" | "textId" | "toolId">,
): Transcript => ({
  ...ids,
  place,
  reply: makeReplyTracker(),
  texts: new Map(),
  tools: new Map(),
  answers: [],
  nextOrdinal: firstOrdinal,
  isFlushScheduled: false,
});

/** Writes the messages, thoughts, tools and notices of a turn or subagent as they come. */
export const makeTranscriptWriter = ({
  ids: { nodeIdOf, messageIdOf, itemIdOf },
  emit,
  later,
}: {
  readonly ids: ReturnType<typeof makeNativeIds>;
  readonly emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
  /** Runs it after this time, when nothing else changes the transcript. */
  readonly later: (delay: Duration.Input, work: Effect.Effect<void>) => Effect.Effect<void>;
}) => {
  const emitNode = (...node: Parameters<typeof makeNode>) =>
    emit({ type: "node.updated", driver, node: makeNode(...node) });

  const writeText = Effect.fnUntraced(function* (transcript: Transcript, row: TextRow) {
    if (row.shown === undefined && row.text.trim() === "") return;
    const { place, isSubagent } = transcript;
    const now = yield* DateTime.now;
    row.shown = row.text;
    // A subagent's text may never be closed, so each write is a whole message.
    const isStreaming = row.status === "running" && !isSubagent;
    const status = isSubagent && row.status === "running" ? "completed" : row.status;
    const nativeItemRef = weakRef(row.nativeId);
    const nodeId = isSubagent ? place.rootNodeId : nodeIdOf(row.nativeId);
    const { startedAt, text } = row;
    const completedAt = isStreaming ? null : now;
    if (!isSubagent) {
      yield* emitNode(place, {
        id: nodeId,
        kind: row.kind === "assistant" ? "assistant_message" : "reasoning",
        status,
        nativeItemRef,
        startedAt,
        completedAt,
      });
    }
    const item = {
      ...itemBase(place, {
        id: itemIdOf(row.nativeId),
        nodeId,
        nativeItemRef,
        ordinal: row.ordinal,
        startedAt,
        completedAt,
        updatedAt: now,
      }),
      status,
      title: null,
      text,
      streaming: isStreaming,
    };
    if (row.kind === "reasoning") {
      return yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: { ...item, type: "reasoning" },
      });
    }
    const messageId = messageIdOf(row.nativeId);
    yield* emit({
      type: "message.updated",
      driver,
      message: {
        id: messageId,
        threadId: place.threadId,
        runId: place.runId,
        nodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming: isStreaming,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: startedAt,
        updatedAt: now,
      },
    });
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...item,
        type: "assistant_message",
        messageId,
        ...(row.isAnswer ? { phase: "final_answer" as const } : {}),
      },
    });
  });

  const flushTexts = (transcript: Transcript) =>
    Effect.forEach(
      [...transcript.texts.values()].filter(
        ({ status, shown, text }) => status === "running" && shown !== text,
      ),
      (row) => writeText(transcript, row),
      { discard: true },
    );

  const closeTexts = Effect.fnUntraced(function* (transcript: Transcript) {
    for (const row of transcript.texts.values()) {
      if (row.status !== "running") continue;
      row.status = "completed";
      if (!transcript.isSubagent || row.shown !== row.text) yield* writeText(transcript, row);
    }
  });

  /** Text that comes after this row starts a new one below it. */
  const startRow = Effect.fnUntraced(function* (transcript: Transcript) {
    yield* closeTexts(transcript);
    transcript.reply.split();
    transcript.answers = [];
    return transcript.nextOrdinal++;
  });

  const addText = Effect.fnUntraced(function* (
    transcript: Transcript,
    kind: TextRow["kind"],
    segment: string,
    delta: string,
  ) {
    let row = transcript.texts.get(segment);
    if (row === undefined) {
      row = {
        nativeId: transcript.textId(kind, segment),
        kind,
        ordinal: transcript.nextOrdinal++,
        startedAt: yield* DateTime.now,
        text: "",
        shown: undefined,
        status: "running",
        isAnswer: false,
      };
      transcript.texts.set(segment, row);
      if (kind === "assistant") transcript.answers.push(row);
    }
    row.text += delta;
    if (row.shown === undefined) return yield* writeText(transcript, row);
    if (transcript.isFlushScheduled) return;
    transcript.isFlushScheduled = true;
    yield* later(
      transcript.isSubagent ? SUBAGENT_TEXT_INTERVAL : TEXT_INTERVAL,
      Effect.suspend(() => {
        transcript.isFlushScheduled = false;
        return flushTexts(transcript);
      }),
    );
  });

  const showReply = Effect.fnUntraced(function* (transcript: Transcript, event: SessionEvent) {
    for (const change of transcript.reply.observe(event)) {
      switch (change.type) {
        case "text":
          if (!transcript.isSubagent || change.kind === "assistant") {
            yield* addText(transcript, change.kind, change.segment, change.delta);
          }
          break;
        case "withdraw":
          for (const segment of change.segments) {
            const row = transcript.texts.get(segment);
            if (row === undefined) continue;
            row.status = "cancelled";
            row.text = "";
            transcript.answers = transcript.answers.filter((answer) => answer !== row);
            yield* writeText(transcript, row);
          }
          break;
        case "close":
          yield* closeTexts(transcript);
      }
    }
  });

  /**
   * The last reply is the answer. Copilot can add to it without a tool call in between, as after
   * a hook, and then the ones before it are answers too, unless they only announce the next step.
   */
  const markAnswers = Effect.fnUntraced(function* (transcript: Transcript) {
    const answers = transcript.answers.filter(({ text }) => text.trim() !== "");
    const lastLength = answers.at(-1)?.text.trim().length ?? 0;
    for (const row of answers.slice(0, -1)) {
      const text = row.text.trim();
      const isNarration =
        text.length < 180 && lastLength > text.length * 2 && looksLikeInterimNarration(text);
      if (isNarration) continue;
      row.isAnswer = true;
      yield* writeText(transcript, row);
    }
  });

  const writeTool = Effect.fnUntraced(function* (transcript: Transcript, row: ToolRow) {
    const { place, isSubagent } = transcript;
    const { call, startedAt } = row;
    const now = yield* DateTime.now;
    const nativeId = transcript.toolId(call.toolCallId);
    const nodeId = isSubagent ? place.rootNodeId : nodeIdOf(nativeId);
    const nativeItemRef = strongRef(call.toolCallId);
    const completedAt = call.status === "running" ? null : now;
    if (!isSubagent) {
      yield* emitNode(place, {
        id: nodeId,
        kind: "tool_call",
        status: call.status,
        countsForRun: true,
        nativeItemRef,
        startedAt,
        completedAt,
      });
    }
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: copilotToolTurnItem(
        itemBase(place, {
          id: itemIdOf(nativeId),
          nodeId,
          nativeItemRef,
          ordinal: row.ordinal,
          startedAt,
          completedAt,
          updatedAt: now,
        }),
        call,
        {
          ...(row.output === undefined ? {} : { output: row.output }),
          ...(row.isFileSearched === undefined ? {} : { searchedFile: row.isFileSearched }),
        },
      ),
    });
  });

  const startTool = Effect.fnUntraced(function* (transcript: Transcript, call: CopilotToolCall) {
    if (transcript.tools.has(call.toolCallId)) return;
    const row: ToolRow = {
      ordinal: yield* startRow(transcript),
      call,
      startedAt: yield* DateTime.now,
    };
    transcript.tools.set(call.toolCallId, row);
    yield* writeTool(transcript, row);
  });

  const endTool = Effect.fnUntraced(function* (
    transcript: Transcript,
    data: ToolExecutionCompleteData,
    /** What the event itself leaves out. */
    read: (call: CopilotToolCall) => Effect.Effect<Pick<ToolRow, "output" | "isFileSearched">>,
  ) {
    const known = transcript.tools.get(data.toolCallId);
    if (known !== undefined && known.call.status !== "running") return;
    const row = known ?? {
      ordinal: yield* startRow(transcript),
      call: endedToolCall(undefined, data),
      startedAt: yield* DateTime.now,
    };
    transcript.tools.set(data.toolCallId, row);
    row.call = endedToolCall(known?.call, data);
    Object.assign(row, yield* read(row.call));
    yield* writeTool(transcript, row);
  });

  const endOpenTools = Effect.fnUntraced(function* (
    transcript: Transcript,
    status: "completed" | "failed" | "interrupted",
  ) {
    for (const row of transcript.tools.values()) {
      if (row.call.status !== "running") continue;
      row.call = interruptedToolCall(row.call, status);
      yield* writeTool(transcript, row);
    }
  });

  const writeNotice = Effect.fnUntraced(function* (
    transcript: Transcript,
    nativeId: string,
    notice: {
      readonly level: "info" | "warning";
      readonly title: string;
      readonly description?: string;
      readonly server?: string;
    },
  ) {
    const { level, title, description, server } = notice;
    const now = yield* DateTime.now;
    yield* emit({
      type: "turn_item.updated",
      driver,
      turnItem: {
        ...itemBase(transcript.place, {
          id: itemIdOf(nativeId),
          nodeId: transcript.place.rootNodeId,
          nativeItemRef: weakRef(nativeId),
          ordinal: transcript.nextOrdinal++,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        }),
        type: "system_notice",
        status: "completed",
        level,
        title,
        message: description === undefined ? title : `${title}\n\n${description}`,
        ...(server === undefined ? {} : { mcpSignIn: { server } }),
      },
    });
  });

  return {
    addText,
    closeTexts,
    endOpenTools,
    endTool,
    flushTexts,
    markAnswers,
    showReply,
    startRow,
    startTool,
    writeNotice,
  };
};
