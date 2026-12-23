import type { ToolExecutionCompleteData, ToolExecutionStartData } from "@microsoft/copilot-sdk";
import type { OrchestrationV2FileChangeDetail, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { isT3McpServerName } from "@t3tools/shared/t3McpToolPresentation";
import {
  commandDescription,
  formatReadToolLabel,
  formatSearchToolLabel,
  searchToolLabelParts,
} from "@t3tools/shared/toolActivity";
import * as Predicate from "effect/Predicate";

export interface CopilotToolCall {
  readonly toolCallId: string;
  /** Copilot's own name for the tool; empty when it never announced the call. */
  readonly name: string;
  readonly input: Record<string, unknown>;
  /** What the model or the tool calls this step. */
  readonly label?: string;
  readonly mcp?: { readonly server: string; readonly tool: string };
  readonly status: "running" | "completed" | "failed" | "interrupted";
  /** The end of what the command printed so far. */
  readonly liveOutput: string;
  readonly end?: ToolExecutionCompleteData;
}

type ToolItemBase = Omit<
  Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>,
  "type" | "title" | "status" | "toolName" | "input" | "output"
>;

const TOOL_ITEMS: ReadonlyMap<
  string,
  "command_execution" | "file_change" | "file_search" | "read" | "web_search"
> = new Map([
  ["apply_patch", "file_change"],
  ["bash", "command_execution"],
  ["create", "file_change"],
  ["edit", "file_change"],
  ["fetch_copilot_cli_documentation", "web_search"],
  ["glob", "file_search"],
  ["grep", "file_search"],
  ["list_bash", "command_execution"],
  ["list_powershell", "command_execution"],
  ["local_shell", "command_execution"],
  ["powershell", "command_execution"],
  ["read_bash", "command_execution"],
  ["read_powershell", "command_execution"],
  ["rg", "file_search"],
  ["stop_bash", "command_execution"],
  ["stop_powershell", "command_execution"],
  ["str_replace_editor", "file_change"],
  ["view", "read"],
  ["web_fetch", "web_search"],
  ["write_bash", "command_execution"],
  ["write_powershell", "command_execution"],
]);

/** What T3 Code keeps of each text a tool reports. */
const MAX_TEXT = 8_000;
/** Clients read the results of T3's own tools from here, and part of one says nothing. */
const MAX_STRUCTURED_CONTENT = 128 * 1024;
const TRUNCATION_MARKER = "[Earlier output truncated]\n\n";

function limitedText(text: string) {
  const kept = text.startsWith(TRUNCATION_MARKER) ? MAX_TEXT + TRUNCATION_MARKER.length : MAX_TEXT;
  if (text.length <= kept) return text;
  const start = text.length - MAX_TEXT;
  return TRUNCATION_MARKER + text.slice(splitsSurrogatePair(text, start) ? start + 1 : start);
}

const limitedOutput = (output: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(output).flatMap(([key, value]) => {
      if (typeof value === "string") return [[key, limitedText(value)]];
      const limit = key === "structuredContent" ? MAX_STRUCTURED_CONTENT : MAX_TEXT;
      return value === undefined || JSON.stringify(value).length > limit ? [] : [[key, value]];
    }),
  );

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);
export const nonBlank = (value: unknown) => stringOf(value)?.trim() || undefined;

/** Copilot's searches take `paths`, one or a list, where T3 Code's clients read `path`. */
const withSearchedPath = (name: string, input: Record<string, unknown>) => {
  if (TOOL_ITEMS.get(name) !== "file_search" || input.path !== undefined) return input;
  const paths = [input.paths].flat();
  return paths.length === 1 && Predicate.isString(paths[0]) ? { ...input, path: paths[0] } : input;
};

export function startedToolCall(data: ToolExecutionStartData): CopilotToolCall {
  const { toolCallId, toolName: name, mcpServerName: server, mcpToolName: tool } = data;
  const reported = Predicate.isObject(data.arguments) ? data.arguments : {};
  const input = server === undefined ? withSearchedPath(name, reported) : reported;
  const label = nonBlank(input.description) ?? nonBlank(data.toolTitle);
  const call = {
    toolCallId,
    name,
    input,
    ...(label === undefined ? {} : { label }),
    status: "running",
    liveOutput: "",
  } as const;
  if (server === undefined || tool === undefined) return call;
  // T3's `tool_call` runs another of its tools, and that one is what the user should see.
  const delegated =
    tool === "tool_call" && isT3McpServerName(server) ? nonBlank(input.name) : undefined;
  return delegated === undefined || delegated === "tool_call" || delegated === "tool_search"
    ? { ...call, mcp: { server, tool } }
    : {
        ...call,
        mcp: { server, tool: delegated },
        input: Predicate.isObject(input.arguments) ? input.arguments : {},
      };
}

