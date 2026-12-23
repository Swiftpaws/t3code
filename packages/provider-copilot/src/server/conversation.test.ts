import type { SessionEvent } from "@microsoft/copilot-sdk";
import { assert, it } from "@effect/vitest";

import {
  historyMessages,
  makeAutopilotSummary,
  makeReplyTracker,
  makeTodoScope,
  STEER_TURN_ID,
  turnBoundary,
} from "./conversation.ts";
import { fakeSdkEvent as event, sdkEvent, withEventId } from "./fakeCopilotSdkClient.ts";

const text = (messageId: string, deltaContent: string, more = {}) =>
  sdkEvent("assistant.message_delta", { messageId, deltaContent, ...more });
const thought = (reasoningId: string, deltaContent: string, more = {}) =>
  sdkEvent("assistant.reasoning_delta", { reasoningId, deltaContent, ...more });
const message = (messageId: string, content: string, more = {}) =>
  sdkEvent("assistant.message", { messageId, content, ...more });
const retry = (reason = "streaming_error") => event("assistant.turn_retry", { reason });
const abort = event("abort");

/** The rows a user is left with. */
const rows = (events: ReadonlyArray<SessionEvent>) => {
  const { observe } = makeReplyTracker();
  const shown = new Map<string, string>();
  for (const change of events.flatMap(observe)) {
    if (change.type === "withdraw") change.segments.forEach((segment) => shown.delete(segment));
    if (change.type !== "text") continue;
    const start = change.kind === "reasoning" ? "thought: " : "";
    shown.set(change.segment, (shown.get(change.segment) ?? start) + change.delta);
  }
  return [...shown.values()];
};

it("replaces what a retried message showed once its new output arrives", () => {
  const cut = [thought("r1", "Hm"), text("a", "Wr"), text("a", "ong"), retry()];
  const cases: ReadonlyArray<readonly [ReadonlyArray<SessionEvent>, ReadonlyArray<string>]> = [
    [cut, ["thought: Hm", "Wrong"]],
    [
      [...cut, thought("r2", "Oh"), text("b", "Ri"), text("b", "ght"), message("b", "Right")],
      ["thought: Oh", "Right"],
    ],
    // The new answer can come whole, or be a tool call alone.
    [[...cut, message("b", "Right")], ["Right"]],
    [[...cut, message("b", "")], []],
    [
      [
        ...cut,
        message("b", "Right", { reasoningText: "Oh" }),
        event("assistant.reasoning", { reasoningId: "r2", content: "Oh" }),
      ],
      ["thought: Oh", "Right"],
    ],
    [
      [...cut, abort, text("b", "Next")],
      ["thought: Hm", "Wrong", "Next"],
    ],
    // A message Copilot had finished stays.
    [
      [text("a", "Kept"), message("a", "Kept"), text("b", "Wrong"), retry(), text("c", "Right")],
      ["Kept", "Right"],
    ],
    // Copilot asks again for other reasons too, and goes on where it was.
    [[text("a", "On"), retry("other"), text("a", "ce"), message("a", "Once")], ["Once"]],
    [[retry("other"), message("a", "Late")], ["Late"]],
  ];
  for (const [events, expected] of cases) {
    assert.deepEqual(rows(events), expected);
  }
});

it("shows only the text Copilot keeps of a Fusion phase or a refused attempt", () => {
  const live = (shown: SessionEvent) => ({ ...shown, ephemeral: true }) as SessionEvent;
  const draft = { fusion: { fusionId: "f", phaseId: "draft" } };
  const kept = { fusion: { ...draft.fusion, commitId: "c" } };
  assert.deepEqual(
    rows([
      live(thought("r1", "Hm", draft)),
      live(text("m1", "Draft", draft)),
      live(message("m1", "Draft", draft)),
      event("assistant.reasoning", { reasoningId: "r2", content: "Sure", ...kept }),
      message("m2", "Final", kept),
      live(text("m3", "Live", kept)),
      message("m3", "Live", kept),
    ]),
    ["thought: Sure", "Final", "Live"],
  );

  const refuse = (discarded: object) => event("assistant.service_tier_wait", discarded);
  assert.deepEqual(
    rows([
      thought("r1", "One"),
      text("m1", "One"),
      // Two messages can stream back to back, and only the refused one goes.
      thought("r2", "Two"),
      text("m2", "Two"),
      refuse({ discardedMessageIds: ["m2"], discardedReasoningIds: ["r2"] }),
      message("m3", "Again"),
    ]),
    ["thought: One", "One", "Again"],
  );
  assert.deepEqual(rows([refuse({}), message("m1", "Late")]), ["Late"]);
});

