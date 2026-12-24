import type { PermissionHandler, PermissionRequest } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { openCopilot, settle, stopsAtOnce, testLayer } from "./adapterFixture.ts";
import { type FakeCopilotVoice, fakeSdkEvent as event } from "./fakeCopilotSdkClient.ts";

type Invocation = Partial<Parameters<PermissionHandler>[1]>;
type Interaction = NonNullable<ReturnType<FakeCopilotVoice["sessionConfig"]>["interaction"]>;

const shell = (toolCallId: string) => ({ kind: "shell", toolCallId, fullCommandText: toolCallId });

const shellRequest = (command: string) => ({
  kind: "shell" as const,
  fullCommandText: command,
  intention: "Run it",
  commands: [{ identifier: command, readOnly: false }],
  commandSegments: [{ identifier: command, fullCommandText: command }],
  possiblePaths: [],
  possibleUrls: [],
  hasWriteFileRedirection: false,
  canOfferSessionApproval: true,
});
const shellPrompt = (command: string): Invocation => ({
  promptRequest: {
    kind: "commands",
    fullCommandText: command,
    commandIdentifiers: [command],
    intention: "Run it",
    canOfferSessionApproval: true,
  },
});
const write = {
  kind: "write" as const,
  fileName: "/repo/a.ts",
  diff: "",
  intention: "Edit",
  canOfferSessionApproval: true,
};
const address = { kind: "url" as const, url: "https://example.com/a?b", intention: "Read it" };
const mcpTool = { kind: "mcp" as const, serverName: "tracker", toolTitle: "Create", args: {} };

interface RequestCase {
  readonly request: PermissionRequest;
  readonly invocation: Invocation;
  /** The rule Copilot gets for "Always allow", where that can be offered. */
  readonly always?: object;
}
const REQUESTS: Readonly<Record<string, RequestCase>> = {
  "read-only shell": {
    request: { ...shellRequest("ls"), readOnly: true },
    invocation: shellPrompt("ls"),
    always: { approval: { kind: "commands", commandIdentifiers: ["ls"] } },
  },
  shell: {
    request: shellRequest("make"),
    invocation: shellPrompt("make"),
    always: { approval: { kind: "commands", commandIdentifiers: ["make"] } },
  },
  write: {
    request: write,
    invocation: { promptRequest: write },
    always: { approval: { kind: "write" } },
  },
  "MCP tool": {
    // Copilot's own name for the tool is not the one its rule goes by.
    request: { ...mcpTool, toolName: "tracker-create", readOnly: false },
    invocation: { promptRequest: { ...mcpTool, toolName: "create" } },
    always: { approval: { kind: "mcp", serverName: "tracker", toolName: "create" } },
  },
  URL: {
    request: address,
    invocation: { promptRequest: address },
    always: { domain: "https://example.com" },
  },
  "managed policy": {
    request: { ...shellRequest("deploy"), managedApprovalRequired: true },
    invocation: { ...shellPrompt("deploy"), hostAutoApprovalAllowed: false },
  },
  "outside the sandbox": {
    request: { ...shellRequest("serve"), requestSandboxBypass: true },
    invocation: { ...shellPrompt("serve"), hostAutoApprovalAllowed: false },
  },
  // Copilot withholds the host's say here, but T3 Code must not depend on that.
  "outside the sandbox, left to T3 Code": {
    request: { ...shellRequest("serve"), requestSandboxBypass: true },
    invocation: shellPrompt("serve"),
  },
};
const EVERYTHING: ReadonlyArray<string> = Object.keys(REQUESTS);
const OUTSIDE = ["outside the sandbox", "outside the sandbox, left to T3 Code"];

const reviewed = (recommendation: "approve" | "requireApproval"): Invocation => ({
  assistedApprovalAssessment: { status: "completed", recommendation },
});

