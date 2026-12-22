import { assert, it } from "@effect/vitest";

import { gitHubCopilotUsageFormat } from "./usage.ts";

const parseLines = (lines: ReadonlyArray<unknown>) => {
  const state = gitHubCopilotUsageFormat.state!.initial();
  return lines.flatMap((entry) => gitHubCopilotUsageFormat.parseLine(JSON.stringify(entry), state));
};

it("parses per-call session.usage_record without double counting shutdown totals", () => {
  const records = parseLines([
    {
      type: "session.start",
      timestamp: "2026-12-01T08:00:00.000Z",
      data: { sessionId: "sess-1" },
    },
    {
      type: "session.usage_record",
      id: "u1",
      timestamp: "2026-12-01T08:01:00.000Z",
      data: {
        usage: {
          model: "gpt-6.1-sol",
          responseModel: "gpt-6.1-sol",
          inputTokens: 1000,
          cacheReadTokens: 600,
          cacheWriteTokens: 150,
          outputTokens: 80,
          reasoningTokens: 20,
          copilotUsage: { totalNanoAiu: 1_500_000_000 },
        },
      },
    },
    {
      type: "session.shutdown",
      id: "s1",
      timestamp: "2026-12-01T08:02:00.000Z",
      data: {
        modelMetrics: {
          "gpt-6.1-sol": {
            requests: { count: 1 },
            usage: {
              inputTokens: 1000,
              cacheReadTokens: 600,
              cacheWriteTokens: 150,
              outputTokens: 80,
            },
          },
        },
      },
    },
  ]);

  assert.strictEqual(records.length, 1);
  assert.strictEqual(records[0]?.sessionId, "sess-1");
  assert.strictEqual(records[0]?.model, "gpt-6.1-sol");
  assert.strictEqual(records[0]?.reportedCostUsd, 0.015);
  assert.deepEqual(records[0]?.totals, {
    uncachedInputTokens: 250,
    cachedInputTokens: 600,
    cacheCreationTokens: 150,
    outputTokens: 80,
    reasoningTokens: 20,
  });
});

it("keeps a charge that came with no tokens", () => {
  const usage = (totalNanoAiu: number) => ({
    type: "session.usage_record",
    id: `u${totalNanoAiu}`,
    timestamp: "2026-12-01T08:01:00.000Z",
    data: { usage: { model: "gpt-6.1-sol", copilotUsage: { totalNanoAiu } } },
  });
  const records = parseLines([usage(0), usage(1_500_000_000)]);
  assert.deepEqual(
    records.map((record) => record.reportedCostUsd),
    [0.015],
  );
});

it("takes no charge from a call Copilot could not price in full", () => {
  const records = parseLines(
    ["complete", "partial", "unavailable"].map((aiCreditsStatus) => ({
      type: "session.usage_record",
      id: aiCreditsStatus,
      timestamp: "2026-12-01T08:01:00.000Z",
      data: {
        usage: {
          model: "gpt-6.1-sol",
          inputTokens: 10,
          aiCreditsStatus,
          copilotUsage: { totalNanoAiu: 1_500_000_000 },
        },
      },
    })),
  );
  assert.deepEqual(
    records.map((record) => record.reportedCostUsd),
    [0.015, null, null],
  );
});

it("emits deltas across cumulative session.shutdown entries when no per-call records exist", () => {
  const records = parseLines([
    {
      type: "session.start",
      timestamp: "2026-12-01T09:00:00.000Z",
      data: { sessionId: "sess-2" },
    },
    {
      type: "session.shutdown",
      id: "s1",
      timestamp: "2026-12-01T09:05:00.000Z",
      data: {
        modelMetrics: {
          "claude-sonnet-4.6": {
            requests: { count: 2 },
            usage: {
              inputTokens: 500,
              cacheReadTokens: 200,
              cacheWriteTokens: 100,
              outputTokens: 50,
              reasoningTokens: 10,
            },
          },
        },
      },
    },
    {
      type: "session.shutdown",
      id: "s2",
      timestamp: "2026-12-01T09:10:00.000Z",
      data: {
        modelMetrics: {
          "claude-sonnet-4.6": {
            requests: { count: 5 },
            usage: {
              inputTokens: 1200,
              cacheReadTokens: 700,
              cacheWriteTokens: 100,
              outputTokens: 140,
              reasoningTokens: 30,
            },
          },
        },
      },
    },
  ]);

  assert.strictEqual(records.length, 2);
  assert.deepEqual(records[0]?.totals, {
    uncachedInputTokens: 200,
    cachedInputTokens: 200,
    cacheCreationTokens: 100,
    outputTokens: 50,
    reasoningTokens: 10,
  });
  assert.strictEqual(records[0]?.modelCalls, 2);
  assert.deepEqual(records[1]?.totals, {
    uncachedInputTokens: 200,
    cachedInputTokens: 500,
    cacheCreationTokens: 0,
    outputTokens: 90,
    reasoningTokens: 20,
  });
  assert.strictEqual(records[1]?.modelCalls, 3);
});
