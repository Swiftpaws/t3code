import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { openCopilot, settle, testLayer } from "./adapterFixture.ts";
import { fakeSdkEvent as event } from "./fakeCopilotSdkClient.ts";

describe("GitHubCopilotAdapter messages", () => {
  it.effect("runs a picked skill as its command, and never as a steer", () =>
    Effect.gen(function* () {
      const { fake, begin, say } = yield* openCopilot();
      assert.include(fake.sessionConfig().systemMessage?.content, "<pull_request_linking>");
      const turn = yield* begin("$grilling build it");
      assert.include(fake.calls, "invoke:grilling:build it");
      assert.strictEqual(fake.sent[0]?.prompt, "skill prompt");

      // The skills Copilot listed before still count while it lists them again.
      const listing = fake.hold("commands");
      fake.emit(event("commands.changed"));
      yield* Effect.promise(() => listing.entered);
      const declined = yield* turn.steer("$grilling again").pipe(Effect.flip);
      listing.release();
      assert.strictEqual(declined._tag, "ProviderAdapterSteerDeclinedError");
      assert.lengthOf(fake.sent, 1);

      say("Built.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("starts a reply over when Copilot retries it", () =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.emit(event("assistant.message_delta", { messageId: "a", deltaContent: "Wrong" }));
      fake.emit(event("assistant.turn_retry", { reason: "streaming_error" }));
      fake.emit(event("assistant.message_delta", { messageId: "b", deltaContent: "Right." }));
      fake.emit(event("assistant.message", { messageId: "b", content: "Right." }));
      fake.emit(event("session.idle"));
      yield* turn.awaitTerminal();
      const replies = harness
        .turnItems()
        .flatMap((item) =>
          item.type === "assistant_message" && item.text !== "" ? [[item.text, item.status]] : [],
        );
      assert.deepEqual(replies, [["Right.", "completed"]]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows Copilot's task list, and an MCP server that needs a sign-in", () =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.setTodos([{ id: "t", title: "Read files", status: "in_progress" }]);
      fake.emit(event("session.todos_changed"));
      const { plan } = yield* harness.awaitEventOf("plan.updated");
      assert.deepEqual(
        plan.kind === "todo_list" && plan.steps.map(({ text, status }) => [text, status]),
        [["Read files", "running"]],
      );
      fake.emit(
        event("session.mcp_servers_loaded", {
          servers: [{ name: "tracker", status: "needs-auth" }],
        }),
      );
      fake.emit(event("session.idle"));
      yield* turn.awaitTerminal();
      const notices = harness
        .turnItems()
        .flatMap((item) => (item.type === "system_notice" ? [item.mcpSignIn] : []));
      assert.deepEqual(notices, [{ server: "tracker" }]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("streams a command's output, and keeps it when the command leaves no result", () =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      const command = { toolCallId: "cmd-1" };
      fake.emit(
        event("tool.execution_start", {
          ...command,
          toolName: "bash",
          arguments: { command: "make" },
        }),
      );
      fake.emit(event("tool.shell_output", { ...command, text: "one\n" }));
      fake.emit(event("tool.shell_output", { ...command, text: "two" }));
      fake.emit(event("tool.execution_complete", { ...command, success: false }));
      fake.emit(event("session.idle"));
      yield* turn.awaitTerminal();
      const live = harness.eventsOf("command_output.delta").map(({ chunk }) => chunk);
      assert.strictEqual(live.join(""), "one\ntwo");
      const [row] = harness.turnItems().filter(({ type }) => type === "command_execution");
      assert.strictEqual(row?.type === "command_execution" && row.output, "one\ntwo");
      assert.strictEqual(row?.status, "failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter steering", () => {
  it.effect("joins the running turn, and is confirmed when Copilot reads it", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      yield* settle;
      const steer = yield* turn.steer("pivot now").pipe(Effect.forkChild);
      const { messageId, mode, prompt } = yield* fake.message(2);
      assert.deepEqual([mode, prompt], ["immediate", "pivot now"]);
      fake.read(messageId, "steering");
      yield* Fiber.join(steer);
      say("Pivoted.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.lengthOf(harness.terminals(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter compaction", () => {
  const compacted = (events: ReadonlyArray<{ readonly type: string }>) =>
    events.some(({ type }) => type === "compaction");

  it.effect("ends with Copilot's own answer, and stays a point to rewind to", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one");
      const turn = yield* thread.compact();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.isTrue(compacted(harness.turnItems(turn)));

      fake.override.compact = async () => {
        throw new Error("Request session.history.compact failed with message: Nothing to compact.");
      };
      const nothing = yield* thread.compact();
      assert.strictEqual((yield* nothing.awaitTerminal()).status, "completed");
      assert.isFalse(compacted(harness.turnItems(nothing)));

      // Without this, rewinding to one of them would replace the session.
      assert.deepEqual(
        harness.providerTurns().map(({ nativeTurnRef }) => nativeTurnRef?.strength),
        ["strong", "strong", "strong"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("stops when the user stops it", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one");
      const running = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<never>();
      fake.override.compact = () => {
        running.resolve();
        return aborted.promise;
      };
      fake.override.abortCompaction = async () =>
        aborted.reject(
          new Error("Request session.history.compact failed with message: Compaction Cancelled"),
        );
      const turn = yield* thread.compact();
      yield* Effect.promise(() => running.promise);
      yield* turn.interrupt();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      assert.isFalse(compacted(harness.turnItems(turn)));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter process", () => {
  it.effect("takes the next message with a new process when Copilot exited between turns", () =>
    Effect.gen(function* () {
      const { fake, thread } = yield* openCopilot({ answer: "Done." });
      yield* thread.turn("one");
      fake.disconnect();
      assert.strictEqual((yield* thread.turn("still there?")).terminal.status, "completed");
      assert.strictEqual(fake.starts(), 2);
      assert.include(fake.calls, "resume:copilot-session-1");
      assert.lengthOf(fake.sent, 2);

      fake.disconnect();
      yield* thread.resume();
      assert.strictEqual((yield* thread.turn("and now?")).terminal.status, "completed");
      assert.strictEqual(fake.starts(), 3);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("passes a tool's app, and a Stop for one agent, on to Copilot", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin } = yield* openCopilot();
      yield* begin("go");
      const providerThread = thread.currentProviderThread();
      const server = "weather";
      const apps = harness.session.mcpApps!;
      assert.deepEqual(yield* apps.listTools({ providerThread, server }), [
        { name: "weather:weather", inputSchema: { type: "object" } },
      ]);
      const called = yield* apps.callTool({
        providerThread,
        server,
        tool: "forecast",
        arguments: { city: "Berlin" },
      });
      assert.deepEqual(called, {
        content: [{ type: "text", text: 'weather:forecast:{"city":"Berlin"}' }],
      });
      const uri = "ui://weather/card";
      assert.deepEqual(yield* apps.readResource({ providerThread, server, uri }), {
        contents: [{ uri, text: "resource:weather" }],
      });

      yield* harness.session.stopSubagent!({ providerThread, nativeTaskId: "task-1" });
      assert.include(fake.calls, "cancel:task-1");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