/** `undefined` for the start when Copilot reports an end it never announced. */
export const endedToolCall = (
  call: CopilotToolCall | undefined,
  data: ToolExecutionCompleteData,
): CopilotToolCall => ({
  ...(call ?? { toolCallId: data.toolCallId, name: "", input: {}, liveOutput: "" }),
  status: data.success ? "completed" : "failed",
  end: data,
});

export const withLiveOutput = (call: CopilotToolCall, text: string): CopilotToolCall => ({
  ...call,
  liveOutput: limitedText(call.liveOutput + text),
});

/** A call that will not report an end any more. */
export const interruptedToolCall = (
  call: CopilotToolCall,
  status: "interrupted" | "failed" | "completed",
): CopilotToolCall => ({ ...call, status });

/** `<server>.<tool>`, or Copilot's name. */
export const copilotToolName = ({ mcp, name }: CopilotToolCall) =>
  mcp === undefined ? name : `${mcp.server}.${mcp.tool}`;

/** Copilot closes a command's output with this line, at times followed by notes on the sandbox. */
const withoutExitMarker = (text: string, exitCode: number) =>
  text.replace(
    new RegExp(
      `(?:^|\\r?\\n)<(?:detached command with )?shellId: [^>\\n]* completed with exit code ${exitCode}>(?:\\s*$|(?=\\r?\\n<[^\\n]*sandbox))`,
    ),
    "",
  );

/** Copilot swaps long output for a note and its first lines, while errors tend to come last. */
function withOutputTail(text: string, tail: string) {
  if (tail === "" || !text.startsWith("Output too large to read at once")) return text;
  const sandboxNotes = /(?:\r?\n<[^\n]*sandbox[^\n]*>)+\s*$/.exec(text)?.[0] ?? "";
  const head = `${text.split("\n", 1)[0]}${sandboxNotes.trimEnd()}\n\n…`;
  return head + tail.slice(-Math.max(MAX_TEXT - head.length, 1));
}

function reportedOutput({ end, liveOutput }: CopilotToolCall) {
  if (end === undefined) return undefined;
  const exitCode = end.shellExecution?.exitCode;
  const shell = exitCode === undefined ? {} : { exitCode };
  if (end.result === undefined) {
    const failure = { ...end.error, ...shell };
    return Object.keys(failure).length === 0 ? undefined : limitedOutput(failure);
  }
  // An MCP App's document is stored apart from the output.
  const { uiResource: _document, ...result } = end.result;
  if (exitCode === undefined) return limitedOutput(result);
  const { content, detailedContent } = result;
  return limitedOutput({
    ...result,
    content: withOutputTail(withoutExitMarker(content, exitCode), liveOutput),
    ...(detailedContent === undefined
      ? {}
      : { detailedContent: withoutExitMarker(detailedContent, exitCode) }),
    ...shell,
  });
}

/** The document an MCP App shows, and the result it is given in place of the reported output. */
export function mcpAppDocument(call: CopilotToolCall) {
  const { content, structuredContent, uiResource } = call.end?.result ?? {};
  if (call.status !== "completed" || content === undefined || uiResource === undefined) {
    return undefined;
  }
  return {
    resourceUri: uiResource.uri,
    contents: [uiResource],
    result: {
      content: [{ type: "text" as const, text: limitedText(content) }],
      ...(structuredContent === undefined ? {} : { structuredContent }),
    },
  };
}

interface CopilotFileDiff {
  readonly change: OrchestrationV2FileChangeDetail;
  /** Undefined when no line changed, as in a plain move, an empty file or a binary one. */
  readonly hunks?: string;
}

