import { assert, describe, it } from "@effect/vitest";
import { ChatAttachmentId, type RunId, type ThreadId } from "@t3tools/contracts";
import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { openCopilot, settle, shellCompleted, stopsAtOnce, testLayer } from "./adapterFixture.ts";
import { fakeSdkEvent as event, sdkEvent } from "./fakeCopilotSdkClient.ts";

/** Second by second, as one jump runs only what was already waiting for the clock. */
const pass = (seconds: number) =>
  settle.pipe(
    Effect.andThen(TestClock.adjust("1 second")),
    Effect.andThen(settle),
    Effect.repeat({ times: seconds - 1 }),
  );

const openThread = Effect.fnUntraced(function* () {
  const opened = yield* openCopilot({ onAbort: stopsAtOnce });
  const { harness, thread, offers } = opened;
  const listed = () =>
    (thread.currentProviderThread().pendingBackgroundTasks ?? []).map(
      ({ description }) => description,
    );
  /** Starts the turn that shows a reply Copilot began by itself, the way the server does. */
  const followUp = (offer = offers.at(-1)) =>
    thread.startTurn("", {
      createdBy: "agent",
      creationSource: "provider",
      ...(offer?.messageId === undefined ? {} : { messageId: offer.messageId }),
    });
  /** Whether the server would still start a turn for this offer. */
  const isCurrent = (offer: (typeof offers)[number]) =>
    Effect.map(offer.dispatchIfCurrent!(Effect.void), Option.isSome);
  const texts = (shown: { readonly runId: RunId; readonly threadId: ThreadId }) =>
    harness
      .turnItems(shown)
      .toSorted((left, right) => left.ordinal - right.ordinal)
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []));
  return {
    ...opened,
    listed,
    isPending: harness.session.hasPendingBackgroundWork!,
    followUp,
    isCurrent,
    texts,
  };
});

const openWithCommands = Effect.fnUntraced(function* (...ids: ReadonlyArray<string>) {
  const opened = yield* openThread();
  const { fake, begin, say } = opened;
  const turn = yield* begin("start them");
  fake.runShells(...ids);
  say("STARTED");
  assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
  return { ...opened, turn };
});

