import type { SessionEvent } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  INSTANCE_ID,
  IS_BRIDGE,
  MODEL,
  openCopilot,
  settle,
  stopsAtOnce,
  testLayer,
} from "./adapterFixture.ts";
import { sdkEvent } from "./fakeCopilotSdkClient.ts";

const tool = (
  toolCallId: string,
  start: Omit<Parameters<typeof sdkEvent<"tool.execution_start">>[1], "toolCallId">,
  end: Omit<Parameters<typeof sdkEvent<"tool.execution_complete">>[1], "toolCallId">,
  agentId?: string,
) => [
  sdkEvent("tool.execution_start", { toolCallId, ...start }, agentId),
  sdkEvent("tool.execution_complete", { toolCallId, ...end }, agentId),
];
const done = (content: string) => ({ success: true, result: { content } });
const says = (messageId: string, content: string, agentId?: string) => [
  sdkEvent("assistant.message_delta", { messageId, deltaContent: content }, agentId),
  sdkEvent("assistant.message", { messageId, content }, agentId),
];

/** What Copilot reports about one subagent; `by` is the agent that started it. */
const subagent = (
  toolCallId: string,
  options: { readonly mode?: "background"; readonly by?: string } = {},
) => {
  const agentId = `agent:${toolCallId}`;
  const agent = { toolCallId, agentName: "explore", agentDisplayName: "Explore" };
  const { by, ...input } = options;
  return {
    agentId,
    started: [
      sdkEvent(
        "tool.execution_start",
        {
          toolCallId,
          toolName: "task",
          arguments: {
            description: `Look up ${toolCallId}`,
            prompt: `Find ${toolCallId}`,
            agent_type: "explore",
            ...input,
          },
        },
        by,
      ),
      sdkEvent("subagent.started", { ...agent, agentDescription: "Looks" }, agentId),
    ],
    says: (messageId: string, content: string) => says(messageId, content, agentId),
    ran: (id: string, command: string) =>
      tool(id, { toolName: "bash", arguments: { command } }, done(`${command} output`), agentId),
    completed: (cancelled = false) =>
      sdkEvent("subagent.completed", { ...agent, ...(cancelled ? { cancelled } : {}) }, agentId),
    failed: (error: string) => sdkEvent("subagent.failed", { ...agent, error }, agentId),
    returned: (content: string) =>
      sdkEvent("tool.execution_complete", { toolCallId, ...done(content) }, by),
  };
};

/** What a row says, without ids and times. */
const rowOf = (item: OrchestrationV2TurnItem): ReadonlyArray<unknown> => {
  switch (item.type) {
    case "reasoning":
    case "assistant_message":
    case "user_message":
      return [item.type, item.text];
    case "file_search":
      return [item.type, item.title, item.pattern, item.results];
    case "file_change":
      return [
        item.type,
        item.operation,
        item.fileName,
        item.oldStr === undefined
          ? item.diffStr?.match(/^[+-](?![+-]).*/gm)
          : [`-${item.oldStr}`, `+${item.newStr}`],
      ];
    case "command_execution":
      return [item.type, item.status, item.input, item.description, item.output, item.exitCode];
    case "web_search":
      return [item.type, item.patterns, item.results];
    case "dynamic_tool":
      return [item.type, item.title, item.toolSource?.name, item.output];
    case "subagent":
      return [item.type, item.status, item.title, item.prompt, item.result];
    case "proposed_plan":
      return [item.type, item.markdown];
    default:
      return [item.type];
  }
};

/** An open turn, with the rows of each thread to look at. */
const openTurn = Effect.fnUntraced(function* () {
  const opened = yield* openCopilot({ onAbort: stopsAtOnce });
  const { fake, harness, thread, begin } = opened;
  const turn = yield* begin("go");
  const itemsOf = (threadId: ThreadId) =>
    harness.turnItems().filter((item) => item.threadId === threadId);
  const agentOf = (toolCallId: string) =>
    harness.subagents().find(({ nativeTaskRef }) => nativeTaskRef?.nativeId === toolCallId);
  return {
    ...opened,
    turn,
    emit: (...events: ReadonlyArray<SessionEvent>) => events.forEach((next) => fake.emit(next)),
    rows: () => itemsOf(thread.threadId).map(rowOf),
    agentOf,
    /** Waits until an agent's record says this. */
    agentIs: (toolCallId: string, status: OrchestrationV2Subagent["status"]) =>
      harness.awaitEventOf(
        "subagent.updated",
        ({ subagent: next }) =>
          next.nativeTaskRef?.nativeId === toolCallId && next.status === status,
        `subagent ${toolCallId} to be ${status}`,
      ),
    agentItems: (toolCallId: string) => itemsOf(agentOf(toolCallId)!.childThreadId!),
  };
});