interface ModeCase {
  readonly thread: string;
  readonly runtimeMode: "approval-required" | "auto" | "full-access";
  /** What Copilot's own review says of every request. */
  readonly review?: Invocation;
  readonly refusesAssisted?: boolean;
  readonly isPlanning?: boolean;
  /** The requests a person decides. */
  readonly asks: ReadonlyArray<string>;
  /** How long "Always allow" says it lasts, where it is offered. */
  readonly lasts?: string;
}
const MODES: ReadonlyArray<ModeCase> = [
  {
    thread: "Supervised",
    runtimeMode: "approval-required",
    asks: EVERYTHING.filter((name) => name !== "read-only shell"),
    lasts: "this session",
  },
  {
    thread: "Full access",
    runtimeMode: "full-access",
    asks: ["managed policy", ...OUTSIDE],
  },
  {
    thread: "Full access in Plan mode",
    runtimeMode: "full-access",
    isPlanning: true,
    asks: ["managed policy", ...OUTSIDE],
  },
  {
    thread: "Assisted without a review",
    runtimeMode: "auto",
    asks: EVERYTHING,
    lasts: "this turn",
  },
  {
    thread: "Assisted, review wants a person",
    runtimeMode: "auto",
    review: reviewed("requireApproval"),
    asks: EVERYTHING,
    lasts: "this turn",
  },
  {
    thread: "Assisted, review failed",
    runtimeMode: "auto",
    review: { assistedApprovalAssessment: { status: "failed", reason: "timeout" } },
    asks: EVERYTHING,
    lasts: "this turn",
  },
  {
    // A CLI before 1.0.129 reports the verdict only.
    thread: "Assisted, review approves",
    runtimeMode: "auto",
    review: reviewed("approve"),
    asks: ["managed policy", ...OUTSIDE],
  },
  {
    thread: "Assisted, review may settle it",
    runtimeMode: "auto",
    review: { ...reviewed("approve"), canAcceptAssistedApproval: true },
    asks: OUTSIDE,
  },
  {
    // Copilot would keep the answer for the whole session, not for the turn.
    thread: "Assisted, which Copilot refused",
    runtimeMode: "auto",
    refusesAssisted: true,
    asks: EVERYTHING,
  },
];