describe("GitHubCopilotAdapter commands that outlive their turn", () => {
  it.effect("ends the turn with the commands listed, where a rewind can find it", () =>
    Effect.gen(function* () {
      const { harness, listed, isPending } = yield* openWithCommands("a", "b");
      assert.deepEqual(listed(), ["run a", "run b"]);
      assert.isTrue(yield* isPending);
      assert.strictEqual(harness.providerTurns()[0]?.nativeTurnRef?.nativeId, "end:STARTED");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends the turn although Copilot did not list them the first time", () =>
    Effect.gen(function* () {
      const { fake, begin, say, listed } = yield* openThread();
      const turn = yield* begin("start it");
      fake.runShells("a");
      yield* settle;
      fake.override.tasks = async () => {
        delete fake.override.tasks;
        throw new Error("Request session.tasks.list failed with message: busy");
      };
      say("STARTED");
      yield* pass(5);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(listed(), ["run a"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("offers the reply to an ended command as a turn, and keeps what still runs", () =>
    Effect.gen(function* () {
      const { fake, offers, listed, followUp } = yield* openWithCommands("a", "b", "c");
      fake.runShells("b", "c");
      fake.emit(shellCompleted("a"));
      fake.emit(event("session.error", { errorType: "query", message: "Rate limited" }));
      yield* settle;
      assert.deepEqual(
        offers.map(({ notification }) => notification?.summary),
        ['Command "Build" finished (exit 0)'],
      );
      const turn = yield* followUp();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");
      assert.deepEqual(listed(), ["run b", "run c"]);
      // The follow-up shows what Copilot said; nothing is sent for it.
      assert.lengthOf(fake.sent, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops the follow-up and the commands still running", () =>
    Effect.gen(function* () {
      const { fake, listed, isPending, followUp } = yield* openWithCommands("b", "c");
      fake.runShells("c");
      fake.emit(shellCompleted("b"));
      yield* settle;
      const turn = yield* followUp();
      const stop = yield* turn.interrupt().pipe(Effect.forkChild);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      yield* Fiber.join(stop);
      assert.include(fake.calls, "abort");
      assert.include(fake.calls, "cancel-task:c");
      assert.deepEqual(listed(), []);
      assert.isFalse(yield* isPending);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops a command between turns, and takes the next message", () =>
    Effect.gen(function* () {
      const { fake, turn, begin, say, listed, isPending } = yield* openWithCommands("d");
      // The server ends a stalled turn like this, and it can be too late.
      yield* turn.interrupt();
      assert.notInclude(fake.calls, "cancel-task:d");
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.include(fake.calls, "cancel-task:d");
      assert.isFalse(yield* isPending);
      yield* settle;
      assert.deepEqual(listed(), []);

      const next = yield* begin("still there?");
      say("HERE", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.deepEqual(listed(), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lists a detached one until it ends, which Copilot does not say", () =>
    Effect.gen(function* () {
      const { fake, thread, begin, say } = yield* openCopilot();
      const turn = yield* begin("start it");
      fake.runDetachedShell("server");
      say("STARTED", { idle: true });
      yield* turn.awaitTerminal();
      const listed = () =>
        thread.currentProviderThread().pendingBackgroundTasks?.map(({ taskId }) => taskId);
      assert.deepEqual(listed(), ["server"]);
      fake.override.tasks = async () => [];
      yield* pass(15);
      assert.deepEqual(listed(), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Whether Copilot reports the end of a command T3 Code cancelled is not known.
  it.effect.each([
    { name: "the end of its command", reply: undefined, isLate: false },
    { name: "the end of its command and a reply to that", reply: "STOPPED", isLate: false },
    {
      name: "the end of its command as the next message goes out",
      reply: undefined,
      isLate: true,
    },
  ])("after Stop, $name touches no later turn", ({ reply, isLate }) =>
    Effect.gen(function* () {
      const { fake, harness, thread, offers, begin, say } = yield* openCopilot({
        onAbort: stopsAtOnce,
      });
      const turn = yield* begin("start it");
      fake.runShells("a");
      yield* settle;
      yield* turn.interrupt({ requestRuntimeRestart: true });
      const end = () => fake.emit(shellCompleted("a", "Build", 1));
      if (isLate) {
        fake.override.permissionMode = async () => {
          delete fake.override.permissionMode;
          end();
          return "manual";
        };
      } else end();
      if (reply !== undefined) say(reply);
      yield* settle;
      assert.deepEqual(offers, []);

      const abort = isLate ? fake.hold("abort") : undefined;
      const next = yield* thread.startTurn("still there?");
      yield* settle;
      assert.lengthOf(fake.sent, isLate ? 1 : 2);
      abort?.release();
      yield* pass(10);
      assert.lengthOf(fake.sent, 2);
      // The second one ends what Copilot would say about the command.
      assert.lengthOf(
        fake.calls.filter((call) => call === "abort"),
        2,
      );
      fake.read(fake.sent[1]!.messageId);
      fake.runShells("b");
      say("HERE");
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(next), "HERE");
      // Stop was for the turn before: a reply to this one's command counts again.
      fake.runShells();
      fake.emit(shellCompleted("b"));
      yield* settle;
      assert.lengthOf(offers, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter work that ends after its turn", () => {
  // A run hears of nothing once it has stopped listening, and overwrites what goes past it before.
  it.effect("tells the run while that listens, and the thread after that", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openThread();
      const agent = { toolCallId: "agent", agentName: "explore", agentDisplayName: "Explore" };
      const input = { description: "Look", prompt: "Find", mode: "background" };
      const turn = yield* begin("look around");
      fake.emit(event("tool.execution_start", { ...agent, toolName: "task", arguments: input }));
      fake.emit(event("subagent.started", { ...agent, executionMode: "background" }));
      fake.emit(event("session.error", { errorType: "query", message: "Rate limited" }));
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");

      const scopes = Effect.fnUntraced(function* (change: () => void) {
        const start = harness.events().length;
        change();
        yield* settle;
        return harness
          .events()
          .slice(start)
          .flatMap((next) =>
            next.type === "subagent.updated" || next.type === "provider_thread.updated"
              ? [[next.type, next.sessionScoped === true]]
              : [],
          );
      });
      assert.deepEqual(yield* scopes(() => fake.emit(event("subagent.completed", agent))), [
        ["subagent.updated", false],
        ["provider_thread.updated", false],
      ]);
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, []);
      const usage = { currentTokens: 10, tokenLimit: 100, messagesLength: 1 };
      assert.deepEqual(yield* scopes(() => fake.emit(event("session.usage_info", usage))), [
        ["provider_thread.updated", true],
      ]);
      say("LATE");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

const shell = (toolCallId: string) => ({ kind: "shell", toolCallId, fullCommandText: toolCallId });

describe("GitHubCopilotAdapter replies Copilot starts by itself", () => {
  it.effect("holds what the reply asks until its turn, and drops what Copilot settled", () =>
    Effect.gen(function* () {
      const opened = yield* openWithCommands("a");
      const { fake, harness, ask, card, say, isPending, followUp, texts } = opened;
      fake.runShells();
      fake.emit(shellCompleted("a"));
      const settled = ask(shell("settled"));
      const held = ask(shell("held"));
      fake.emit(event("permission.completed", { requestId: "request:settled" }));
      yield* settle;
      assert.deepEqual(harness.requests(), []);
      // The server ends a session it takes for idle.
      assert.isTrue(yield* isPending);

      const turn = yield* followUp();
      const { requestId } = yield* card("held");
      yield* turn.respond({ requestId, decision: "accept" });
      assert.deepEqual(yield* Effect.promise(() => held), { kind: "approve-once" });
      assert.deepEqual(yield* Effect.promise(() => settled), { kind: "no-result" });
      say("DONE", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(turn), ["DONE"]);
      assert.lengthOf(harness.requests(), 1);
      // Without one, a rewind to this turn would replace the session.
      assert.strictEqual(harness.providerTurns().at(-1)?.nativeTurnRef?.nativeId, "end:DONE");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Copilot reads a message and a command's end together, and answers only the command.
  it.effect("sends a message typed meanwhile after the reply, in one turn", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, offers, say, followUp, isCurrent, texts } =
        yield* openWithCommands("a");
      fake.runShells();
      fake.emit(shellCompleted("a"));
      yield* settle;
      assert.lengthOf(offers, 1);
      // Another agent's message is a message too, and no report on the command.
      const turn = yield* thread.startTurn("BLUE", {
        createdBy: "agent",
        creationSource: "mcp",
        runtimePolicy: { interactionMode: "plan" },
      });
      yield* settle;
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(fake.sent, 1);

      say("A DONE", { idle: true });
      const { messageId } = yield* fake.message(2);
      assert.strictEqual(fake.settings().mode, "plan");
      fake.read(messageId);
      yield* settle;
      say("BLUE", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(turn), ["A DONE", "BLUE"]);

      // A rewind to this turn must not cut the message.
      const history = fake.historyOf("copilot-session-1").map(({ id }) => id);
      const named = harness.providerTurns().at(-1)?.nativeTurnRef?.nativeId;
      assert.isAtLeast(
        history.indexOf(named ?? ""),
        history.indexOf(`copilot-session-1:${messageId}:user`),
      );

      // The offer went stale. A turn the server had already queued for it shows nothing.
      assert.isFalse(yield* isCurrent(offers[0]!));
      const stale = yield* followUp(offers[0]);
      assert.strictEqual((yield* stale.awaitTerminal()).status, "completed");
      assert.deepEqual(harness.turnItems(stale), []);
      assert.lengthOf(fake.sent, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("gives each of two ended commands a turn of its own", () =>
    Effect.gen(function* () {
      const opened = yield* openWithCommands("a", "b", "c");
      const { fake, offers, say, listed, followUp, isCurrent, texts } = opened;
      fake.runShells("b", "c");
      fake.emit(shellCompleted("a", "A"));
      say("A DONE");
      fake.runShells("c");
      fake.emit(shellCompleted("b", "B"));
      say("B DONE");
      yield* settle;
      for (const [index, text] of ["A DONE", "B DONE"].entries()) {
        assert.lengthOf(offers, index + 1);
        assert.isTrue(yield* isCurrent(offers[index]!));
        const turn = yield* followUp();
        assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(texts(turn), [text]);
        yield* settle;
      }
      assert.deepEqual(
        offers.map(({ notification }) => notification?.summary),
        ['Command "A" finished (exit 0)', 'Command "B" finished (exit 0)'],
      );
      assert.deepEqual(listed(), ["run c"]);
      assert.lengthOf(fake.sent, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { name: "just after", atOnce: false },
    { name: "in the same moment", atOnce: true },
  ])("shows the reply to a command that ends $name its turn failed", ({ atOnce }) =>
    Effect.gen(function* () {
      const { fake, offers, begin, say, followUp, texts } = yield* openWithCommands("a", "b");
      const turn = yield* begin("go");
      fake.emit(event("session.error", { errorType: "query", message: "Rate limited" }));
      if (!atOnce) yield* turn.awaitTerminal();
      fake.runShells("b");
      fake.emit(shellCompleted("a"));
      say("A DONE");
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");
      yield* settle;
      assert.deepEqual(texts(turn), []);
      assert.lengthOf(offers, 1);
      const next = yield* followUp();
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(next), ["A DONE"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows the reply to a detached command that ended", () =>
    Effect.gen(function* () {
      const { fake, offers, begin, say, followUp, texts } = yield* openThread();
      const turn = yield* begin("start the server");
      fake.runDetachedShell("server");
      say("STARTED", { idle: true });
      yield* turn.awaitTerminal();
      fake.runShells();
      const kind = { type: "shell_detached_completed", shellId: "server", description: "Server" };
      fake.emit(event("system.notification", { content: "", kind }));
      yield* settle;
      // Copilot may as well keep it for the next message.
      assert.deepEqual(offers, []);
      fake.emit(event("assistant.turn_start"));
      say("IT DIED", { idle: true });
      yield* settle;
      assert.deepEqual(
        offers.map(({ notification }) => notification?.summary),
        ['Command "Server" finished'],
      );
      const next = yield* followUp();
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(next), ["IT DIED"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Copilot reads both together, and then answers only the command.
  it.effect("waits three seconds for the reply to a command that is gone", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, offers, say } = yield* openWithCommands("a");
      fake.runShells();
      const turn = yield* thread.startTurn("BLUE");
      yield* pass(2);
      assert.lengthOf(fake.sent, 1);
      yield* pass(1);
      fake.read((yield* fake.message(2)).messageId);
      fake.emit(shellCompleted("a"));
      say("A DONE", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(offers, []);
      assert.include(
        harness.turnItems(turn).map((item) => (item.type === "system_notice" ? item.title : "")),
        "A command finished as you sent this",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("sends a message although the turn before goes idle late", () =>
    Effect.gen(function* () {
      const { fake, thread, begin, say } = yield* openWithCommands("server");
      const failed = yield* begin("go");
      fake.emit(event("session.error", { errorType: "query", message: "Rate limited" }));
      yield* failed.awaitTerminal();
      const check = fake.hold("permissionMode");
      const turn = yield* thread.startTurn("again");
      yield* Effect.promise(() => check.entered);
      fake.emit(event("assistant.idle"));
      yield* settle;
      check.release();
      fake.read((yield* fake.message(3)).messageId);
      say("Done.");
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  describe("while a command of the turn runs", () => {
    it.effect.each([
      { name: "a skill", text: "/grilling", held: "invokeCommand", ran: "invoke:grilling:" },
      { name: "a compaction", text: "/compact", held: "compact", ran: "compact" },
    ] as const)("runs $name once when a command ends meanwhile", ({ text, held, ran }) =>
      Effect.gen(function* () {
        const { fake, thread, say, texts } = yield* openWithCommands("a");
        const running = fake.hold(held);
        const turn = yield* thread.startTurn(text);
        yield* Effect.promise(() => running.entered);
        fake.runShells();
        fake.emit(shellCompleted("a"));
        say("A DONE", { idle: true });
        yield* settle;
        running.release();
        if (held === "invokeCommand") {
          fake.read((yield* fake.message(2)).messageId);
          say("GRILLED", { idle: true });
        }
        assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
        assert.strictEqual(texts(turn)[0], "A DONE");
        yield* settle;
        assert.lengthOf(
          fake.calls.filter((call) => call === ran),
          1,
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  });

  it.effect("ends a reply that nobody will show before the next message", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, offers, ask, say } = yield* openWithCommands("a");
      fake.runShells();
      fake.emit(shellCompleted("a"));
      fake.emit(event("assistant.turn_start"));
      const held = ask(shell("held"));
      yield* settle;
      const abort = fake.hold("abort");
      yield* offers[0]!.onRunEndedWithoutStarting!();
      assert.deepEqual(yield* Effect.promise(() => held), { kind: "reject" });
      const turn = yield* thread.startTurn("next");
      yield* settle;
      assert.lengthOf(fake.sent, 1);
      abort.release();
      const { messageId } = yield* fake.message(2);
      fake.read(messageId);
      say("Next.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(turn), "Next.");
      assert.lengthOf(offers, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends Copilot's process when it does not stop such a reply", () =>
    Effect.gen(function* () {
      const { fake, thread, offers } = yield* openWithCommands("a");
      fake.runShells();
      fake.emit(shellCompleted("a"));
      fake.emit(event("assistant.turn_start"));
      yield* settle;
      fake.override.abort = async () => {
        throw new Error("Request session.abort failed with message: busy");
      };
      yield* offers[0]!.clearIfCurrent!();
      yield* settle;
      yield* thread.startTurn("next");
      yield* fake.message(2);
      assert.deepEqual([fake.starts(), fake.stops()], [2, 1]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("withdraws the offer on Stop", () =>
    Effect.gen(function* () {
      const { fake, turn, offers, ask, isCurrent, isPending } = yield* openWithCommands("a", "b");
      fake.runShells("b");
      fake.emit(shellCompleted("a"));
      const held = ask(shell("held"));
      yield* settle;
      assert.isTrue(yield* isCurrent(offers[0]!));
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.isFalse(yield* isCurrent(offers[0]!));
      assert.isFalse(yield* isPending);
      assert.include(fake.calls, "abort");
      assert.deepEqual(yield* Effect.promise(() => held), { kind: "reject" });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const usage = { currentTokens: 10, tokenLimit: 100, messagesLength: 2 };
  it.effect.each(["clearIfCurrent", "onRunEndedWithoutStarting"] as const)(
    "lets go of one the server cannot show (%s)",
    (told) =>
      Effect.gen(function* () {
        const opened = yield* openWithCommands("a");
        const { fake, offers, begin, say, isCurrent, isPending, texts } = opened;
        fake.runShells();
        fake.emit(shellCompleted("a"));
        say("A DONE", { idle: true });
        yield* settle;
        yield* offers[0]![told]!();
        assert.isFalse(yield* isCurrent(offers[0]!));
        assert.isFalse(yield* isPending);
        const next = yield* begin("next");
        say("NEXT", { idle: true });
        yield* next.awaitTerminal();
        assert.deepEqual(texts(next), ["NEXT"]);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    {
      text: "a message",
      what: "says something",
      says: [event("session.usage_info", usage)],
      reply: undefined,
    },
    {
      text: "/grilling",
      what: "says something",
      says: [event("session.usage_info", usage)],
      reply: undefined,
    },
    {
      text: "a message",
      what: "changes its list of commands",
      says: [event("session.background_tasks_changed")],
      reply: undefined,
    },
    {
      text: "a message",
      what: "is about to answer a command",
      says: undefined,
      reply: "A DONE",
    },
  ])("sends $text also when Copilot $what just then", ({ text, says, reply }) =>
    Effect.gen(function* () {
      const { fake, thread, say, texts } = yield* openWithCommands("a");
      fake.override.permissionMode = async () => {
        delete fake.override.permissionMode;
        // The command is gone from the list first; Copilot says that it ended a moment later.
        if (says === undefined) fake.runShells();
        else for (const next of says) fake.emit(next);
        return "manual";
      };
      const turn = yield* thread.startTurn(text);
      yield* settle;
      if (reply !== undefined) {
        assert.lengthOf(fake.sent, 1);
        fake.emit(shellCompleted("a"));
        yield* settle;
        assert.lengthOf(fake.sent, 1);
        say(reply, { idle: true });
      }
      yield* pass(5);
      assert.lengthOf(fake.sent, 2);
      fake.read(fake.sent[1]!.messageId);
      say("NEXT", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(turn), [...(reply === undefined ? [] : [reply]), "NEXT"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Copilot answers no command after that, and a turn for the reply would never end.
  it.effect("offers none once Autopilot has stopped", () =>
    Effect.gen(function* () {
      const { fake, harness, offers, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.runShells("a");
      const requestId = turn.copilotMessageId;
      fake.emit(sdkEvent("session.autopilot_stopped", { reason: "task_complete", requestId }));
      yield* turn.awaitTerminal();
      fake.runShells();
      fake.emit(shellCompleted("a"));
      yield* settle;
      assert.deepEqual(offers, []);
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

/** Long enough for the adapter to notice an exit without being told. */
const noticeExit = pass(30);
const LOST = "session event delivery failed: session not found: copilot-session-1";

describe("GitHubCopilotAdapter process exit", () => {
  it.effect("ends the turn with everything it had open, and the commands listed before", () =>
    Effect.gen(function* () {
      const opened = yield* openWithCommands("a");
      const { fake, harness, begin, ask, card, listed, isPending } = opened;
      const turn = yield* begin("go");
      const tool = (
        toolCallId: string,
        toolName: string,
        input: Record<string, string>,
        agentId?: string,
      ) =>
        fake.emit(
          sdkEvent("tool.execution_start", { toolCallId, toolName, arguments: input }, agentId),
        );
      tool("shell", "bash", { command: "sleep 60" });
      const agent = { toolCallId: "agent", agentName: "explore", agentDisplayName: "Explore" };
      tool("agent", "task", { description: "Look", prompt: "Find", agent_type: "explore" });
      fake.emit(sdkEvent("subagent.started", { ...agent, agentDescription: "Looks" }, "agent:1"));
      tool("agent-shell", "bash", { command: "sleep 90" }, "agent:1");
      const held = ask(shell("held"));
      yield* card("held");
      const stillOpen = () =>
        [...harness.turnItems(), ...harness.subagents(), ...harness.requests()].filter(
          ({ status }) => ["pending", "running", "waiting"].includes(status),
        );
      yield* pass(2);
      // The three tools, the agent, and the request with its card.
      assert.lengthOf(stillOpen(), 6);

      fake.disconnect();
      yield* noticeExit;
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");
      assert.lengthOf(harness.terminals(), 2);
      assert.deepEqual(stillOpen(), []);
      assert.notInclude((yield* Effect.promise(() => held)).kind, "approve");
      assert.deepEqual(listed(), []);
      assert.isFalse(yield* isPending);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("calls it a lost connection, not a fault of Copilot's answer", () =>
    Effect.gen(function* () {
      const { fake, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.disconnect();
      yield* noticeExit;
      assert.strictEqual((yield* turn.awaitTerminal()).failure?.class, "transport_error");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { name: "Copilot exited", loss: "exit" },
    { name: "Copilot lost the session it was running", loss: "event" },
    { name: "Copilot lost the session before it took the message", loss: "send" },
  ] as const)("goes on with the same conversation in a new process after $name", ({ loss }) =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openCopilot();
      const first = yield* begin("one");
      say("ONE", { idle: true });
      yield* first.awaitTerminal();
      const { nativeThreadRef } = thread.currentProviderThread();
      if (loss === "send") fake.override.send = () => Promise.reject(new Error(LOST));
      const turn = yield* loss === "send" ? thread.startTurn("two") : begin("two");
      if (loss === "exit") {
        fake.disconnect();
        yield* noticeExit;
      }
      if (loss === "event") {
        fake.emit(event("session.error", { errorType: "internal", message: LOST }));
      }
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");

      delete fake.override.send;
      const next = yield* begin("three");
      say("THREE", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(next), "THREE");
      assert.strictEqual(fake.starts(), 2);
      // One that only lost the session still runs.
      assert.strictEqual(fake.stops(), 1);
      assert.lengthOf(fake.sent, loss === "send" ? 2 : 3);
      assert.deepEqual(
        fake.calls.filter((call) => /^(create|resume):/.test(call)),
        ["create:copilot-session-1", "resume:copilot-session-1"],
      );
      assert.deepEqual(thread.currentProviderThread().nativeThreadRef, nativeThreadRef);
      assert.lengthOf(harness.terminals(), 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not start a turn when Copilot exits while an attachment is read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const reading = yield* Deferred.make<void>();
      const canRead = yield* Deferred.make<void>();
      const { fake, thread, begin, say } = yield* openCopilot().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (path) =>
            Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(canRead)),
              Effect.andThen(fileSystem.readFile(path)),
            ),
        }),
      );
      const image = {
        type: "image" as const,
        id: ChatAttachmentId.make("shot"),
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 2,
      };
      yield* fileSystem.writeFileString(host.resolveAttachmentPath(image)!, "hi");
      const first = yield* begin("one");
      // Work left running has the adapter look whether Copilot is still there.
      fake.runShells("server");
      say("ONE");
      yield* first.awaitTerminal();
      const starting = yield* thread
        .startTurn("two", { attachments: [image] })
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(reading);
      fake.disconnect();
      yield* noticeExit;
      yield* Deferred.succeed(canRead, undefined);
      const error = yield* Fiber.join(starting);
      assert.isTrue(error._tag === "ProviderAdapterTurnStartError" && error.refusedBeforePrompt);
      yield* begin("three");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails a message for a session Copilot no longer has, and starts a new one", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one");
      fake.disconnect();
      fake.forget("copilot-session-1");
      const error = yield* thread.startTurn("two").pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapterTurnStartError);
      assert.lengthOf(fake.sent, 1);

      const renewed = yield* harness.ensureThread({
        threadId: thread.threadId,
        existingProviderThread: thread.currentProviderThread(),
        forceNewNativeThread: true,
      });
      assert.strictEqual((yield* renewed.turn("two again")).terminal.status, "completed");
      assert.strictEqual(
        renewed.currentProviderThread().nativeThreadRef?.nativeId,
        "copilot-session-2",
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("opens a thread also when Copilot no longer has its session", () =>
    Effect.gen(function* () {
      const { thread } = yield* openCopilot({
        answer: "Done.",
        open: { initialNativeThreadId: "gone" },
      });
      assert.strictEqual((yield* thread.turn("one")).terminal.status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("tells a session that is gone from one that did not open", () =>
    Effect.gen(function* () {
      let opens = false;
      const { fake, thread } = yield* openCopilot({
        answer: "Done.",
        onResume: async () => {
          if (!opens) throw new Error("Request session.resume failed: out of memory");
        },
      });
      yield* thread.turn("one");
      fake.disconnect();
      const isLost = thread.startTurn("two").pipe(
        Effect.flip,
        Effect.map((error) => "nativeSessionLost" in error && error.nativeSessionLost === true),
      );
      assert.isFalse(yield* isLost);
      opens = true;
      fake.forget("copilot-session-1");
      assert.isTrue(yield* isLost);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("between turns ends the commands, and withdraws the reply to one", () =>
    Effect.gen(function* () {
      const { fake, offers, listed, isPending, isCurrent } = yield* openWithCommands("a", "b");
      fake.runShells("b");
      fake.emit(shellCompleted("a"));
      yield* settle;
      assert.isTrue(yield* isCurrent(offers[0]!));
      fake.disconnect();
      yield* noticeExit;
      assert.deepEqual(listed(), []);
      assert.isFalse(yield* isPending);
      assert.isFalse(yield* isCurrent(offers[0]!));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