describe("GitHubCopilotAdapter thread contents", () => {
  it.effect("shows Copilot's reasoning, tools, subagent, plan and usage", () =>
    Effect.gen(function* () {
      const uiResource = { uri: "ui://weather/card", mimeType: "text/html", text: "<h1>Hi</h1>" };
      const agent = { toolCallId: "task-1", agentName: "explore", agentDisplayName: "Explore" };
      const work = [
        sdkEvent("assistant.reasoning_delta", { reasoningId: "r1", deltaContent: "Looking " }),
        sdkEvent("assistant.reasoning_delta", { reasoningId: "r1", deltaContent: "around" }),
        sdkEvent("assistant.reasoning", { reasoningId: "r1", content: "Looking around" }),
        sdkEvent("assistant.message_delta", { messageId: "m1", deltaContent: "I'll look." }),
        sdkEvent("assistant.message", { messageId: "m1", content: "I'll look." }),
        ...tool("view", { toolName: "view", arguments: { path: "/repo/a.ts" } }, done("1. a = 1")),
        ...tool(
          "grep",
          { toolName: "grep", arguments: { pattern: "a", path: "/repo" } },
          done("/repo/a.ts:1:a = 1"),
        ),
        ...tool(
          "edit",
          {
            toolName: "edit",
            arguments: { path: "/repo/a.ts", old_str: "a = 1", new_str: "a = 2" },
          },
          done("updated"),
        ),
        ...tool(
          "create",
          { toolName: "create", arguments: { path: "/repo/b.ts", file_text: "b\n" } },
          done("created"),
        ),
        ...tool(
          "make",
          { toolName: "bash", arguments: { command: "make", description: "Build" } },
          { ...done("built"), shellExecution: { exitCode: 0 } },
        ),
        ...tool(
          "false",
          { toolName: "bash", arguments: { command: "false" } },
          { success: false, error: { message: "boom" } },
        ),
        ...tool(
          "fetch",
          { toolName: "web_fetch", arguments: { url: "https://example.com" } },
          done("Example"),
        ),
        ...tool(
          "mcp",
          {
            toolName: "weather-show",
            mcpServerName: "weather",
            mcpToolName: "show",
            arguments: { city: "Paris" },
          },
          { success: true, result: { content: "Sunny", uiResource } },
        ),
        sdkEvent("tool.execution_start", {
          toolCallId: "task-1",
          toolName: "task",
          arguments: { description: "Look it up", prompt: "Find X", agent_type: "explore" },
        }),
        sdkEvent("subagent.started", { ...agent, agentDescription: "Looks" }, "agent-1"),
        ...tool(
          "agent-view",
          { toolName: "view", arguments: { path: "/repo/x.ts" } },
          done("x"),
          "agent-1",
        ),
        sdkEvent(
          "assistant.message_delta",
          { messageId: "s1", deltaContent: "Found X." },
          "agent-1",
        ),
        sdkEvent("assistant.message", { messageId: "s1", content: "Found X." }, "agent-1"),
        sdkEvent("subagent.completed", agent, "agent-1"),
        sdkEvent("tool.execution_complete", { toolCallId: "task-1", ...done("Found X.") }),
        sdkEvent("session.usage_info", {
          currentTokens: 1200,
          tokenLimit: 100_000,
          messagesLength: 4,
        }),
        sdkEvent(
          "session.usage_info",
          { currentTokens: 9000, tokenLimit: 10_000, messagesLength: 2 },
          "agent-1",
        ),
        sdkEvent("assistant.usage", {
          model: MODEL,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 40,
        }),
        sdkEvent("assistant.usage", { model: MODEL, inputTokens: 10, outputTokens: 2 }),
        sdkEvent("assistant.usage", { model: MODEL, inputTokens: 9000 }, "agent-1"),
        sdkEvent("exit_plan_mode.requested", {
          requestId: "plan-1",
          summary: "Do it",
          planContent: "# Plan",
          actions: ["interactive"],
          recommendedAction: "interactive",
        }),
      ];
      const { harness, thread } = yield* openCopilot({
        onSend: ({ messageId }, copilot) => copilot.answer(messageId, "Done.", work),
      });
      const { terminal } = yield* thread.turn("one");
      assert.strictEqual(terminal.status, "completed");

      const [subagent] = harness.subagents();
      const rows = (threadId: ThreadId) =>
        harness
          .turnItems()
          .filter((item) => item.threadId === threadId)
          .map(rowOf);
      assert.deepEqual(rows(thread.threadId), [
        ["reasoning", "Looking around"],
        ["assistant_message", "I'll look."],
        ["dynamic_tool", "Read /repo/a.ts", undefined, { content: "1. a = 1" }],
        [
          "file_search",
          "Searched a in repo",
          "a",
          [{ fileName: "/repo/a.ts", line: 1, preview: "a = 1" }],
        ],
        ["file_change", "edit", "/repo/a.ts", ["-a = 1", "+a = 2"]],
        ["file_change", "create", "/repo/b.ts", ["+b"]],
        ["command_execution", "completed", "make", "Build", "built", 0],
        ["command_execution", "failed", "false", undefined, "boom", undefined],
        [
          "web_search",
          ["https://example.com"],
          [{ url: "https://example.com", snippet: "Example" }],
        ],
        ["dynamic_tool", "show", "weather", { content: "Sunny" }],
        ["subagent", "completed", "Look it up", "Find X", "Found X."],
        ["proposed_plan", "# Plan"],
        ...(IS_BRIDGE ? [["dynamic_tool", "Plan", undefined, undefined]] : []),
        ["assistant_message", "Done."],
      ]);
      assert.deepEqual(rows(subagent!.childThreadId!), [
        ["user_message", "Find X"],
        ["dynamic_tool", "Read /repo/x.ts", undefined, { content: "x" }],
        ["assistant_message", "Found X."],
      ]);
      assert.deepEqual(thread.currentProviderThread().contextUsage, {
        usedTokens: 1200,
        maxTokens: 100_000,
      });
      assert.deepEqual(harness.providerTurns()[0]?.turnTokenUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: true,
        inputTokens: 110,
        outputTokens: 22,
        cachedInputTokens: 40,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const endsOpenTool = (row: {
    readonly ends: "completes" | "fails" | "is stopped" | "is stopped from a card";
    readonly status: OrchestrationV2TurnItem["status"];
  }) =>
    Effect.gen(function* () {
      const { turn, emit, ask, card, harness, agentOf } = yield* openTurn();
      emit(
        ...subagent("a").started,
        sdkEvent("tool.execution_start", {
          toolCallId: "open",
          toolName: "bash",
          arguments: { command: "sleep 60" },
        }),
      );
      yield* harness.awaitEventOf(
        "turn_item.updated",
        ({ turnItem }) => turnItem.type === "command_execution",
        "the tool to show",
      );
      switch (row.ends) {
        case "completes":
          emit(
            ...says("m1", "Done."),
            sdkEvent("assistant.idle", {}),
            sdkEvent("session.idle", {}),
          );
          break;
        case "fails":
          emit(sdkEvent("session.error", { errorType: "query", message: "No model" }));
          break;
        case "is stopped":
          yield* turn.interrupt({ requestRuntimeRestart: true });
          break;
        case "is stopped from a card": {
          void ask({ kind: "shell", toolCallId: "asked", fullCommandText: "rm x" });
          const { requestId } = yield* card("rm x");
          yield* turn.respond({ requestId, decision: "cancel" });
        }
      }
      yield* turn.awaitTerminal();
      const [command] = harness.turnItems().filter(({ type }) => type === "command_execution");
      assert.strictEqual(command?.status, row.status);
      assert.isNotNull(command?.completedAt);
      if (!IS_BRIDGE) assert.strictEqual(agentOf("a")?.status, row.status);
    }).pipe(Effect.scoped, Effect.provide(testLayer));

  it.effect.each([
    { ends: "completes", status: "completed" },
    { ends: "fails", status: "failed" },
    { ends: "is stopped", status: "interrupted" },
  ] as const)(
    "ends a tool and an agent that still run when their turn $ends as $status",
    endsOpenTool,
  );

  it.effect.skipIf(IS_BRIDGE)("ends both as interrupted on Cancel", () =>
    endsOpenTool({ ends: "is stopped from a card", status: "interrupted" }),
  );

  it.effect.skipIf(IS_BRIDGE)("shows why an edit failed, and no change", () =>
    Effect.gen(function* () {
      const { turn, emit, harness, say } = yield* openTurn();
      emit(
        ...tool(
          "edit",
          { toolName: "edit", arguments: { path: "/repo/a.ts", old_str: "a", new_str: "b" } },
          { success: false, error: { message: "No match found" } },
        ),
      );
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      const [edit] = harness.turnItems();
      assert.deepInclude(edit, {
        type: "file_change",
        status: "failed",
        fileName: "/repo/a.ts",
        diffStr: "No match found",
      });
      assert.notProperty(edit, "newStr");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("stores only the end of a huge result", () =>
    Effect.gen(function* () {
      const { turn, emit, harness, say } = yield* openTurn();
      const content = "x".repeat(50_000);
      emit(
        ...tool(
          "view",
          { toolName: "view", arguments: { path: "/repo/big.ts" } },
          { success: true, result: { content, detailedContent: content } },
        ),
      );
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.isBelow(JSON.stringify(harness.turnItems()[0]).length, 20_000);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows what a tool of T3 Code returned when Copilot drops it", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const { turn, emit, harness, thread, say } = yield* openTurn();
      // T3 Code keeps results with images only for a provider that asks for it.
      assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(INSTANCE_ID));
      const input = { tabId: "1" };
      const image = { type: "image", data: "aGk=", mimeType: "image/png" };
      const output = { content: [image] };
      yield* mcpSessions.recordToolResult(thread.threadId, "preview_snapshot", input, output);
      emit(
        ...tool(
          "snapshot",
          {
            toolName: "t3-code-preview_snapshot",
            mcpServerName: "t3-code",
            mcpToolName: "preview_snapshot",
            arguments: input,
          },
          { success: true },
        ),
      );
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      const [row] = harness.turnItems();
      assert.deepEqual(row?.type === "dynamic_tool" && row.output, output);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("counts the tokens of a turn that failed", () =>
    Effect.gen(function* () {
      const { turn, emit, harness } = yield* openTurn();
      emit(
        sdkEvent("assistant.usage", { model: MODEL, inputTokens: 100, outputTokens: 5 }),
        sdkEvent("session.error", { errorType: "quota", message: "No credits" }),
      );
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");
      assert.deepInclude(harness.providerTurns()[0]?.turnTokenUsage, {
        usageStatus: "partial",
        inputTokens: 100,
        outputTokens: 5,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter subagents", () => {
  it.effect.each([
    { ends: "succeeds", status: "completed", result: "Found it." },
    { ends: "fails", status: "failed", result: "Out of tokens" },
    { ends: "is stopped", status: "cancelled", result: "Looking." },
  ] as const)("shows a subagent that $ends as $status, and goes on", ({ ends, status, result }) =>
    Effect.gen(function* () {
      const { fake, harness, thread, turn, emit, say, rows, agentOf, agentIs } = yield* openTurn();
      const a = subagent("a");
      emit(...a.started, ...a.says("a1", ends === "succeeds" ? "Found it." : "Looking."));
      yield* agentIs("a", "running");
      if (ends === "is stopped") {
        yield* harness.session.stopSubagent!({
          providerThread: thread.currentProviderThread(),
          nativeTaskId: agentOf("a")!.nativeTaskRef!.nativeId!,
        });
        assert.include(fake.calls, "cancel:a");
      }
      emit(ends === "fails" ? a.failed("Out of tokens") : a.completed(ends === "is stopped"));
      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepInclude(agentOf("a"), { status, result });
      assert.deepEqual(rows(), [
        ["subagent", status, "Look up a", "Find a", result],
        ["assistant_message", "Done."],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps two agents and the main agent apart while all three speak", () =>
    Effect.gen(function* () {
      const { turn, emit, say, rows, agentItems } = yield* openTurn();
      const [a, b] = [subagent("a"), subagent("b")];
      const [sayA, endA] = a.says("a1", "From a.");
      const [sayB, endB] = b.says("b1", "From b.");
      const [runA, ranA] = a.ran("a-run", "ls a");
      const [runB, ranB] = b.ran("b-run", "ls b");
      emit(...a.started, ...b.started, runA!, runB!, ranB!, ranA!);
      emit(sayA!, sayB!, ...says("m1", "Both run."), endB!, endA!);
      emit(b.completed(), b.returned("From b."), a.completed(), a.returned("From a."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.deepEqual(rows(), [
        ["subagent", "completed", "Look up a", "Find a", "From a."],
        ["subagent", "completed", "Look up b", "Find b", "From b."],
        ["assistant_message", "Both run."],
        ["assistant_message", "Done."],
      ]);
      for (const id of ["a", "b"]) {
        const [prompt, command, reply, ...rest] = agentItems(id);
        assert.deepEqual(prompt && rowOf(prompt), ["user_message", `Find ${id}`]);
        assert.include(JSON.stringify(command), `ls ${id} output`);
        assert.strictEqual(command?.status, "completed");
        assert.deepEqual(reply && rowOf(reply), ["assistant_message", `From ${id}.`]);
        assert.deepEqual(rest, []);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("Stop ends every subagent of the turn, and what each still runs", () =>
    Effect.gen(function* () {
      const { turn, emit, agentOf, agentIs, agentItems } = yield* openTurn();
      const a = subagent("a", { mode: "background" });
      emit(...a.started, a.returned("Started."), a.ran("a-run", "sleep 60")[0]!);
      yield* agentIs("a", "running");
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      assert.strictEqual(agentOf("a")?.status, "interrupted");
      assert.strictEqual(agentItems("a").at(-1)?.status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("holds the turn open for a background agent, and shows what it did", () =>
    Effect.gen(function* () {
      const opened = yield* openTurn();
      const { fake, turn, emit, harness, say, rows, agentOf, agentIs, agentItems } = opened;
      const a = subagent("a", { mode: "background" });
      emit(...a.started, a.returned("Started in the background."));
      // A command alone would let the turn end here.
      fake.runShells("server");
      fake.runAgent("a");
      say("Waiting for it.");
      yield* agentIs("a", "running");
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      assert.strictEqual(agentOf("a")?.status, "running");
      const steer = yield* turn.steer("hurry").pipe(Effect.forkChild);
      fake.read((yield* fake.message(2)).messageId, "steering");
      yield* Fiber.join(steer);
      emit(...a.says("a1", "Found it."), a.completed());
      // Copilot has yet to take up what the agent found, so this does not end the turn either.
      fake.runShells("server");
      emit(sdkEvent("assistant.idle", {}));
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      fake.runShells();
      say("It found it.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(rows(), [
        ["subagent", "completed", "Look up a", "Find a", "Found it."],
        ["assistant_message", "Waiting for it."],
        ["assistant_message", "It found it."],
      ]);
      assert.deepEqual(agentItems("a").map(rowOf), [
        ["user_message", "Find a"],
        ["assistant_message", "Found it."],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  /** A turn that ends while its agent works; what the agent does then is still its own. */
  const outlivesTurn = (
    how: "Autopilot stops" | "the turn fails",
    then: "it goes on" | "the user stops it" | "Copilot exits" = "it goes on",
  ) =>
    Effect.gen(function* () {
      const { fake, turn, emit, harness, thread, rows, agentOf, agentItems } = yield* openTurn();
      const isPending = harness.session.hasPendingBackgroundWork!;
      const a = subagent("a", { mode: "background" });
      emit(...a.started, a.returned("Started."));
      fake.runAgent("a");
      emit(
        how === "Autopilot stops"
          ? sdkEvent("session.autopilot_stopped", {
              reason: "task_complete",
              requestId: turn.copilotMessageId,
            })
          : sdkEvent("session.error", { errorType: "query", message: "No model" }),
      );
      const terminal = yield* turn.awaitTerminal();
      const before = rows().length;
      const isRunning = agentOf("a")?.status === "running";
      if (isRunning) assert.isTrue(yield* isPending);
      // Without this the server ends the agent together with its turn.
      if (terminal.status === "failed") {
        assert.strictEqual(terminal.childTurnsContinue === true, isRunning);
      }
      if (then === "the user stops it") {
        yield* turn.interrupt({ requestRuntimeRestart: true });
        assert.include(fake.calls, "cancel:a");
      } else if (then === "Copilot exits") {
        fake.disconnect();
        yield* TestClock.adjust("15 seconds");
      }
      emit(...a.says("a1", "Found it."), a.completed());
      yield* harness.awaitEventOf(
        "subagent.updated",
        ({ subagent: next }) => next.status !== "running",
        "the agent to end",
      );
      yield* settle;
      assert.isFalse(yield* isPending);
      assert.lengthOf(rows(), before);
      assert.lengthOf(harness.terminals(), 1);
      if (IS_BRIDGE)
        return { status: agentOf("a")?.status, said: agentItems("a").map(rowOf).at(-1) };
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
      // The server drops a row that is no newer than the last.
      const times = harness
        .eventsOf("provider_thread.updated")
        .filter(({ providerThread }) => providerThread.appThreadId === thread.threadId)
        .map(({ providerThread }) => DateTime.toEpochMillis(providerThread.updatedAt));
      assert.isTrue(times.every((time, index) => index === 0 || time > times[index - 1]!));
      return { status: agentOf("a")?.status, said: agentItems("a").map(rowOf).at(-1) };
    }).pipe(Effect.scoped, Effect.provide(testLayer));

  it.effect("ends an agent that outlives its turn when Copilot says so", () =>
    Effect.map(outlivesTurn("Autopilot stops"), (agent) =>
      assert.deepEqual(agent, { status: "completed", said: ["assistant_message", "Found it."] }),
    ),
  );

  it.effect.skipIf(IS_BRIDGE)("leaves no agent of a failed turn running for good", () =>
    outlivesTurn("the turn fails"),
  );

  describe.skipIf(IS_BRIDGE)("native only", () => {
    it.effect.each([
      { ending: "the user stops it", status: "interrupted" },
      { ending: "Copilot exits", status: "failed" },
    ] as const)("ends an agent that outlived its turn when $ending", ({ ending, status }) =>
      Effect.map(outlivesTurn("Autopilot stops", ending), (agent) =>
        assert.strictEqual(agent.status, status),
      ),
    );
  });

  it.effect.skipIf(IS_BRIDGE)("shows an agent's messages and tools in the order they came", () =>
    Effect.gen(function* () {
      const { turn, emit, say, agentItems } = yield* openTurn();
      const a = subagent("a");
      emit(...a.started, ...a.says("a1", "First."), ...a.ran("a-run", "ls"));
      emit(...a.says("a2", "Second."), a.completed(), a.returned("Second."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.deepEqual(
        agentItems("a").map((item) => ("text" in item ? item.text : item.status)),
        ["Find a", "First.", "completed", "Second."],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("shows an agent's result also when it comes after its end", () =>
    Effect.gen(function* () {
      const { turn, emit, say, agentOf } = yield* openTurn();
      const a = subagent("a");
      emit(...a.started, a.completed(), a.returned("What the tool returned."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.strictEqual(agentOf("a")?.result, "What the tool returned.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("keeps what an agent reports after its end in its own thread", () =>
    Effect.gen(function* () {
      const { turn, emit, say, rows, agentItems } = yield* openTurn();
      const a = subagent("a");
      const [run, ran] = a.ran("a-run", "ls");
      emit(...a.started, run!, a.completed(), ran!, a.returned("Found it."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.deepEqual(
        rows().map(([type]) => type),
        ["subagent", "assistant_message"],
      );
      const [, command] = agentItems("a");
      assert.strictEqual(command?.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("shows an agent that another agent started under that agent", () =>
    Effect.gen(function* () {
      const { turn, emit, say, rows, agentItems } = yield* openTurn();
      const outer = subagent("outer");
      const inner = subagent("inner", { by: outer.agentId });
      emit(...outer.started, ...inner.started, ...inner.says("i1", "Nested."), inner.completed());
      emit(inner.returned("Nested."), ...outer.says("o1", "Found it."), outer.completed());
      emit(outer.returned("Found it."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      assert.deepEqual(rows(), [
        ["subagent", "completed", "Look up outer", "Find outer", "Found it."],
        ["assistant_message", "Done."],
      ]);
      const [, nested, reply, ...rest] = agentItems("outer");
      assert.deepInclude(nested, { title: "Look up inner", status: "completed" });
      assert.deepEqual(reply && rowOf(reply), ["assistant_message", "Found it."]);
      assert.deepEqual(rest, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.skipIf(IS_BRIDGE)("says a subagent can be stopped for as long as it runs", () =>
    Effect.gen(function* () {
      const { turn, emit, harness, say } = yield* openTurn();
      const a = subagent("a");
      emit(...a.started, ...a.says("a1", "Found it."), a.completed(), a.returned("Found it."));
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      const updates = harness.eventsOf("subagent.updated").map(({ subagent: next }) => next);
      assert.isNotEmpty(updates);
      for (const { status, canStop } of updates) {
        assert.strictEqual(canStop, status === "running" ? true : undefined);
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
