import type { ToolExecutionCompleteData, ToolExecutionStartData } from "@microsoft/copilot-sdk";
import { ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { assert, it } from "vite-plus/test";

import {
  copilotToolName,
  copilotToolTurnItem,
  endedToolCall,
  interruptedToolCall,
  mcpAppDocument,
  startedToolCall,
  withLiveOutput,
} from "./toolItems.ts";

const base = {
  id: TurnItemId.make("item"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe("2026-12-23T00:00:00Z"),
};
const started = (toolName: string, start: Omit<Partial<ToolExecutionStartData>, "toolName"> = {}) =>
  startedToolCall({ toolCallId: "call", toolName, ...start });
const succeeded = (
  call: ReturnType<typeof started>,
  result: ToolExecutionCompleteData["result"],
  end: Partial<ToolExecutionCompleteData> = {},
) =>
  endedToolCall(call, {
    toolCallId: "call",
    success: true,
    ...(result === undefined ? {} : { result }),
    ...end,
  });
const row = (call: ReturnType<typeof started>) => copilotToolTurnItem(base, call);

const EDITS = [
  { path: "C:\\repo\\a.txt", kind: "edit" },
  { path: "C:\\repo\\my dir\\new.txt", kind: "create" },
  { path: "C:\\repo\\to.txt", kind: "create" },
  { path: "C:\\repo\\from.txt", kind: "delete" },
  { path: "C:\\repo\\gone.txt", kind: "delete" },
];
// As Copilot CLI 1.0.125 writes it.
const DIFF = [
  "\ndiff --git a/C:/repo/a.txt b/C:/repo/a.txt\nindex 0000000..0000000 100644\n--- a/C:/repo/a.txt\n+++ b/C:/repo/a.txt\n@@ -1,2 +1,2 @@\n one\n--- two\n+++ TWO\n\n",
  "\ndiff --git a/C:/repo/my dir/new.txt b/C:/repo/my dir/new.txt\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/C:/repo/my dir/new.txt\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hi\n\n",
  "\ndiff --git a/C:/repo/from.txt b/C:/repo/to.txt\nindex 0000000..0000000 100644\n--- a/C:/repo/from.txt\n+++ b/C:/repo/to.txt\n@@ -0,0 +0,0 @@\n\n",
  "\ndiff --git a/C:/repo/gone.txt b/dev/null\nindex 0000000..0000000 100644\n--- a/C:/repo/gone.txt\n+++ b/dev/null\ncopilot:whole-file-v1\n@@ -1,1 +0,0 @@\n-bye\n\n",
].join("");
const CUT =
  "\n\n[Truncated — full output (89.0 KB) temporarily saved to C:\\Temp\\copilot-output.txt]";

it("shows the files a patch changed, created, moved and deleted", () => {
  const patched = (detailedContent: string, fileEdits = EDITS) =>
    row(succeeded(started("apply_patch"), { content: "Modified", detailedContent }, { fileEdits }));

  assert.deepInclude(patched(DIFF), {
    type: "file_change",
    fileName: "C:\\repo\\a.txt",
    changes: [
      { operation: "modify", path: "C:\\repo\\a.txt" },
      { operation: "add", path: "C:\\repo\\my dir\\new.txt" },
      { operation: "move", path: "C:\\repo\\to.txt", oldPath: "C:\\repo\\from.txt" },
      { operation: "delete", path: "C:\\repo\\gone.txt" },
    ],
    diffStr: [
      String.raw`diff --git "a/C:\\repo\\a.txt" "b/C:\\repo\\a.txt"`,
      String.raw`--- "a/C:\\repo\\a.txt"`,
      String.raw`+++ "b/C:\\repo\\a.txt"`,
      "@@ -1,2 +1,2 @@\n one\n--- two\n+++ TWO\n",
      String.raw`diff --git "a/C:\\repo\\my dir\\new.txt" "b/C:\\repo\\my dir\\new.txt"`,
      "--- /dev/null",
      String.raw`+++ "b/C:\\repo\\my dir\\new.txt"`,
      "@@ -1,0 +1,1 @@\n+hi\n",
      String.raw`diff --git "a/C:\\repo\\from.txt" "b/C:\\repo\\to.txt"`,
      "similarity index 100%\n",
      String.raw`diff --git "a/C:\\repo\\gone.txt" "b/C:\\repo\\gone.txt"`,
      String.raw`--- "a/C:\\repo\\gone.txt"`,
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@\n-bye\n",
    ].join("\n"),
  });

  // On macOS and Linux, whether or not the path keeps its leading slash.
  const posixEdits = EDITS.map(({ path, kind }) => ({
    kind,
    path: path.slice(2).replaceAll("\\", "/"),
  }));
  for (const root of ["", "/"]) {
    const item = patched(DIFF.replaceAll("C:/", root), posixEdits);
    assert.deepEqual(item.type === "file_change" && item.changes?.[2], {
      operation: "move",
      path: "/repo/to.txt",
      oldPath: "/repo/from.txt",
    });
  }

  // A diff cut in the middle shows no hunks, but still every file.
  const cut = patched(DIFF.slice(0, 400) + CUT);
  assert.deepEqual(cut.type === "file_change" && cut.changes?.map(({ operation }) => operation), [
    "modify",
    "add",
    "add",
    "delete",
    "delete",
  ]);
  assert.notProperty(cut, "diffStr");
});

it("shows an edit from the texts it was given when Copilot reports no whole diff", () => {
  const path = "C:\\repo\\a.txt";
  const reported = [
    { content: "ok" },
    { content: "ok", detailedContent: DIFF.slice(0, 200) + CUT },
  ];
  for (const result of reported) {
    const fileEdits = [{ path, kind: "edit" }];
    const edit = started("edit", { arguments: { path, old_str: "a", new_str: "b" } });
    assert.deepInclude(row(succeeded(edit, result, { fileEdits })), {
      type: "file_change",
      operation: "edit",
      fileName: path,
      oldStr: "a",
      newStr: "b",
    });
    const create = started("create", { arguments: { path, file_text: "one\ntwo" } });
    assert.deepInclude(row(succeeded(create, result, { fileEdits })), {
      operation: "create",
      diffStr: [
        String.raw`diff --git "a/C:\\repo\\a.txt" "b/C:\\repo\\a.txt"`,
        "new file mode 100644",
        "--- /dev/null",
        String.raw`+++ "b/C:\\repo\\a.txt"`,
        "@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n",
      ].join("\n"),
    });
  }
  // Clients would read a message as the file's contents.
  assert.notProperty(row(succeeded(started("apply_patch"), { content: "Modified" })), "diffStr");
});

it("keeps what a command printed, and how it ended", () => {
  const command = started("bash", { arguments: { command: "make", description: "Build" } });
  const marker = "<shellId: 0 completed with exit code 3>";
  const sandboxNote = "<this failure may be caused by the active sandbox policy.>";
  const ended = (content: string, call = command) =>
    row(succeeded(call, { content }, { shellExecution: { exitCode: 3 } }));

  // The command printed the same line itself.
  assert.deepInclude(ended(`${marker}\n${marker}`), {
    type: "command_execution",
    input: "make",
    description: "Build",
    output: marker,
    exitCode: 3,
  });
  assert.deepInclude(ended(`denied\n${marker}\n${sandboxNote}`), {
    output: `denied\n${sandboxNote}`,
  });

  const printed = withLiveOutput(withLiveOutput(command, "line\n".repeat(5_000)), "FINAL ERROR\n");
  const note = "Output too large to read at once (24 KB). Saved to: /tmp/out.txt";
  const long = ended(`${note}\n\nPreview (first 500 chars):\nline\n${marker}`, printed);
  const output = long.type === "command_execution" ? (long.output ?? "") : "";
  assert.isTrue(output.startsWith(`${note}\n`));
  assert.isTrue(output.endsWith("line\nFINAL ERROR\n"));
  assert.strictEqual(output.length, 8_000);

  // A stopped command never reports an end, so the row keeps what it had printed.
  const stopped = row(interruptedToolCall(withLiveOutput(command, "half"), "interrupted"));
  assert.deepInclude(stopped, { status: "interrupted", output: "half" });
  const failedAfterStop = endedToolCall(command, {
    toolCallId: "call",
    success: false,
    error: { message: "killed" },
    shellExecution: { exitCode: 137 },
  });
  const interrupted = row(interruptedToolCall(failedAfterStop, "interrupted"));
  assert.deepInclude(interrupted, { status: "interrupted", output: "killed" });
  assert.notProperty(interrupted, "exitCode");
});

it("names the one file or folder a search was limited to", () => {
  const search = (paths: string | Array<string>, content: string) =>
    row(succeeded(started("grep", { arguments: { pattern: "foo", paths } }), { content }));
  for (const paths of ["src/a.ts", ["src/a.ts"]]) {
    assert.deepInclude(search(paths, "const foo = 1"), {
      title: "Searched foo in a.ts",
      results: [{ fileName: "src/a.ts", preview: "const foo = 1" }],
    });
  }
  assert.deepInclude(search(["src", "test"], "src/a.ts:12:const foo = 1"), {
    title: "Searched foo",
  });
});

it("names a tool by its own name, and T3's tools by the one that ran", () => {
  const sql = started("sql", { arguments: { query: "select 1", description: "Mark task done" } });
  assert.deepInclude(row(sql), { title: "Mark task done", toolName: "sql" });

  const proxy = started("t3-code-tool_call", {
    mcpServerName: "t3-code",
    mcpToolName: "tool_call",
    arguments: { name: "t3_thread_read", arguments: { threadId: "t1" } },
  });
  assert.strictEqual(copilotToolName(proxy), "t3-code.t3_thread_read");
  assert.deepInclude(row(proxy), {
    toolName: "t3-code.t3_thread_read",
    input: { threadId: "t1" },
  });
});

it("limits a tool's output without breaking its structured result", () => {
  const long = "x".repeat(50_000);
  const structuredContent = { thread: { threadId: "t1" }, messages: long };
  const uiResource = { uri: "ui://weather/card", mimeType: "text/html", text: "<h1>Hi</h1>" };
  const call = succeeded(started("show", { mcpServerName: "weather", mcpToolName: "show" }), {
    content: `${long}END`,
    detailedContent: long,
    contents: [{ type: "text", text: long }],
    structuredContent,
    uiResource,
  });
  const text = `[Earlier output truncated]\n\n${"x".repeat(7_997)}END`;
  assert.deepInclude(row(call), {
    toolName: "weather.show",
    output: {
      content: text,
      detailedContent: `[Earlier output truncated]\n\n${"x".repeat(8_000)}`,
      structuredContent,
    },
  });
  assert.deepEqual(mcpAppDocument(call), {
    resourceUri: "ui://weather/card",
    contents: [uiResource],
    result: { content: [{ type: "text", text }], structuredContent },
  });
});
