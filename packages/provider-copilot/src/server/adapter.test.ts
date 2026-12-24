import type { Model, SessionEvent } from "@microsoft/copilot-sdk";
import { assert, describe, it } from "@effect/vitest";
import {
  type ChatAttachment,
  ChatAttachmentId,
  EnvironmentId,
  type ModelSelection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  INSTANCE_ID,
  MODEL,
  openCopilot,
  settle,
  stopsAtOnce,
  testLayer,
} from "./adapterFixture.ts";
import {
  type FakeSdkClientOptions,
  fakeSdkEvent as event,
  sdkEvent,
  withEventId,
} from "./fakeCopilotSdkClient.ts";

/** A picture and a text file the user attached, as the server stores them. */
const attach = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const host = yield* ProviderHost.ProviderHost;
  const image = {
    type: "image",
    id: ChatAttachmentId.make("shot"),
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 2,
  } satisfies ChatAttachment;
  const file = {
    type: "file",
    id: ChatAttachmentId.make("notes"),
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 2,
  } satisfies ChatAttachment;
  const paths = [image, file].map((attachment) => host.resolveAttachmentPath(attachment)!);
  for (const path of paths) yield* fileSystem.writeFileString(path, "hi");
  return { attachments: [image, file], paths };
});
/** The picture as Copilot gets it; a file is only named in the text. */
const IMAGE_BLOB = { type: "blob", data: "aGk=", mimeType: "image/png" } as const;

/** Copilot had no capacity, and asks its model again after a while. */
const TIER_WAIT = {
  attempt: 1,
  remainingBudgetSeconds: 60,
  retryAfterSeconds: 1,
  serviceTier: "priority",
  turnId: "0",
};

