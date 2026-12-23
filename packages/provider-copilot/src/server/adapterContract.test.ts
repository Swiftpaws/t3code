import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CheckpointId,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import {
  type CopilotFixtureOptions,
  FORK_THREAD_ID,
  makeCopilotFixture,
  MODEL,
  openCopilot,
  settle,
  testLayer,
} from "./adapterFixture.ts";
import { GITHUB_COPILOT_PROVIDER } from "./capabilities.ts";
import { fakeSdkEvent, sdkEvent } from "./fakeCopilotSdkClient.ts";

/** Copilot answers each message as soon as it takes it. */
const makeAnswering = () => makeCopilotFixture({ answer: "Done." });

/** Copilot takes the message and leaves the turn open. */
const makeRunning = (options?: CopilotFixtureOptions) =>
  Effect.map(makeCopilotFixture(options), (fixture) => ({
    ...fixture,
    awaitTurnStarted: fixture.fake.message(1).pipe(Effect.andThen(settle)),
  }));

const makeFailing = (error: Record<string, unknown>) => () =>
  makeCopilotFixture({
    onSend: (_message, copilot) => copilot.emit(fakeSdkEvent("session.error", error)),
  });

AdapterContract.suite("GitHubCopilotAdapter", {
  driver: GITHUB_COPILOT_PROVIDER,
  defaultModel: MODEL,
  idle: makeAnswering,
  basicTurn: makeAnswering,
  multiTurn: makeAnswering,
  forkThread: makeAnswering,
  rollbackThread: makeAnswering,
  interruptTurn: () =>
    makeRunning({
      onAbort: (copilot) => {
        copilot.emit(fakeSdkEvent("assistant.idle", { aborted: true }));
        copilot.emit(fakeSdkEvent("session.idle", { aborted: true }));
      },
    }),
  runtimeRequest: Effect.fnUntraced(function* () {
    let answer: unknown;
    const fixture = yield* makeCopilotFixture({
      onSend: ({ messageId }, copilot) => {
        void Promise.resolve(
          copilot.sessionConfig().permissions!.onRequest!(
            { kind: "shell", toolCallId: "tool-1", fullCommandText: "make" } as PermissionRequest,
            { sessionId: "copilot-session-1", requestId: "request-1" },
          ),
        ).then((response) => {
          answer = response;
          copilot.answer(messageId, "Done.");
        });
      },
    });
    return {
      ...fixture,
      assertResponse: () => Effect.sync(() => assert.deepEqual(answer, { kind: "approve-once" })),
    };
  }),
  turnFailure: makeFailing({ errorType: "query", message: "The model is not available." }),
  usageLimitFailure: makeFailing({ errorType: "query", statusCode: 402, message: "No credits" }),
  transportCrashMidTurn: Effect.fnUntraced(function* () {
    const fixture = yield* makeRunning();
    return {
      ...fixture,
      triggerCrash: Effect.sync(() => fixture.fake.disconnect()).pipe(
        Effect.andThen(TestClock.adjust("10 seconds")),
      ),
    };
  }),
  hungOpen: Effect.fnUntraced(function* () {
    const hanging = yield* Deferred.make<void>();
    const { adapter } = yield* makeCopilotFixture({
      onCreate: () => {
        Deferred.doneUnsafe(hanging, Exit.void);
        return new Promise(() => undefined);
      },
    });
    return {
      adapter,
      awaitHanging: Deferred.await(hanging),
      timeoutAdvance: "60 seconds",
    };
  }),
  steerTurn: () =>
    makeRunning({
      onSend: ({ messageId, mode }, copilot) => {
        if (mode !== "immediate") return;
        copilot.read(messageId, "steering");
        copilot.answer("message-1", "Done.");
      },
    }),
});

/** An open thread whose turns are answered at once, with what a rewind needs to name one. */
const openThread = Effect.fnUntraced(function* () {
  const opened = yield* openCopilot({ answer: "Done." });
  const { fake, harness, thread } = opened;
  const turnOf = (runOrdinal: number) =>
    harness.providerTurns().find((turn) => turn.ordinal === runOrdinal)!;
  const rewindTo = (providerTurn: OrchestrationV2ProviderTurn) =>
    thread.rollback({
      type: "provider_turn",
      checkpointId: CheckpointId.make(`checkpoint:${providerTurn.id}`),
      appRunOrdinal: providerTurn.ordinal,
      providerTurn,
    });
  const since = <A>(run: Effect.Effect<A, ProviderAdapter.ProviderAdapterError>) =>
    Effect.suspend(() => {
      const start = fake.calls.length;
      return Effect.map(run, () =>
        fake.calls.slice(start).filter((call) => !call.startsWith("model:")),
      );
    });
  return { ...opened, turnOf, rewindTo, since };
});

