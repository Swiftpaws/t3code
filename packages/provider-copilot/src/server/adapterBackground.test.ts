import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { openCopilot, settle, shellCompleted, testLayer } from "./adapterFixture.ts";
import { fakeSdkEvent as event } from "./fakeCopilotSdkClient.ts";

/** How the server starts the turn that shows a reply Copilot began by itself. */
const FOLLOW_UP = { createdBy: "agent", creationSource: "provider" } as const;

const openWithCommands = Effect.fnUntraced(function* (...ids: ReadonlyArray<string>) {
  const opened = yield* openCopilot({
    onAbort: (copilot) => {
      copilot.emit(event("assistant.idle", { aborted: true }));
      copilot.emit(event("session.idle", { aborted: true }));
    },
  });
  const { fake, harness, thread, begin, say } = opened;
  const turn = yield* begin("start them");
  fake.runShells(...ids);
  say("STARTED");
  const terminal = yield* turn.awaitTerminal();
  assert.strictEqual(terminal.status, "completed");
  const listed = () =>
    (thread.currentProviderThread().pendingBackgroundTasks ?? []).map(
      ({ description }) => description,
    );
  return { ...opened, turn, listed, isPending: harness.session.hasPendingBackgroundWork! };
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
      const { fake, thread, offers, listed } = yield* openWithCommands("a", "b", "c");
      fake.runShells("b", "c");
      fake.emit(shellCompleted("a"));
      fake.emit(event("session.error", { errorType: "query", message: "Rate limited" }));
      yield* settle;
      assert.deepEqual(
        offers.map(({ notification }) => notification?.summary),
        ['Command "Build" finished (exit 0)'],
      );
      const { terminal } = yield* thread.turn("", FOLLOW_UP);
      assert.strictEqual(terminal.status, "failed");
      assert.deepEqual(listed(), ["run b", "run c"]);
      // The follow-up shows what Copilot said; nothing is sent for it.
      assert.lengthOf(fake.sent, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops the follow-up and the commands still running", () =>
    Effect.gen(function* () {
      const { fake, thread, listed, isPending } = yield* openWithCommands("b", "c");
      fake.runShells("c");
      fake.emit(shellCompleted("b"));
      const followUp = yield* thread.startTurn("", FOLLOW_UP);
      const stop = yield* followUp.interrupt().pipe(Effect.forkChild);
      assert.strictEqual((yield* followUp.awaitTerminal()).status, "interrupted");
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
});