it("keeps Autopilot's summary only when no reply says what it did", () => {
  const said = message("m", "Text.");
  const call = (name: string, query?: string, content = "") =>
    message("m", content, { toolRequests: [{ toolCallId: "t", name, arguments: { query } }] });
  const work = call("bash");
  const finish = call("task_complete");
  const nudge = event("user.message", { source: "autopilot" });
  const done = (success = true, agentId?: string) =>
    event("session.task_complete", { success, summary: "Did it." }, agentId);
  for (const [isShown, ...events] of [
    [true, finish, done()],
    [true, said, work, finish, done()],
    [true, said, nudge, work, finish, done()],
    [true, call("bash", undefined, "Progress."), finish, done()],
    [true, said, call("sql", "SELECT count(*) FROM todos"), finish, done()],
    [false, said, finish, done()],
    [false, said, call("sql", "UPDATE todos SET status = 'done'"), finish, done()],
    [false, said, nudge, finish, done()],
    [false, finish, done(), said],
    [false, finish, done(false)],
    [false, finish, done(), abort],
    [false, finish, done(true, "child")],
  ] as const) {
    const summary = makeAutopilotSummary();
    for (const next of [event("user.message"), ...events]) summary.observe(next);
    assert.strictEqual(summary.take(), isShown ? "Did it." : undefined, JSON.stringify(events));
  }
});

it("keeps a todo from before a rewind or fork only when a call still in the history wrote it", () => {
  const at = (time: string, next: SessionEvent) =>
    ({ ...next, timestamp: `2026-01-01T10:00:${time}Z` }) as SessionEvent;
  const call = (toolCallId: string, from: string, to: string, query: string) => [
    at(
      from,
      message("m", "", { toolRequests: [{ toolCallId, name: "sql", arguments: { query } }] }),
    ),
    at(to, event("tool.execution_complete", { toolCallId })),
  ];
  const todo = (id: string, second: string) => ({ id, createdAt: `2026-01-01 10:00:${second}` });
  const todos = [todo("kept", "02"), todo("old", "20"), todo("new", "50"), { id: "undated" }];
  const shown = (...calls: ReadonlyArray<ReadonlyArray<SessionEvent>>) =>
    todos
      .filter(makeTodoScope(calls.flat(), Date.parse("2026-01-01T10:00:40.500Z")).includes)
      .map(({ id }) => id);
  assert.deepEqual(
    shown(
      call("a", "01.900", "02.100", "INSERT INTO todos (id) SELECT lower(hex(randomblob(4)))"),
      // Reading the table in the same second says nothing about the row.
      call("b", "20.100", "20.200", "SELECT * FROM todos WHERE id = 'old'"),
    ),
    ["kept", "new", "undated"],
  );
  // A later turn took the discarded one up again.
  assert.deepEqual(
    shown(call("c", "39.000", "39.100", "UPDATE todos SET status = 'done' WHERE id = 'old'")),
    ["old", "new", "undated"],
  );
});

it("ends a turn at the next message the user started one with", () => {
  const sent = (id: string, data: object = {}, agentId?: string) =>
    withEventId(id, event("user.message", data, agentId));
  const history = [
    sent("first"),
    withEventId("first-end", event("assistant.turn_end")),
    sent("steer", { delivery: "steering" }),
    sent("late-steer", { delivery: "idle", clientTurnId: STEER_TURN_ID }),
    sent("agent", {}, "child"),
    sent("injected", { source: "schedule", parentAgentTaskId: "t" }),
    sent("autopilot", { isAutopilotContinuation: true }),
    sent("second", { delivery: "queued", source: "user", parentAgentTaskId: "t" }),
    withEventId("answer", message("m", "Done.")),
  ];
  assert.deepEqual(turnBoundary(history, "first"), { found: true, nextEventId: "second" });
  assert.deepEqual(turnBoundary(history, "second"), { found: true, nextEventId: undefined });
  // A reply no message asked for is found by the end of the turn before it.
  assert.deepEqual(turnBoundary(history, "first-end"), { found: true, nextEventId: "steer" });
  // Not the same as the last turn, which a rewind would then keep whole.
  assert.deepEqual(turnBoundary(history, "gone"), { found: false });
  assert.strictEqual(STEER_TURN_ID, "t3-code-steer");
});

it("reads the conversation back in the user's own words, without its agents", () => {
  const instructions = "<t3_code_instructions>\nrules\n</t3_code_instructions>\n\n";
  const runtime = "\n\n<runtime_info>\ninfo\n</runtime_info>";
  const sent = (content: string, agentId?: string) => event("user.message", { content }, agentId);
  assert.deepEqual(
    historyMessages([
      sent("one"),
      sent(`${instructions}two${runtime}`),
      sent(`${instructions}<user_request>\nthree\n</user_request>${runtime}`),
      sent(
        `<external_browser updated_at="now">page</external_browser>\n<external_a-b>c</external_a-b>\n\n${instructions}<user_request>\nfour\n</user_request>`,
      ),
      sent("task", "child"),
      message("child", "Child", { parentToolCallId: "t" }),
      event("assistant.reasoning", { reasoningId: "r", content: "Hm" }),
      message("tool", ""),
      message("m", "Done."),
    ]).map(({ role, isReasoning, text: shown }) => [isReasoning ? "thought" : role, shown]),
    [
      ["user", "one"],
      ["user", "two"],
      ["user", "three"],
      ["user", "four"],
      ["thought", "Hm"],
      ["assistant", "Done."],
    ],
  );
});