// The CLI may or may not repeat the leading `/` of a POSIX path after `a/`.
const slashed = (path: string) => path.replaceAll("\\", "/").replace(/^\//, "");

// Only `\n` ends a line of a diff. The `m` flag and `.` also stop at a lone `\r`, U+2028 and U+2029,
// which a file can hold, and what follows one of those would be read as part of the diff's format.
export const DIFF_SECTIONS = /(?<=^|\n)(?=diff --git )/;
const FIRST_HUNK = /(?<=^|\n)@@ /;

/** Copilot cuts a long diff anywhere, so later files are missing and the last hunk is broken. */
const CUT_DIFF = /\n\[Truncated — full output \([^\n]*\) temporarily saved to [^\n]*\]\s*$/;

/**
 * Reads one file's section of Copilot's own diff format: it starts with `diff --git`, separates
 * paths with `/`, writes a missing side as `a/dev/null`, and at times has a private line ahead of
 * the hunks. A binary file has no sides, only the first line. Undefined for anything else.
 */
export function copilotFileDiff(
  section: string,
  paths: ReadonlyArray<string>,
): CopilotFileDiff | undefined {
  const firstHunk = section.search(FIRST_HUNK);
  const header = firstHunk < 0 ? section : section.slice(0, firstHunk);
  const side = (found: string | undefined) => {
    const path = found === undefined ? undefined : slashed(found);
    if (path === undefined || path === "dev/null") return undefined;
    return (paths.find((known) => slashed(known) === path) ?? path).trim() || undefined;
  };
  const hasSides = /\n(?:--- a|\+\+\+ b)\//.test(header);
  const named =
    /^diff --git a\/([^\n]*) b\/(\1)(?=\n|$)/.exec(header) ??
    /^diff --git a\/([^\n]*?) b\/([^\n]*)/.exec(header);
  const before = side(hasSides ? /\n--- a\/([^\n]*)/.exec(header)?.[1] : named?.[1]);
  const after = side(hasSides ? /\n\+\+\+ b\/([^\n]*)/.exec(header)?.[1] : named?.[2]);
  const path = after ?? before;
  if (path === undefined) return undefined;
  const change =
    before === undefined || (!hasSides && /\nnew file mode /.test(header))
      ? { operation: "add", path }
      : after === undefined || (!hasSides && /\ndeleted file mode /.test(header))
        ? { operation: "delete", path }
        : before === after
          ? { operation: "modify", path }
          : { operation: "move", path, oldPath: before };
  const body = firstHunk < 0 ? "" : section.slice(firstHunk);
  // Blank lines pad the sections; a line of the file always carries its own prefix.
  return {
    change,
    ...(/(?:^|\n)[+-]/.test(body) ? { hunks: body.replace(/\n+$/, "\n") } : {}),
  };
}

function gitPatch(
  { change: { operation, path, oldPath = path }, hunks }: CopilotFileDiff,
  ...mode: ReadonlyArray<string>
) {
  const isMove = operation === "move";
  if (hunks === undefined && !isMove) return undefined;
  const [before, after] = [JSON.stringify(`a/${oldPath}`), JSON.stringify(`b/${path}`)];
  return [
    `diff --git ${before} ${after}`,
    ...mode,
    // No `rename from` and `rename to`: clients shorten every path to the workspace but those two.
    ...(isMove ? [`similarity index ${hunks === undefined ? 100 : 99}%`] : []),
    ...(hunks === undefined
      ? [""]
      : [
          `--- ${operation === "add" ? "/dev/null" : before}`,
          `+++ ${operation === "delete" ? "/dev/null" : after}`,
          hunks,
        ]),
  ].join("\n");
}

/** A new file from its text. Git's mode line is what tells clients that it is new. */
function newFilePatch(path: string, text: string) {
  if (text === "") return undefined;
  const lines = text.replace(/\n$/, "").split("\n");
  const hunks = [
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
    ...(text.endsWith("\n") ? [] : ["\\ No newline at end of file"]),
    "",
  ].join("\n");
  return gitPatch({ change: { operation: "add", path }, hunks }, "new file mode 100644");
}

const FILE_EDIT_OPERATIONS: ReadonlyMap<string, string> = new Map([
  ["create", "add"],
  ["delete", "delete"],
]);

/** The files a call changed; undefined for a call that is no edit. */
function fileChange({ name, input, status, end }: CopilotToolCall) {
  const edits = (end?.success === true && end.fileEdits) || [];
  const newStr = stringOf(input.new_str) ?? stringOf(input.file_text);
  const oldStr = stringOf(input.old_str);
  const inputPath = nonBlank(input.path);
  const hasTexts = inputPath !== undefined && newStr !== undefined;
  const reported = edits.length === 0 ? undefined : end?.result?.detailedContent;
  let diffs: ReadonlyArray<CopilotFileDiff> = [];
  if (reported !== undefined && !CUT_DIFF.test(reported)) {
    const paths = edits.map(({ path }) => path);
    diffs = reported
      .split(DIFF_SECTIONS)
      .flatMap((section) => copilotFileDiff(section, paths) ?? []);
  } else if (reported !== undefined && !hasTexts) {
    // The checkpoint diff still shows these in full.
    diffs = edits.map(({ kind, path }) => ({
      change: { operation: FILE_EDIT_OPERATIONS.get(kind) ?? "modify", path: path.trim() },
    }));
  }
  if (diffs[0] !== undefined) {
    const patches = diffs.flatMap((diff) => gitPatch(diff) ?? []);
    return {
      fileName: diffs[0].change.path,
      changes: diffs.map(({ change }) => change),
      ...(patches.length === 0 ? {} : { diffStr: patches.join("\n") }),
    };
  }
  if (TOOL_ITEMS.get(name) !== "file_change") return undefined;
  const fileName = nonBlank(edits[0]?.path) ?? inputPath ?? "Changed files";
  const error = nonBlank(end?.error?.message);
  // Clients read the reason an edit failed from `diffStr`.
  if (status === "failed" && error !== undefined) {
    return { fileName, diffStr: limitedText(error) };
  }
  if (!end?.success || !hasTexts) return { fileName };
  const isNamedFile = edits.every(({ path }) => path === input.path);
  const operation = oldStr === undefined ? "create" : "edit";
  const change = { fileName, ...(isNamedFile ? ({ operation } as const) : {}) };
  if (oldStr !== undefined) return { ...change, oldStr, newStr };
  const diffStr = newFilePatch(fileName, newStr);
  return { ...change, ...(diffStr === undefined ? {} : { diffStr }) };
}

/** The row for one call. `output` replaces the reported one (T3's own MCP tools, MCP Apps). */
export function copilotToolTurnItem(
  base: ToolItemBase,
  call: CopilotToolCall,
  options: { readonly output?: unknown; readonly searchedFile?: boolean } = {},
): OrchestrationV2TurnItem {
  const { name, input, mcp, status } = call;
  const shared = { ...base, status };
  const reported = reportedOutput(call);
  const text = stringOf(reported?.content) ?? stringOf(reported?.message);
  const output = options.output ?? reported;
  const dynamic = {
    ...shared,
    type: "dynamic_tool",
    toolName: copilotToolName(call) || null,
    input,
    ...(output === undefined ? {} : { output }),
  } as const;
  if (mcp !== undefined) {
    const presentation = mcpToolPresentation({ serverName: mcp.server, toolName: mcp.tool });
    return { ...dynamic, title: null, ...presentation };
  }
  const change = fileChange(call);
  if (change !== undefined) {
    return { ...shared, title: "Changed files", type: "file_change", ...change };
  }
  const title = call.label ?? (name || null);
  const path = nonBlank(input.path);
  switch (TOOL_ITEMS.get(name)) {
    case "command_execution": {
      const printed = text ?? call.liveOutput;
      const exitCode = status === "interrupted" ? undefined : call.end?.shellExecution?.exitCode;
      return {
        ...shared,
        title: "Ran command",
        type: "command_execution",
        input: [input.command].flat().filter(Predicate.isString).join(" ").trim(),
        ...commandDescription(input),
        ...(printed ? { output: printed } : {}),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "file_search": {
      const { query } = searchToolLabelParts({ input });
      const pattern = query ?? path;
      const root = path ?? query;
      const matches =
        text && root !== undefined
          ? parseGrepOutput(text, root, { searchedFile: options.searchedFile === true })
          : undefined;
      return {
        ...shared,
        title: formatSearchToolLabel({ input }) ?? "Searched files",
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(root === undefined || (path === undefined && !text)
          ? {}
          : { results: matches ?? [{ fileName: root, ...(text ? { preview: text } : {}) }] }),
      };
    }
    case "web_search": {
      const url = nonBlank(input.url);
      return {
        ...shared,
        title,
        type: "web_search",
        ...(url === undefined
          ? {}
          : { patterns: [url], results: [{ url, ...(text ? { snippet: text } : {}) }] }),
      };
    }
    case "read": {
      const viewedImagePath = viewedImagePreviewPath(path);
      return {
        ...dynamic,
        title: path === undefined ? "Read file" : formatReadToolLabel(path),
        toolName: "Read",
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
      };
    }
    default:
      return { ...dynamic, title };
  }
}

/** The path a finished search was limited to, which decides how its results read. */
export const searchedPath = ({ name, mcp, input, end }: CopilotToolCall) =>
  end !== undefined && mcp === undefined && TOOL_ITEMS.get(name) === "file_search"
    ? nonBlank(input.path)
    : undefined;