/** A prompt with T3 Code's fixed texts named instead of quoted. */
const outline = (prompt = "") =>
  prompt
    .replace(
      /<t3_code_instructions>\s*## T3 Code interaction mode: (\w+)[^<]*<\/t3_code_instructions>/,
      "[$1 mode]",
    )
    .replace(
      /<runtime_info>In case[^<]*? through the ([^<]*?) harness(?:, as ([\w-]+))?\.[^<]*<\/runtime_info>/,
      "[$1, $2]",
    );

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
      for (const text of ["$grilling again", "/plan again"]) {
        const declined = yield* turn.steer(text).pipe(Effect.flip);
        assert.strictEqual(declined._tag, "ProviderAdapterSteerDeclinedError");
      }
      listing.release();
      assert.lengthOf(fake.sent, 1);

      say("Built.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { again: "after an error", next: event("assistant.turn_retry", { reason: "streaming_error" }) },
    {
      again: "for want of capacity",
      next: sdkEvent("assistant.service_tier_wait", { ...TIER_WAIT, discardedMessageIds: ["a"] }),
    },
  ])("starts a reply over when Copilot asks its model again $again", ({ next }) =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.emit(event("assistant.message_delta", { messageId: "a", deltaContent: "Wrong" }));
      fake.emit(next);
      say("Right.", { idle: true });
      yield* turn.awaitTerminal();
      const replies = harness
        .turnItems()
        .flatMap((item) =>
          item.type === "assistant_message" && item.text !== "" ? [[item.text, item.status]] : [],
        );
      assert.deepEqual(replies, [["Right.", "completed"]]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("takes back a thought Copilot discards", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      const think = (reasoningId: string) =>
        fake.emit(
          sdkEvent("assistant.reasoning_delta", { reasoningId, deltaContent: reasoningId }),
        );
      think("wrong");
      fake.emit(
        sdkEvent("assistant.service_tier_wait", { ...TIER_WAIT, discardedReasoningIds: ["wrong"] }),
      );
      think("right");
      say("Done.", { idle: true });
      yield* turn.awaitTerminal();
      const thoughts = harness
        .turnItems()
        .flatMap((item) =>
          item.type === "reasoning" && item.text !== "" ? [[item.text, item.status]] : [],
        );
      assert.deepEqual(thoughts, [["right", "completed"]]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows Copilot's task list, and an MCP server that needs a sign-in", () =>
    Effect.gen(function* () {
      // Copilot loads its servers while the session opens, and names them again later.
      const loaded = (...names: ReadonlyArray<string>) =>
        event("session.mcp_servers_loaded", {
          servers: names.map((name) => ({ name, status: "needs-auth" })),
        });
      const { fake, harness, begin } = yield* openCopilot({
        onOpen: (copilot) => copilot.emit(loaded("tracker")),
      });
      yield* settle;
      const turn = yield* begin("go");
      const signIns = () =>
        harness
          .turnItems()
          .flatMap((item) => (item.type === "system_notice" ? [item.mcpSignIn] : []));
      assert.deepEqual(signIns(), [{ server: "tracker" }]);
      fake.setTodos([{ id: "t", title: "Read files", status: "in_progress" }]);
      fake.emit(event("session.todos_changed"));
      const { plan } = yield* harness.awaitEventOf("plan.updated");
      assert.deepEqual(
        plan.kind === "todo_list" && plan.steps.map(({ text, status }) => [text, status]),
        [["Read files", "running"]],
      );
      fake.emit(loaded("tracker", "wiki"));
      fake.emit(event("session.idle"));
      yield* turn.awaitTerminal();
      assert.deepEqual(signIns(), [{ server: "tracker" }, { server: "wiki" }]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("streams a reply and a command's output, and keeps it without a result", () =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      for (const [deltaContent, shown] of [
        ["Buil", "Buil"],
        ["ding", "Building"],
        [" it", "Building it"],
      ]) {
        fake.emit(event("assistant.message_delta", { messageId: "m", deltaContent }));
        yield* settle;
        yield* TestClock.adjust("1 second");
        yield* settle;
        assert.strictEqual(harness.assistantText(turn), shown);
      }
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

describe("GitHubCopilotAdapter prompts", () => {
  it.effect("tells Copilot its circumstances when they change, and only then", () =>
    Effect.gen(function* () {
      const { fake, begin, say, thread } = yield* openCopilot({
        models: [
          { id: MODEL, name: "Model A" } as Model,
          { id: "model-b", name: "Model B" } as Model,
        ],
      });
      const { attachments, paths } = yield* attach();
      const send = Effect.fnUntraced(function* (
        text: string,
        options?: AdapterHarness.StartTurnOptions,
      ) {
        const turn = yield* begin(text, options);
        say(`Answer to ${text}`, { idle: true });
        yield* turn.awaitTerminal();
        return outline(fake.sent.at(-1)?.prompt);
      });
      const note = (text: string) => [{ key: "note", text }];
      const plan = { interactionMode: "plan" } as const;
      const inMode = (mode: string, text: string) =>
        `[${mode} mode]\n\n<user_request>\n${text}\n</user_request>`;
      const files = `[Attached image "shot.png" is saved at: ${paths[0]}]\n\n[Attached file "notes.txt" is saved at: ${paths[1]}]`;

      // Copilot may have dropped the prompt of a turn that failed.
      const failing = yield* begin("lost", { appContext: note("A") });
      fake.emit(sdkEvent("session.error", { errorType: "query", message: "No model" }));
      yield* failing.awaitTerminal();

      assert.strictEqual(
        yield* send("one", { appContext: note("A"), attachments }),
        `<external_note>A</external_note>\n\n${inMode("Default", `one\n\n${files}`)}\n\n[GitHub Copilot, model-a]`,
      );
      assert.deepEqual(fake.sent.at(-1)?.attachments, [IMAGE_BLOB]);
      assert.strictEqual(yield* send("two", { appContext: note("A") }), "two");
      // A command has to come first in its message, so the news waits for the next one.
      assert.strictEqual(
        yield* send("/unknown three", { appContext: note("B") }),
        "/unknown three",
      );
      assert.strictEqual(
        yield* send("four", { appContext: note("B"), runtimePolicy: plan }),
        `<external_note>B</external_note>\n\n${inMode("Plan", "four")}`,
      );
      assert.strictEqual(yield* send("five", { runtimePolicy: plan }), "five");
      assert.strictEqual(
        yield* send("six", { modelSelection: { instanceId: INSTANCE_ID, model: "model-b" } }),
        `${inMode("Default", "six")}\n\n[GitHub Copilot, model-b]`,
      );

      const compacting = yield* thread.compact();
      yield* compacting.awaitTerminal();
      assert.strictEqual(
        yield* send("seven", { appContext: note("B") }),
        `<external_note>B</external_note>\n\n${inMode("Default", "seven")}\n\n[GitHub Copilot, model-a]`,
      );
      // Copilot also makes room by itself, in a long turn.
      fake.emit(event("session.compaction_complete", { success: true }));
      assert.strictEqual(
        yield* send("eight", { appContext: note("B") }),
        `<external_note>B</external_note>\n\n${inMode("Default", "eight")}\n\n[GitHub Copilot, model-a]`,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect.each([
    { text: "/usage", runs: ["invoke:usage:"], sent: [], reply: /^3 requests used$/ },
    // T3 Code has this itself, and Copilot would change the thread behind its back.
    { text: "/yolo", runs: [], sent: [], reply: /set to Supervised/ },
    { text: "/unknown thing", runs: [], sent: ["/unknown thing"], reply: /^Done\.$/ },
  ])("answers $text", ({ text, runs, sent, reply }) =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openCopilot({
        answer: "Done.",
        commands: [{ name: "usage", kind: "builtin", description: "" }],
      });
      fake.override.invokeCommand = async (name, input) => {
        fake.calls.push(`invoke:${name}:${input ?? ""}`);
        return { kind: "text", text: "3 requests used" };
      };
      const { terminal } = yield* thread.turn(text);
      assert.strictEqual(terminal.status, "completed");
      assert.deepEqual(
        fake.calls.filter((call) => call.startsWith("invoke:")),
        runs,
      );
      assert.deepEqual(
        fake.sent.map(({ prompt }) => prompt),
        sent,
      );
      assert.match(harness.assistantText(), reply);
      // Without this, rewinding to it would replace the session.
      assert.strictEqual(harness.providerTurns()[0]?.nativeTurnRef?.strength, "strong");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // After a provider switch the server puts the conversation so far in front of the user's words.
  it.effect("runs a picked skill also behind a conversation handed over", () =>
    Effect.gen(function* () {
      const { fake, thread } = yield* openCopilot({ answer: "Done." });
      const context = "Conversation so far: hello.\n\nUser message:\n";
      yield* thread.turn(`${context}$grilling the plan`, { inlineContextLength: context.length });
      assert.include(fake.calls, "invoke:grilling:the plan");
      assert.strictEqual(fake.sent[0]?.prompt, `${context.trim()}\n\nskill prompt`);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter settings", () => {
  const MODELS = [
    { id: MODEL, name: "Model A" } as Model,
    {
      id: "model-b",
      name: "Model B",
      supportedReasoningEfforts: ["low", "high"],
      defaultReasoningEffort: "low",
      supportedContextTiers: ["default", "long_context"],
    } as Model,
    { id: "model-c", name: "Model C", supportedReasoningEfforts: ["low", "high"] } as Model,
    { id: "auto", name: "Auto" } as Model,
  ];
  const tier = (id: string) => ({
    id,
    displayName: id,
    description: id,
    type: "fusion" as const,
    status: { enabled: true, pickerVisible: true },
  });
  const AUTO = {
    defaultTier: "balance",
    tiers: [tier("balance"), tier("max")],
  } as FakeSdkClientOptions["auto"];
  const select = (model: string, choices: Record<string, string> = {}): ModelSelection => ({
    instanceId: INSTANCE_ID,
    model,
    options: Object.entries(choices).map(([id, value]) => ({ id, value })),
  });

  it.effect("gives Copilot the model and options a message was sent with", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const { fake, thread } = yield* openCopilot({
        models: MODELS,
        auto: AUTO,
        onSend: ({ messageId }, copilot) => {
          seen.push({ contextTier: "default", ...fake.settings() });
          copilot.answer(messageId, "Done.");
        },
      });
      const plan = { interactionMode: "plan" } as const;
      const high = select("model-b", { reasoning_effort: "high" });
      const long = select("model-b", { reasoning_effort: "high", context_tier: "long_context" });
      yield* thread.turn("one", { modelSelection: high });
      const settled = fake.calls.length;
      yield* thread.turn("two", { modelSelection: high });
      assert.lengthOf(fake.calls, settled + 1);
      yield* thread.turn("three", { modelSelection: long });
      // As `/autopilot` leaves it.
      fake.setMode("autopilot");
      yield* thread.turn("four", { modelSelection: long, runtimePolicy: plan });
      yield* thread.turn("five", { modelSelection: high });
      yield* thread.turn("six", {
        modelSelection: select("model-c", { reasoning_effort: "high" }),
        runtimePolicy: { runtimeMode: "auto" },
      });
      assert.include(fake.calls, "permissions:assisted");
      const auto = select("auto", { auto_tier: "max" });
      yield* thread.turn("seven", { modelSelection: auto });

      const chosen = { modelId: "model-b", reasoningEffort: "high" };
      const last = { modelId: "auto", autoTier: "max", contextTier: "default", mode: "autopilot" };
      assert.deepEqual(seen, [
        { ...chosen, contextTier: "default", mode: "interactive" },
        { ...chosen, contextTier: "default", mode: "interactive" },
        { ...chosen, contextTier: "long_context", mode: "interactive" },
        { ...chosen, contextTier: "long_context", mode: "plan" },
        { ...chosen, contextTier: "default", mode: "autopilot" },
        { ...chosen, modelId: "model-c", contextTier: "default", mode: "autopilot" },
        last,
      ]);

      const refuse = Effect.fnUntraced(function* (options: AdapterHarness.StartTurnOptions) {
        const refused = yield* thread.startTurn("refused", options).pipe(Effect.flip);
        // Lets the server keep what it could not deliver for the next attempt.
        assert.isTrue(
          refused._tag === "ProviderAdapterTurnStartError" && refused.refusedBeforePrompt,
        );
        return makeProviderFailure({ cause: refused }).message;
      });
      // Only an error T3 Code knows by name shows its own text.
      assert.include(yield* refuse({ modelSelection: select("gone") }), "Choose another model");
      assert.lengthOf(fake.sent, 7);
      // Copilot has the model by then, and not the mode.
      fake.override.setMode = async () => {
        throw new Error("Request session.mode.set failed with message: busy");
      };
      yield* refuse({ modelSelection: high, runtimePolicy: plan });
      delete fake.override.setMode;
      yield* thread.turn("eight", { modelSelection: auto });
      assert.deepEqual(seen.at(-1), last);
      // A message refused in Plan does not keep the thread there.
      yield* thread.turn("nine", { modelSelection: auto, runtimePolicy: plan });
      yield* refuse({ modelSelection: select("gone") });
      yield* thread.turn("ten", { modelSelection: auto });
      assert.deepEqual(seen.at(-1), last);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("gives Copilot T3 Code's tools, the user's servers and the thread's folders", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread:with-tools");
      const secret = { name: "KEY", value: "k", sensitive: true };
      const program = (yield* Path.Path).parse(process.execPath);
      const PATH = { name: "PATH", value: program.dir, sensitive: false };
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment"),
        threadId,
        providerSessionId: "session",
        providerInstanceId: INSTANCE_ID,
        endpoint: "http://127.0.0.1/mcp",
        authorizationHeader: "Bearer t3",
        browserToolsAvailable: true,
        capabilities: new Set(["preview"]),
        tools: {
          servers: [
            {
              name: "remote",
              transport: { type: "http", url: "https://example.com/mcp", headers: [secret] },
            },
            {
              name: "local",
              transport: { type: "stdio", command: program.name, args: ["serve"], env: [PATH] },
            },
          ],
          disabledSkills: [],
          disabledAgentMcpServers: ["noisy"],
          fingerprint: "1",
        },
      });
      const { fake, environments } = yield* openCopilot({
        open: {
          threadId,
          runtimePolicy: {
            workspace: { folders: [], extraRoots: ["/shared"] },
            environment: { GH_TOKEN: Redacted.make("gh") },
          },
        },
      });
      const { mcp, filesystem, systemMessage, tools } = fake.sessionConfig();
      const { "t3-code": own, remote, local } = mcp?.servers ?? {};
      assert.deepInclude(own, {
        url: "http://127.0.0.1/mcp",
        headers: { Authorization: "Bearer t3", "t3-tool-exposure": "deferred" },
      });
      assert.deepInclude(remote, { url: "https://example.com/mcp", headers: { KEY: "k" } });
      // On Windows, Copilot starts a server only by its full path.
      const found = local !== undefined && "command" in local ? local.command : undefined;
      assert.strictEqual(found?.toLowerCase(), process.execPath.toLowerCase());
      assert.deepInclude(local, { args: ["serve"], env: { PATH: program.dir } });
      assert.deepEqual(mcp?.disabledServers, ["noisy"]);
      assert.deepEqual(filesystem?.additionalDirectories, ["/shared"]);
      assert.include(systemMessage?.content, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.include(systemMessage?.content, T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim());
      assert.isTrue(tools?.search?.enabled);
      assert.deepInclude(environments[0], { GH_TOKEN: "gh", T3CODE_THREAD_ID: threadId });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter events Copilot repeats or sends late", () => {
  it.effect("shows everything once when each event comes twice", () =>
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openCopilot();
      const turn = yield* thread.startTurn("go");
      const { messageId } = yield* fake.message(1);
      const tool = { toolCallId: "run", toolName: "bash", arguments: { command: "make" } };
      const reply = { messageId: "m1", content: "Built." };
      for (const next of [
        withEventId("user", sdkEvent("user.message", { messageId, content: "go" })),
        sdkEvent("tool.execution_start", tool),
        sdkEvent("tool.execution_complete", {
          toolCallId: "run",
          success: true,
          result: { content: "ok" },
        }),
      ]) {
        fake.emit(next);
        fake.emit(next);
      }
      fake.emit(sdkEvent("assistant.message_delta", { messageId: "m1", deltaContent: "Built." }));
      for (const next of [
        sdkEvent("assistant.message", reply),
        withEventId("end", event("assistant.turn_end")),
        sdkEvent("assistant.idle", {}),
        sdkEvent("session.idle", {}),
      ]) {
        fake.emit(next);
        fake.emit(next);
      }
      yield* turn.awaitTerminal();
      yield* settle;
      assert.deepEqual(
        harness.turnItems().map(({ type, status }) => [type, status]),
        [
          ["command_execution", "completed"],
          ["assistant_message", "completed"],
        ],
      );
      assert.strictEqual(harness.assistantText(), "Built.");
      assert.lengthOf(harness.terminals(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not let what is left of one turn touch the next", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openCopilot();
      const first = yield* begin("one");
      say("First.", { idle: true });
      yield* first.awaitTerminal();

      const second = yield* thread.startTurn("two");
      const { messageId } = yield* fake.message(2);
      // Copilot has not read the message yet, so none of this is about it.
      fake.runShells("server");
      fake.emit(sdkEvent("assistant.idle", {}));
      fake.emit(sdkEvent("session.idle", {}));
      fake.emit(
        event("session.error", {
          errorType: "query",
          message: "Too late",
          originatingMessageId: first.copilotMessageId,
        }),
      );
      yield* settle;
      assert.lengthOf(harness.terminals(), 1);
      fake.read(messageId);
      say("Second.", { idle: true });
      assert.strictEqual((yield* second.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(second), "Second.");
      assert.lengthOf(harness.turnItems(first), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes on after an error Copilot recovers from", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("one");
      const unsaved = event("session.error", { errorType: "persistence", message: "Disk is busy" });
      fake.emit({ ...unsaved, ephemeral: true } as SessionEvent);
      fake.emit(event("session.error", { errorType: "hook", message: "The hook failed" }));
      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(turn), "Done.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("shows no tool of a failed turn in the next one", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const first = yield* begin("one");
      const run = { toolCallId: "run", toolName: "bash", arguments: { command: "make" } };
      fake.emit(sdkEvent("tool.execution_start", run));
      fake.emit(sdkEvent("session.error", { errorType: "query", message: "No model" }));
      yield* first.awaitTerminal();
      const second = yield* begin("two");
      fake.emit(
        sdkEvent("tool.execution_complete", {
          toolCallId: "run",
          success: true,
          result: { content: "late" },
        }),
      );
      say("Second.", { idle: true });
      yield* second.awaitTerminal();
      assert.deepEqual(
        harness.turnItems(second).map(({ type }) => type),
        ["assistant_message"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter steering", () => {
  it.effect("joins the running turn, and is confirmed when Copilot reads it", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, begin, say } = yield* openCopilot();
      const { attachments, paths } = yield* attach();
      const turn = yield* begin("go");
      const providerTurnId = (yield* turn.awaitStarted()).id;
      const steer = yield* harness.session
        .steerTurn({
          threadId: thread.threadId,
          runId: turn.runId,
          providerThread: thread.currentProviderThread(),
          providerTurnId,
          message: AdapterHarness.turnMessage("pivot now", { attachments }),
          appContext: [{ key: "note", text: "News" }],
        })
        .pipe(Effect.forkChild);
      const { messageId, mode, prompt, attachments: sent } = yield* fake.message(2);
      assert.strictEqual(mode, "immediate");
      assert.isTrue(prompt.startsWith("<external_note>News</external_note>\n\npivot now\n\n"));
      for (const path of paths) assert.include(prompt, path);
      assert.deepEqual(sent, [IMAGE_BLOB]);
      fake.read(messageId, "steering");
      yield* Fiber.join(steer);
      say("Pivoted.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.lengthOf(harness.terminals(), 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("is answered in the same turn when Copilot reads it only after going idle", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      const steer = yield* turn.steer("also this").pipe(Effect.forkChild);
      const { messageId } = yield* fake.message(2);
      say("Done.", { idle: true });
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      fake.read(messageId, "steering");
      yield* Fiber.join(steer);
      // Read, so only its answer may end the turn now.
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(harness.terminals(), []);
      say("And that.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(turn), "Done.\nAnd that.");
      assert.lengthOf(fake.sent, 2);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("keeps its answer when another one follows it", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      yield* turn.steer("first").pipe(Effect.forkChild);
      const first = yield* fake.message(2);
      say("Done.", { idle: true });
      yield* settle;
      yield* TestClock.adjust("1 second");
      fake.read(first.messageId, "steering");
      yield* settle;
      yield* turn.steer("second").pipe(Effect.forkChild);
      const second = yield* fake.message(3);
      yield* settle;
      // The wait for the first one ends here, which says nothing about the second.
      yield* TestClock.adjust("5 seconds");
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      fake.read(second.messageId, "steering");
      say("Both.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(turn), "Done.\nBoth.");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("does not keep the turn open for a command when it is unread", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const turn = yield* begin("start the server");
      fake.runShells("server");
      yield* turn.steer("also this").pipe(Effect.exit, Effect.forkChild);
      yield* fake.message(2);
      yield* settle;
      say("Started.");
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      yield* TestClock.adjust("3 seconds");
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // The server queues a declined message, so Copilot must not have it as well.
  it.effect("is declined before Copilot has the prompt, and once its answer is complete", () =>
    Effect.gen(function* () {
      const { fake, harness, thread, say } = yield* openCopilot();
      const preparing = fake.hold("permissionMode");
      const sending = fake.hold("send");
      const starting = yield* thread.startTurn("go").pipe(Effect.forkChild);
      yield* Effect.promise(() => preparing.entered);
      const { id: providerTurnId } = (yield* harness.awaitEventOf("provider_turn.updated"))
        .providerTurn;
      const steer = (text: string) =>
        Effect.flip(
          harness.session.steerTurn({
            threadId: thread.threadId,
            runId: RunId.make("run:steered"),
            providerThread: thread.currentProviderThread(),
            providerTurnId,
            message: AdapterHarness.turnMessage(text),
          }),
        );
      assert.strictEqual((yield* steer("too early"))._tag, "ProviderAdapterSteerDeclinedError");
      preparing.release();
      yield* Effect.promise(() => sending.entered);
      assert.strictEqual((yield* steer("early"))._tag, "ProviderAdapterSteerDeclinedError");
      sending.release();
      const turn = yield* Fiber.join(starting);
      fake.read((yield* fake.message(1)).messageId);

      fake.runShells("server");
      yield* settle;
      const listing = fake.hold("tasks");
      say("Started.");
      yield* Effect.promise(() => listing.entered);
      assert.strictEqual((yield* steer("late"))._tag, "ProviderAdapterSteerDeclinedError");
      listing.release();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.lengthOf(fake.sent, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails when Copilot does not take it, and leaves the turn running", () =>
    Effect.gen(function* () {
      const { fake, begin, say } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.override.send = async () => {
        throw new Error("Request session.send failed with message: busy");
      };
      const failed = yield* Effect.flip(turn.steer("pivot now"));
      assert.strictEqual(failed._tag, "ProviderAdapterSteerRunError");
      say("Done.", { idle: true });
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("fails the turn when Copilot took it and cannot answer it", () =>
    Effect.gen(function* () {
      const { fake, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      const steer = yield* turn.steer("pivot now").pipe(Effect.forkChild);
      const { messageId } = yield* fake.message(2);
      fake.read(messageId, "steering");
      yield* Fiber.join(steer);
      const error = { errorType: "query", message: "No model", originatingMessageId: messageId };
      fake.emit(event("session.error", error));
      const { status, failure } = yield* turn.awaitTerminal();
      assert.deepEqual([status, failure?.message], ["failed", "No model"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("goes back to the server when its sender is gone, unless Copilot reads it", () =>
    Effect.gen(function* () {
      const { fake, harness, begin, say } = yield* openCopilot();
      const states = () => harness.eventsOf("steer.updated").map(({ status }) => status);
      const turn = yield* begin("go");
      const steer = yield* turn.steer("pivot now").pipe(Effect.forkChild);
      const { messageId } = yield* fake.message(2);
      yield* settle;
      yield* Fiber.interrupt(steer);
      yield* settle;
      assert.deepEqual(states(), ["pending"]);
      fake.read(messageId, "steering");
      say("Pivoted.", { idle: true });
      yield* turn.awaitTerminal();
      assert.deepEqual(states(), ["pending", "completed"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("is not sent once Stop has overtaken it", () =>
    Effect.gen(function* () {
      const { fake, begin } = yield* openCopilot({ onAbort: stopsAtOnce });
      const turn = yield* begin("go");
      const checking = fake.hold("permissionMode");
      const steer = yield* turn.steer("pivot now").pipe(Effect.flip, Effect.forkChild);
      yield* Effect.promise(() => checking.entered);
      yield* turn.interrupt({ requestRuntimeRestart: true });
      checking.release();
      yield* Fiber.join(steer);
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      assert.lengthOf(fake.sent, 1);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // The server sends one that failed or stays pending again, and one that was read never.
  it.effect.each([
    {
      name: "is confirmed also when Copilot reads it late, as after a long command",
      reads: true,
      ends: "well",
      outcome: ["Success", "completed"],
    },
    {
      name: "goes back to the server when Copilot never reads it",
      reads: false,
      ends: "well",
      outcome: ["Success", "pending"],
    },
    {
      name: "goes back to the server when Copilot never reads it and a command still runs",
      reads: false,
      ends: "over a command",
      outcome: ["Success", "pending"],
    },
    {
      name: "goes back to the server when the turn fails before Copilot reads it",
      reads: false,
      ends: "at once",
      outcome: ["Failure", undefined],
    },
  ])("$name", ({ reads, ends, outcome }) =>
    Effect.gen(function* () {
      const { fake, harness, begin, say, caughtUp } = yield* openCopilot();
      const turn = yield* begin("go");
      const steer = yield* turn.steer("pivot now").pipe(Effect.exit, Effect.forkChild);
      const { messageId } = yield* fake.message(2);
      yield* settle;
      if (ends === "at once") {
        fake.emit(event("session.error", { errorType: "query", message: "No model" }));
      } else {
        // Longer than the steer waits for Copilot to read it.
        yield* TestClock.adjust("5 seconds");
        if (reads) {
          // While a command runs, a turn ends as soon as Copilot has nothing more to say.
          fake.runShells("server");
          say("Working.");
          yield* caughtUp;
          fake.read(messageId, "steering");
        }
        if (ends === "over a command") fake.runShells("server");
        say("Done.", { idle: !reads && ends === "well" });
        yield* caughtUp;
        yield* TestClock.adjust("5 seconds");
      }
      yield* turn.awaitTerminal();
      const { _tag } = yield* Fiber.join(steer);
      assert.deepEqual([_tag, harness.eventsOf("steer.updated").at(-1)?.status], outcome);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("GitHubCopilotAdapter end of a turn", () => {
  const stopped = (reason: string) => (requestId: string) =>
    event("session.autopilot_stopped", { reason, requestId });

  it.effect.each([
    {
      when: "a hook or policy blocks the message",
      // Copilot never takes it up then.
      isRead: false,
      says: (originatingMessageId: string) =>
        event("session.warning", {
          warningType: "policy_blocked",
          message: "Blocked.",
          originatingMessageId,
        }),
      status: "failed",
    },
    { when: "Autopilot fails", isRead: true, says: stopped("error"), status: "failed" },
    {
      when: "Autopilot reaches its limit",
      isRead: true,
      says: stopped("cap_reached"),
      status: "failed",
    },
    { when: "Autopilot is stopped", isRead: true, says: stopped("aborted"), status: "cancelled" },
    {
      when: "Copilot breaks off by itself",
      isRead: true,
      says: () => event("session.idle", { aborted: true }),
      status: "cancelled",
    },
  ])("is $status when $when", ({ isRead, says, status }) =>
    Effect.gen(function* () {
      const { fake, thread } = yield* openCopilot();
      const turn = yield* thread.startTurn("go");
      const { messageId } = yield* fake.message(1);
      if (isRead) fake.read(messageId);
      fake.emit(says(messageId));
      yield* settle;
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual((yield* turn.awaitTerminal()).status, status);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("waits through a failed hook and Autopilot's pauses, and shows its summary", () =>
    Effect.gen(function* () {
      const { fake, harness, begin } = yield* openCopilot();
      const turn = yield* begin("go");
      fake.emit(event("session.error", { errorType: "hook", message: "exit 1" }));
      fake.setMode("autopilot");
      fake.runShells("server");
      fake.emit(event("assistant.idle"));
      fake.emit(event("session.idle", { mode: "autopilot" }));
      yield* settle;
      assert.deepEqual(harness.terminals(), []);
      fake.emit(sdkEvent("session.task_complete", { success: true, summary: "All built." }));
      fake.emit(stopped("task_complete")(turn.copilotMessageId));
      assert.strictEqual((yield* turn.awaitTerminal()).status, "completed");
      assert.strictEqual(harness.assistantText(turn), "All built.");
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
      fake.override.abortCompaction = async () => {
        fake.calls.push("abort-compaction");
        aborted.reject(
          new Error("Request session.history.compact failed with message: Compaction Cancelled"),
        );
      };
      const turn = yield* thread.compact();
      yield* Effect.promise(() => running.promise);
      yield* turn.interrupt();
      assert.strictEqual((yield* turn.awaitTerminal()).status, "interrupted");
      assert.include(fake.calls, "abort-compaction");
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

  it.effect("passes a tool's app, a sign-in and a Stop for one agent on to Copilot", () =>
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

      fake.override.mcpServerStatus = async () => "connected";
      const signIn = yield* harness.session.mcpSignIn!.start({ providerThread, server });
      assert.deepEqual(signIn, { authorizationUrl: null });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("ends with the session", () =>
    Effect.gen(function* () {
      const { fake } = yield* Effect.scoped(openCopilot());
      assert.deepEqual([fake.starts(), fake.stops()], [1, 1]);
    }).pipe(Effect.provide(testLayer)),
  );
});