const lastSent = (calls: ReadonlyArray<string>) =>
  calls.findLast((call) => call.startsWith("send:")) ?? "";

describe("GitHubCopilotAdapter rewind and fork", () => {
  it.effect("rewinds within the same Copilot session and tells it its circumstances again", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo, since } = yield* openThread();
      yield* thread.turn("one");
      assert.include(lastSent(fake.calls), "<runtime_info>");
      yield* thread.turn("two");
      assert.notInclude(lastSent(fake.calls), "<runtime_info>");
      const sessionId = "copilot-session-1";
      const second = fake.historyOf(sessionId).findLast(({ type }) => type === "user.message")!;

      const rewound = yield* since(rewindTo(turnOf(1)));
      assert.deepEqual(rewound, [`truncate:${second.id}`]);
      assert.strictEqual(thread.currentProviderThread().nativeThreadRef?.nativeId, sessionId);
      assert.notInclude(fake.historyOf(sessionId), second);
      const { messages } = yield* thread.readSnapshot();
      assert.deepEqual(
        messages.map(({ role }) => role),
        ["user", "assistant"],
      );

      const { terminal } = yield* thread.turn("again");
      assert.strictEqual(terminal.status, "completed");
      assert.include(lastSent(fake.calls), "<runtime_info>");
      // Rewound to where it already ends, nothing is cut.
      assert.deepEqual(yield* since(rewindTo(turnOf(3))), []);

      yield* thread.rollback();
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-2",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses to rewind while a command it cannot stop still runs", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.runShells("dev-server");
      fake.override.cancelTaskById = async () => false;
      const before = [...fake.historyOf("copilot-session-1")];
      for (const rollback of [rewindTo(turnOf(1)), thread.rollback()]) {
        const refused = yield* Effect.flip(rollback).pipe(Effect.forkChild);
        // Copilot gets a moment to end what it was asked to.
        yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 13 }));
        const error = yield* Fiber.join(refused);
        assert.isTrue(
          error._tag === "ProviderAdapterRollbackThreadError" && error.workStillRunning,
        );
      }
      assert.deepEqual(fake.historyOf("copilot-session-1"), before);
      assert.isFalse(fake.calls.some((call) => /^(create:.*2|truncate)/.test(call)));

      delete fake.override.cancelTaskById;
      yield* rewindTo(turnOf(1));
      assert.include(fake.calls, "cancel-task:dev-server");
      assert.isTrue(fake.calls.some((call) => call.startsWith("truncate:")));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rewinds the same session after Copilot has exited", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      fake.disconnect();
      yield* rewindTo(turnOf(1));
      assert.include(fake.calls, "resume:copilot-session-1");
      assert.isTrue(fake.calls.at(-1)?.startsWith("truncate:"));
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-1",
      );
      assert.strictEqual((yield* thread.turn("again")).terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a new session where the old one no longer has the turn", () =>
    Effect.gen(function* () {
      const { fake, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const { nativeTurnRef } = turnOf(1);
      yield* rewindTo({
        ...turnOf(1),
        nativeTurnRef: { ...nativeTurnRef!, nativeId: "compacted-away" },
      });
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-2",
      );
      yield* thread.turn("again");
      assert.include(lastSent(fake.calls), "<runtime_info>");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("forks at a turn, and rewinds either thread without touching the other", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, turnOf, rewindTo } = yield* openThread();
      yield* thread.turn("one");
      yield* thread.turn("two");
      const forkedThread = yield* thread.fork({
        targetThreadId: FORK_THREAD_ID,
        providerTurnId: turnOf(1).id,
      });
      assert.strictEqual(forkedThread.nativeThreadRef?.nativeId, "copilot-session-2");
      const texts = (sessionId: string) =>
        fake.historyOf(sessionId).filter(({ type }) => type === "user.message").length;
      assert.strictEqual(texts("copilot-session-2"), 1);

      const forked = yield* harness.ensureThread({
        threadId: FORK_THREAD_ID,
        existingProviderThread: forkedThread,
      });
      assert.strictEqual((yield* forked.turn("in the fork")).terminal.status, "completed");
      // The fork is the session Copilot has open now, so the source is opened again first.
      yield* rewindTo(turnOf(1));
      assert.strictEqual(
        thread.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-1",
      );
      assert.strictEqual(texts("copilot-session-1"), 1);
      assert.strictEqual(texts("copilot-session-2"), 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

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
      return [item.type, item.operation, item.fileName, item.diffStr?.match(/^[+-](?![+-]).*/gm)];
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
        sdkEvent("assistant.usage", {
          model: MODEL,
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 40,
        }),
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
        ["dynamic_tool", "Plan", undefined, undefined],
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
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Copilot's managed policy, or leaving its sandbox, takes the answer from T3 Code: a person decides.
  it.effect.each([
    { runtimeMode: "approval-required", mayApprove: true, copilot: "manual", asks: true },
    { runtimeMode: "auto", mayApprove: true, copilot: "assisted", asks: true },
    { runtimeMode: "full-access", mayApprove: true, copilot: "manual", asks: false },
    { runtimeMode: "full-access", mayApprove: false, copilot: "manual", asks: true },
    { runtimeMode: "full-access", mayApprove: true, copilot: "manual", asks: false, plan: true },
  ] as const)(
    "a write in $runtimeMode asks the user: $asks (T3 Code may approve: $mayApprove)",
    ({ runtimeMode, mayApprove, copilot, asks, ...row }) =>
      Effect.gen(function* () {
        let answer: string | undefined;
        const { fake, harness, thread } = yield* openCopilot({
          onSend: ({ messageId }, copilot) => {
            const write = { kind: "write", toolCallId: "tool-1", fileName: "/repo/a.ts" };
            void Promise.resolve(
              copilot.sessionConfig().permissions!.onRequest!(write as PermissionRequest, {
                sessionId: "copilot-session-1",
                requestId: "request-1",
                hostAutoApprovalAllowed: mayApprove,
              }),
            ).then((response) => {
              answer = response.kind;
              copilot.answer(messageId, "Done.");
            });
          },
          open: { runtimeMode, interactionMode: "plan" in row ? "plan" : "default" },
        });
        const turn = yield* thread.startTurn("one");
        if (asks) {
          const { id: requestId } = yield* turn.awaitRequest();
          yield* turn.respond({ requestId, decision: "decline" });
        }
        yield* turn.awaitTerminal();
        assert.strictEqual(answer, asks ? "reject" : "approve-once");
        assert.lengthOf(harness.requests(), asks ? 1 : 0);
        assert.strictEqual(fake.sessionConfig().permissions?.mode, copilot);
        assert.strictEqual(fake.calls.includes("mode:plan"), "plan" in row);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("puts Copilot's question to the user and returns the answer", () =>
    Effect.gen(function* () {
      let answer: unknown;
      const { harness, thread } = yield* openCopilot({
        onSend: ({ messageId }, copilot) => {
          void Promise.resolve(
            copilot.sessionConfig().interaction!.onUserInputRequest!(
              { question: "Which color?", choices: ["red", "blue"], allowFreeform: true },
              { sessionId: "copilot-session-1" },
            ),
          ).then((response) => {
            answer = response;
            copilot.answer(messageId, "Done.");
          });
        },
      });
      const turn = yield* thread.startTurn("one");
      const { id: requestId } = yield* turn.awaitRequest();
      yield* turn.respond({ requestId, answers: { answer: "blue" } });
      yield* turn.awaitTerminal();
      const asked = harness
        .turnItems()
        .flatMap((item) => (item.type === "user_input_request" ? item.questions : []));
      assert.deepEqual(
        asked.map(({ question, options }) => [question, options.map(({ label }) => label)]),
        [["Which color?", ["red", "blue"]]],
      );
      assert.deepEqual(answer, { answer: "blue", wasFreeform: false });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends the images of a message to Copilot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const image = {
        type: "image",
        id: ChatAttachmentId.make("shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 2,
      } as const;
      yield* fileSystem.writeFileString(host.resolveAttachmentPath(image)!, "hi");
      const { fake, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one", { attachments: [image] });
      assert.deepEqual(fake.sent[0]?.attachments, [
        { type: "blob", data: "aGk=", mimeType: "image/png" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