describe("GitHubCopilotAdapter approvals", () => {
  it.effect.each(MODES)("asks a person exactly where one has to decide: $thread", (mode) =>
    Effect.gen(function* () {
      const { runtimeMode, isPlanning = false, refusesAssisted = false } = mode;
      const { fake, harness, begin, ask } = yield* openCopilot({
        onAbort: stopsAtOnce,
        refusesAssisted,
        open: { runtimeMode, interactionMode: isPlanning ? "plan" : "default" },
      });
      const turn = yield* begin("go");
      const permissions = runtimeMode === "auto" ? "assisted" : "manual";
      assert.strictEqual(fake.sessionConfig().permissions?.mode, permissions);
      assert.strictEqual(fake.calls.includes("mode:plan"), isPlanning);
      const seen = new Set<string>();
      const nextCard = harness
        .awaitEventOf(
          "turn_item.updated",
          ({ turnItem }) => turnItem.type === "approval_request" && !seen.has(turnItem.id),
        )
        .pipe(
          Effect.map(({ turnItem }) => {
            seen.add(turnItem.id);
            return turnItem.type === "approval_request" ? turnItem : undefined;
          }),
        );
      /** Copilot asks, the user answers if there is a card. */
      const put = Effect.fnUntraced(function* (
        name: string,
        decision: "accept" | "acceptForSession" | "decline" | "cancel",
      ) {
        const { request, invocation } = REQUESTS[name]!;
        const answer = ask(
          { ...request, toolCallId: `${name}:${decision}` },
          { ...mode.review, ...invocation },
        );
        const result = Effect.promise(() => answer);
        const card = yield* Effect.race(Effect.as(result, undefined), nextCard);
        if (card !== undefined) {
          yield* turn.respond({
            requestId: card.requestId,
            decision,
            ...(decision === "decline" ? { feedback: "use pnpm instead" } : {}),
          });
        }
        return { asked: card !== undefined, options: card?.options ?? [], result: yield* result };
      });

      for (const name of EVERYTHING) {
        const accepted = yield* put(name, "accept");
        assert.strictEqual(accepted.asked, mode.asks.includes(name), name);
        assert.deepEqual(accepted.result, { kind: "approve-once" }, name);
        if (!accepted.asked) continue;

        const rule = mode.lasts === undefined ? undefined : REQUESTS[name]!.always;
        assert.deepEqual(
          accepted.options.map(({ decision }) => decision),
          ["cancel", "decline", ...(rule ? ["acceptForSession" as const] : []), "accept"],
          name,
        );
        // Each asks again: an answer counts once, and what "Always allow" covers is up to Copilot.
        if (rule !== undefined) {
          const kept = yield* put(name, "acceptForSession");
          assert.isTrue(kept.asked, name);
          assert.deepEqual<unknown>(kept.result, { kind: "approve-for-session", ...rule }, name);
          const option = kept.options.find(({ decision }) => decision === "acceptForSession");
          assert.include(option?.label, mode.lasts, name);
        }
        const declined = yield* put(name, "decline");
        assert.isTrue(declined.asked, name);
        assert.deepEqual(declined.result, { kind: "reject", feedback: "use pnpm instead" }, name);
      }
      const cancelled = yield* put("outside the sandbox", "cancel");
      assert.deepEqual(cancelled.result, { kind: "reject" });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    {
      what: "question",
      asks: ({ onUserInputRequest }: Interaction) =>
        onUserInputRequest!(
          { question: "Which color?", choices: ["red", "blue"], allowFreeform: true },
          { sessionId: "copilot-session-1" },
        ),
      answers: { answer: "blue" },
      reply: { answer: "blue", wasFreeform: false },
    },
    {
      what: "form",
      asks: ({ onElicitationRequest }: Interaction) =>
        onElicitationRequest!({
          sessionId: "copilot-session-1",
          message: "Which color?",
          requestedSchema: {
            type: "object",
            properties: { color: { type: "string", enum: ["red", "blue"] } },
            required: ["color"],
          },
        }),
      answers: { color: "blue" },
      reply: { action: "accept", content: { color: "blue" } },
    },
  ])("puts Copilot's $what to the user and returns the answer", ({ asks, answers, reply }) =>
    Effect.gen(function* () {
      let answer: unknown;
      const { harness, thread } = yield* openCopilot({
        onSend: ({ messageId }, copilot) => {
          void Promise.resolve(asks(copilot.sessionConfig().interaction!)).then((response) => {
            answer = response;
            copilot.answer(messageId, "Done.");
          });
        },
      });
      const turn = yield* thread.startTurn("one");
      const { id: requestId } = yield* turn.awaitRequest();
      yield* turn.respond({ requestId, answers });
      yield* turn.awaitTerminal();
      const asked = harness
        .turnItems()
        .flatMap((item) => (item.type === "user_input_request" ? item.questions : []));
      assert.deepEqual(
        asked.map(({ question, options }) => [question, options.map(({ label }) => label)]),
        [["Which color?", ["red", "blue"]]],
      );
      assert.deepEqual(answer, reply);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("puts a subagent's request to the user, and carries on after a bare Decline", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, ask, card, say } = yield* openCopilot();
      const turn = yield* begin("go");
      const task = { toolCallId: "task-1" };
      const agent = { ...task, agentName: "explore", agentDisplayName: "Explore" };
      const command = { toolCallId: "rm x" };
      fake.emit(
        event("tool.execution_start", {
          ...task,
          toolName: "task",
          arguments: { description: "Look", prompt: "Find X", agent_type: "explore" },
        }),
      );
      fake.emit(event("subagent.started", { ...agent, agentDescription: "" }, "agent-1"));
      fake.emit(
        event(
          "tool.execution_start",
          { ...command, toolName: "bash", arguments: { command: "rm x" } },
          "agent-1",
        ),
      );
      const answer = ask(shell("rm x"));
      const { requestId, threadId } = yield* card("rm x");
      assert.strictEqual(threadId, thread.threadId);
      // Lets the user say why they decline.
      assert.deepInclude(harness.requests()[0]?.responseCapability, { supportsFeedback: true });
      yield* turn.respond({ requestId, decision: "decline" });
      const result = yield* Effect.promise(() => answer);
      // Without a reason Copilot ends the whole turn instead of carrying on.
      assert.isNotEmpty(result.kind === "reject" ? result.feedback : result.kind);
      assert.strictEqual(result.kind, "reject");
      assert.notInclude(fake.calls, "abort");

      fake.emit(event("tool.execution_complete", { ...command, success: false }, "agent-1"));
      fake.emit(event("subagent.completed", agent, "agent-1"));
      fake.emit(
        event("tool.execution_complete", { ...task, success: true, result: { content: "No X." } }),
      );
      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.subagents().map(({ status }) => status),
        ["completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("closes only the card Copilot settled itself", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask, card, say } = yield* openCopilot();
      const turn = yield* begin("go");
      const kept = ask(shell("kept"));
      const settled = ask(shell("settled"));
      const { requestId: keptId } = yield* card("kept");
      const { requestId: settledId } = yield* card("settled");
      fake.emit(event("permission.completed", { requestId: "request:settled" }));
      assert.deepEqual(yield* Effect.promise(() => settled), { kind: "no-result" });
      yield* harness.awaitEventOf(
        "runtime_request.updated",
        ({ runtimeRequest }) =>
          runtimeRequest.id === settledId && runtimeRequest.status === "cancelled",
      );
      yield* turn.respond({ requestId: settledId, decision: "decline" }).pipe(Effect.flip);
      yield* turn.respond({ requestId: keptId, decision: "accept" });
      assert.deepEqual(yield* Effect.promise(() => kept), { kind: "approve-once" });
      assert.notInclude(fake.calls, "abort");

      const form = fake.sessionConfig().interaction!.onElicitationRequest!({
        sessionId: "copilot-session-1",
        requestId: "form",
        message: "Name?",
        requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      });
      yield* turn.awaitRequest(({ kind }) => kind === "user_input");
      fake.emit(event("elicitation.completed", { requestId: "form" }));
      assert.deepEqual(yield* Effect.promise(async () => form), { action: "cancel" });

      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      // The answered one is the server's to close.
      const kinds = harness.requests().map(({ id, status }) => [id === keptId, status]);
      assert.deepEqual(kinds, [
        [true, "pending"],
        [false, "cancelled"],
        [false, "cancelled"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends the turn, its other cards and later messages on Cancel", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask, card } = yield* openCopilot();
      const turn = yield* begin("go");
      const answers = [ask(shell("first")), ask(shell("second"))];
      const { requestId } = yield* card("first");
      yield* card("second");
      yield* turn.respond({ requestId, decision: "cancel" });
      for (const answer of answers) {
        assert.deepEqual(yield* Effect.promise(() => answer), { kind: "reject" });
      }
      const late = yield* turn.steer("wait").pipe(Effect.flip);
      assert.strictEqual(late._tag, "ProviderAdapterSteerDeclinedError");
      yield* settle;
      // With only background agents left, this is the last event Copilot sends.
      fake.emit(event("assistant.idle", { aborted: true }));
      yield* settle;
      yield* TestClock.adjust("5 seconds");
      const terminal = yield* turn.awaitTerminal();
      assert.strictEqual(
        terminal.status === "interrupted" ? terminal.reason : terminal.status,
        "Stopped by user",
      );
      const open = harness
        .requests()
        .filter(({ id, status }) => id !== requestId && status === "pending");
      assert.deepEqual(open, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

const running = (toolCallId: string) =>
  event("tool.execution_start", {
    toolCallId,
    toolName: "bash",
    arguments: { command: toolCallId },
  });
const finished = (toolCallId: string) =>
  event("tool.execution_complete", {
    toolCallId,
    success: true,
    result: { content: "ok" },
    shellExecution: { exitCode: 0 },
  });
const USER_STOP = { requestRuntimeRestart: true };

/** Copilot takes a question that fails as declined. */
const isRefused = (question: () => Promise<unknown>) =>
  question().then(
    () => false,
    () => true,
  );

describe("GitHubCopilotAdapter Stop", () => {
  it.effect("shows nothing that arrives after Stop, and takes the next message", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say, caughtUp } = yield* openCopilot({
        onAbort: stopsAtOnce,
      });
      const turn = yield* begin("go");
      fake.emit(event("assistant.message_delta", { messageId: "m", deltaContent: "Working" }));
      fake.emit(running("make"));
      yield* settle;
      yield* turn.interrupt(USER_STOP);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      assert.deepEqual(
        harness.turnItems(turn).map(({ type, status }) => [type, status]),
        [
          ["assistant_message", "completed"],
          ["command_execution", "interrupted"],
        ],
      );

      const stoppedAt = harness.events().length;
      fake.emit(finished("make"));
      fake.emit(running("late"));
      fake.emit(event("session.error", { errorType: "query", message: "Aborted" }));
      say("Still here", { idle: true });
      yield* caughtUp;
      assert.deepEqual(
        harness
          .events()
          .slice(stoppedAt)
          .map(({ type }) => type)
          .filter((type) => type !== "provider_thread.updated"),
        [],
      );

      const next = yield* thread.startTurn("next");
      const { messageId } = yield* fake.message(2);
      // The stopped turn can go idle once more before Copilot reads the new message.
      stopsAtOnce(fake);
      yield* caughtUp;
      fake.read(messageId);
      say("Next.", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(next), "Next.");
      assert.lengthOf(harness.terminals(), 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("closes every open card and question, and gives Copilot an answer to each", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask, card } = yield* openCopilot({ onAbort: stopsAtOnce });
      const turn = yield* begin("go");
      const sessionId = "copilot-session-1";
      const { onUserInputRequest, onElicitationRequest } = fake.sessionConfig().interaction!;
      const approval = ask(shell("rm x"));
      yield* card("rm x");
      const question = isRefused(async () =>
        onUserInputRequest!({ question: "Which color?", choices: ["red"] }, { sessionId }),
      );
      yield* turn.awaitRequest(({ kind }) => kind === "user_input");
      const form = Promise.resolve(
        onElicitationRequest!({
          sessionId,
          message: "Name?",
          requestedSchema: { type: "object", properties: { name: { type: "string" } } },
        }),
      );
      yield* harness.awaitEventOf(
        "turn_item.updated",
        ({ turnItem }) =>
          turnItem.type === "user_input_request" && turnItem.questions[0]?.id === "name",
      );
      const stop = yield* Effect.all([turn.interrupt(USER_STOP), turn.interrupt(USER_STOP)], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);

      assert.deepEqual(yield* Effect.promise(() => approval), { kind: "reject" });
      assert.isTrue(yield* Effect.promise(() => question));
      assert.notStrictEqual((yield* Effect.promise(() => form)).action, "accept");
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      yield* Fiber.join(stop);
      assert.deepEqual(
        harness.requests().map(({ status }) => status),
        ["cancelled", "cancelled", "cancelled"],
      );
      assert.deepEqual(
        harness.turnItems().map(({ status }) => status),
        ["cancelled", "cancelled", "cancelled"],
      );
      // A second one could reach Copilot late and end the next turn.
      assert.lengthOf(
        fake.calls.filter((call) => call === "abort"),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("asks nothing and ends the commands while Copilot takes its time to stop", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, ask } = yield* openCopilot({ onAbort: stopsAtOnce });
      const turn = yield* begin("go");
      fake.runShells("dev-server");
      fake.runForegroundShell("build");
      yield* settle;
      const abort = fake.hold("abort");
      const stop = yield* turn.interrupt(USER_STOP).pipe(Effect.forkChild);
      yield* Effect.promise(() => abort.entered);

      const readOnly = { ...shellRequest("ls"), toolCallId: "ls", readOnly: true };
      assert.deepEqual(yield* Effect.promise(() => ask(readOnly)), { kind: "reject" });
      const question = isRefused(async () =>
        fake.sessionConfig().interaction!.onUserInputRequest!(
          { question: "Which color?" },
          { sessionId: "copilot-session-1" },
        ),
      );
      assert.isTrue(yield* Effect.promise(() => question));
      assert.deepEqual(harness.requests(), []);
      yield* TestClock.adjust("3 seconds");
      yield* settle;
      assert.include(fake.calls, "cancel-task:dev-server");
      assert.include(fake.calls, "cancel-task:build");
      assert.deepEqual(harness.terminals(), []);

      abort.release();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      yield* Fiber.join(stop);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps the last words of a stopped turn out of the next one", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openCopilot({ onAbort: stopsAtOnce });
      const turn = yield* begin("go");
      yield* turn.interrupt(USER_STOP);
      // As when the server has a queued message to send at once.
      const next = yield* thread.startTurn("next");
      const { messageId } = yield* fake.message(2);
      fake.emit(event("assistant.message_delta", { messageId: "m", deltaContent: "Still here" }));
      fake.emit(event("assistant.message", { messageId: "m", content: "Still here" }));
      fake.read(messageId);
      say("Next.", { idle: true });
      yield* next.awaitTerminal();
      assert.strictEqual(harness.assistantText(next), "Next.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // The server offers Force stop on this error, and only then.
  it.effect.each([
    { name: "goes on after the abort", answersAbort: true },
    { name: "never answers the abort", answersAbort: false },
  ])("says so when Copilot $name", ({ answersAbort }) =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      if (!answersAbort) fake.hold("abort");
      const stop = yield* turn.interrupt(USER_STOP).pipe(Effect.flip, Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("1 second").pipe(Effect.repeat({ times: 14 }));
      const error = yield* Fiber.join(stop);
      assert.strictEqual(error._tag, "ProviderAdapterInterruptTimeoutError");
      assert.deepEqual(harness.terminals(), []);
      stopsAtOnce(fake);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  describe("while Copilot does not answer", () => {
    it.effect.each([
      { name: "the message", text: "go", held: "send" },
      { name: "a slash command", text: "/grilling", held: "invokeCommand" },
      { name: "a compaction", text: "/compact", held: "compact" },
    ] as const)("ends the turn, and takes the next one in a new process: $name", ({ text, held }) =>
      Effect.gen(function* () {
        const { fake, harness, thread, begin, say } = yield* openCopilot({ onAbort: stopsAtOnce });
        const answer = fake.hold(held);
        const turn = yield* thread.startTurn(text);
        yield* Effect.promise(() => answer.entered);
        const stop = yield* turn.interrupt(USER_STOP).pipe(Effect.forkChild);
        yield* settle;
        yield* TestClock.adjust("1 second").pipe(
          Effect.andThen(settle),
          Effect.repeat({ times: 8 }),
        );
        yield* Fiber.join(stop);
        assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");

        const sent = fake.sent.length;
        const next = yield* begin("next");
        assert.strictEqual(fake.starts(), 2);
        // Copilot gets round to it at last.
        answer.release();
        yield* settle;
        assert.isAtLeast(fake.sent.length, sent + 1);
        say("Next.", { idle: true });
        assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
        assert.strictEqual(harness.assistantText(next), "Next.");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  it.effect("ends a turn whose reply had already stopped", () =>
    Effect.gen(function* () {
      const { fake, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      // Copilot stopped by itself, and has nothing to add when it is told to.
      stopsAtOnce(fake);
      yield* settle;
      const stop = yield* turn.interrupt(USER_STOP).pipe(Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      yield* Fiber.join(stop);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { name: "a message stopped while it was prepared", text: "go", held: "permissionMode" },
    {
      name: "a skill stopped before Copilot gave its prompt",
      text: "/grilling",
      held: "invokeCommand",
    },
  ] as const)("does not send $name", ({ text, held }) =>
    Effect.gen(function* () {
      // Copilot has nothing to stop, so it says nothing either.
      const { fake, harness, thread, begin, say } = yield* openCopilot();
      const abort = fake.hold("abort");
      const check = fake.hold(held);
      const starting = yield* thread.startTurn(text).pipe(Effect.forkChild);
      yield* Effect.promise(() => check.entered);
      const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
      const stop = yield* harness.session
        .interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: providerTurn.id,
          ...USER_STOP,
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => abort.entered);
      check.release();
      yield* settle;
      abort.release();
      yield* Fiber.join(stop);
      yield* Fiber.await(starting);
      const terminal = yield* harness.awaitEventOf("turn.terminal");
      assert.strictEqual(terminal.status, "interrupted");
      // The server then sends it along with the next message.
      assert.isTrue(terminal.promptDropped);
      assert.lengthOf(fake.sent, 0);

      const next = yield* begin("next");
      // Copilot has not been told yet how T3 Code works.
      assert.include(fake.sent[0]?.prompt, "<t3_code_instructions>");
      say("Next.", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends a turn whose start was given up as it began", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const publishing = yield* Deferred.make<void>();
      const canPublish = yield* Deferred.make<void>();
      const { harness, thread, begin, say } = yield* openCopilot({
        onAbort: stopsAtOnce,
        // Showing the sign-in is the last step before the message goes out.
        onOpen: (copilot) =>
          copilot.emit(
            event("session.mcp_servers_loaded", {
              servers: [{ name: "tracker", status: "needs-auth" }],
            }),
          ),
      }).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          settings: {
            ...host.settings,
            get: Deferred.succeed(publishing, undefined).pipe(
              Effect.andThen(Deferred.await(canPublish)),
              Effect.andThen(host.settings.get),
            ),
          },
        }),
      );
      yield* settle;
      const starting = yield* thread.startTurn("go").pipe(Effect.forkChild);
      yield* Deferred.await(publishing);
      yield* Fiber.interrupt(starting);
      yield* Deferred.succeed(canPublish, undefined);
      yield* settle;
      yield* TestClock.adjust("1 second");
      yield* settle;
      assert.deepEqual(
        harness.terminals().map(({ status }) => status),
        ["interrupted"],
      );
      const next = yield* begin("next");
      say("Next.", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([{ kind: "message" }, { kind: "steer" }] as const)(
    "stops a $kind on its way only once Copilot has it",
    ({ kind }) =>
      Effect.gen(function* () {
        const { fake, harness, thread, begin } = yield* openCopilot({ onAbort: stopsAtOnce });
        const running = kind === "steer" ? yield* begin("go") : undefined;
        const sending = fake.hold("send");
        const delivery = yield* (
          running === undefined
            ? Effect.exit(thread.startTurn("go"))
            : Effect.exit(running.steer("pivot"))
        ).pipe(Effect.forkChild);
        yield* Effect.promise(() => sending.entered);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        const stop = yield* harness.session
          .interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
            ...USER_STOP,
          })
          .pipe(Effect.forkChild);
        yield* settle;
        assert.notInclude(fake.calls, "abort");
        sending.release();
        yield* Fiber.join(stop);
        yield* Fiber.join(delivery);
        assert.include(fake.calls, "abort");
        assert.strictEqual((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends a turn stopped just as Copilot had finished", () =>
    Effect.gen(function* () {
      // Copilot has nothing left to stop, so it says nothing.
      const { fake, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.runShells("server");
      yield* settle;
      const listing = fake.hold("tasks");
      say("Done.");
      yield* Effect.promise(() => listing.entered);
      const stop = yield* turn.interrupt(USER_STOP).pipe(Effect.forkChild);
      yield* settle;
      yield* TestClock.adjust("1 second");
      yield* settle;
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      yield* Fiber.join(stop);

      // The list Copilot never came back with holds nothing up.
      const next = yield* begin("next");
      say("Next.", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
