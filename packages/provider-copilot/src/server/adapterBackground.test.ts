import { assert, describe, it } from "@effect/vitest";
import type { RunId, ThreadId } from "@t3tools/contracts";
import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  IS_BRIDGE,
  openCopilot,
  settle,
  shellCompleted,
  stopsAtOnce,
  testLayer,
} from "./adapterFixture.ts";
import { fakeSdkEvent as event, sdkEvent } from "./fakeCopilotSdkClient.ts";

/** Second by second, as one jump runs only what was already waiting for the clock. */
const pass = (seconds: number) =>
  settle.pipe(
    Effect.andThen(TestClock.adjust("1 second")),
    Effect.andThen(settle),
    Effect.repeat({ times: seconds - 1 }),
  );

const openWithCommands = Effect.fnUntraced(function* (...ids: ReadonlyArray<string>) {
  const opened = yield* openCopilot({ onAbort: stopsAtOnce });
  const { fake, harness, thread, offers, begin, say } = opened;
  const turn = yield* begin("start them");
  fake.runShells(...ids);
  say("STARTED");
  const terminal = yield* turn.awaitTerminal();
  assert.strictEqual(terminal.status, "completed");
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
    turn,
    listed,
    isPending: harness.session.hasPendingBackgroundWork!,
    followUp,
    isCurrent,
    texts,
  };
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
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.include(fake.calls, "cancel-task:d");
      assert.isFalse(yield* isPending);

      const next = yield* begin("still there?");
      say("HERE", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.deepEqual(listed(), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // Whether Copilot reports the end of a command T3 Code cancelled is not known.
  for (const [name, reply] of [
    ["the end of its command", undefined],
    ["the end of its command and a reply to that", "STOPPED"],
  ] as const) {
    it.effect.skipIf(IS_BRIDGE)(`after Stop, ${name} touches no later turn`, () =>
      Effect.gen(function* () {
        const { fake, harness, thread, offers, begin, say } = yield* openCopilot({
          onAbort: stopsAtOnce,
        });
        const turn = yield* begin("start it");
        fake.runShells("a");
        yield* settle;
        yield* turn.interrupt({ requestRuntimeRestart: true });
        fake.emit(shellCompleted("a", "Build", 1));
        if (reply !== undefined) say(reply);
        yield* settle;
        assert.deepEqual(offers, []);

        const next = yield* thread.startTurn("still there?");
        yield* pass(10);
        assert.lengthOf(fake.sent, 2);
        fake.read(fake.sent[1]!.messageId);
        say("HERE", { idle: true });
        assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
        assert.strictEqual(harness.assistantText(next), "HERE");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  }
});

const shell = (toolCallId: string) => ({ kind: "shell", toolCallId, fullCommandText: toolCallId });

describe("GitHubCopilotAdapter replies Copilot starts by itself", () => {
  it.effect("holds what the reply asks until its turn, and drops what Copilot settled", () =>
    Effect.gen(function* () {
      const { fake, harness, ask, card, say, followUp, texts } = yield* openWithCommands("a");
      fake.runShells();
      fake.emit(shellCompleted("a"));
      const settled = ask(shell("settled"));
      const held = ask(shell("held"));
      fake.emit(event("permission.completed", { requestId: "request:settled" }));
      yield* settle;
      assert.deepEqual(harness.requests(), []);

      const turn = yield* followUp();
      const { requestId } = yield* card("held");
      yield* turn.respond({ requestId, decision: "accept" });
      assert.deepEqual(yield* Effect.promise(() => held), { kind: "approve-once" });
      assert.deepEqual(yield* Effect.promise(() => settled), { kind: "no-result" });
      say("DONE", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(texts(turn), ["DONE"]);
      assert.lengthOf(harness.requests(), 1);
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
      const turn = yield* thread.startTurn("BLUE");
      yield* settle;
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(fake.sent, 1);

      say("A DONE", { idle: true });
      const { messageId } = yield* fake.message(2);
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

  for (const [name, atOnce] of [
    ["just after", false],
    ["in the same moment", true],
  ] as const) {
    it.effect.skipIf(IS_BRIDGE && atOnce)(
      `shows the reply to a command that ends ${name} its turn failed`,
      () =>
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
  }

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
      assert.deepEqual(yield* Effect.promise(() => held), { kind: "reject" });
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

  it.effect.skipIf(IS_BRIDGE)("calls it a lost connection, not a fault of Copilot's answer", () =>
    Effect.gen(function* () {
      const { fake, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.disconnect();
      yield* noticeExit;
      assert.strictEqual((yield* turn.awaitTerminal()).failure?.class, "transport_error");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { name: "Copilot exited", isExit: true },
    { name: "Copilot lost the session it was running", isExit: false },
  ])("goes on with the same conversation in a new process after $name", ({ isExit }) =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openCopilot();
      const first = yield* begin("one");
      say("ONE", { idle: true });
      yield* first.awaitTerminal();
      const { nativeThreadRef } = thread.currentProviderThread();
      const turn = yield* begin("two");
      if (isExit) {
        fake.disconnect();
        yield* noticeExit;
      } else fake.emit(event("session.error", { errorType: "internal", message: LOST }));
      assert.strictEqual((yield* turn.awaitTerminal()).status, "failed");

      const next = yield* begin("three");
      say("THREE", { idle: true });
      assert.strictEqual((yield* next.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(next), "THREE");
      assert.strictEqual(fake.starts(), 2);
      assert.lengthOf(fake.sent, 3);
      assert.deepEqual(
        fake.calls.filter((call) => /^(create|resume):/.test(call)),
        ["create:copilot-session-1", "resume:copilot-session-1"],
      );
      assert.deepEqual(thread.currentProviderThread().nativeThreadRef, nativeThreadRef);
      assert.lengthOf(harness.terminals(), 3);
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

  it.effect.skipIf(IS_BRIDGE)("tells a session that is gone from one that did not open", () =>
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
