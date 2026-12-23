import type {
  PermissionHandler,
  PermissionRequest,
  PermissionRequestResult,
} from "@microsoft/copilot-sdk";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Predicate from "effect/Predicate";

import { copilotFileDiff, DIFF_SECTIONS } from "./toolItems.ts";

type Invocation = Parameters<PermissionHandler>[1];
type PromptRequest = NonNullable<Invocation["promptRequest"]>;

export interface ApprovalCard {
  readonly requestKind: ProviderRequestKind;
  readonly prompt: string;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
}

export type ApprovalDecision =
  | { readonly type: "answer"; readonly result: PermissionRequestResult }
  | {
      readonly type: "ask";
      readonly card: ApprovalCard;
      /** What Copilot gets for the user's answer. */
      readonly result: (
        decision: ProviderApprovalDecision,
        feedback?: string,
      ) => PermissionRequestResult;
    };

const APPROVED: PermissionRequestResult = { kind: "approve-once" };

/** The turn is stopped or gone. Without a reason Copilot ends its own turn too. */
export const REFUSED: PermissionRequestResult = { kind: "reject" };

/** Whether the thread's sandbox lets everything through; `undefined` for an unknown one. */
const isSandboxOpen = ({ sandboxPolicy }: ProviderAdapterRuntimePolicy) => {
  if (sandboxPolicy === undefined) return true;
  switch (Predicate.isObject(sandboxPolicy) ? sandboxPolicy.type : undefined) {
    case "dangerFullAccess":
    case "externalSandbox":
      return true;
    case "readOnly":
    case "workspaceWrite":
      return false;
    default:
      return undefined;
  }
};

/** What the thread's own settings let through without a person. */
function isAllowedByThread(request: PermissionRequest, policy: ProviderAdapterRuntimePolicy) {
  if (request.kind === "read") return isSandboxOpen(policy) !== undefined;
  // Copilot asks for these too, so that the host can keep running them unasked.
  if (
    request.kind === "shell" &&
    policy.runtimeMode !== "auto" &&
    request.readOnly === true &&
    request.hasWriteFileRedirection !== true
  ) {
    return true;
  }
  return (
    (policy.runtimeMode === "full-access" || policy.runtimeMode === "auto") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    isSandboxOpen(policy) === true
  );
}

/**
 * Approves what needs no person and asks for everything else. `permissionMode` is the mode Copilot
 * runs in, which differs from the thread's when managed policy refuses Assisted.
 */
export function decideApproval(
  request: PermissionRequest,
  invocation: Invocation,
  policy: ProviderAdapterRuntimePolicy,
  permissionMode: "manual" | "assisted",
): ApprovalDecision {
  const isAssisted = policy.runtimeMode === "auto";
  // Leaving the sandbox takes a person whatever Copilot reports.
  const leavesSandbox = "requestSandboxBypass" in request && request.requestSandboxBypass === true;
  // False for managed policy.
  const hostMayApprove = invocation.hostAutoApprovalAllowed === true && !leavesSandbox;
  const assessment = invocation.assistedApprovalAssessment;
  const reviewApproved =
    (invocation.canAcceptAssistedApproval === true && !leavesSandbox) ||
    // A CLI before 1.0.129 reports only the host's part, so there the review's verdict decides.
    (hostMayApprove &&
      assessment?.status === "completed" &&
      assessment.recommendation === "approve");
  if ((isAssisted ? reviewApproved : hostMayApprove) && isAllowedByThread(request, policy)) {
    return { type: "answer", result: APPROVED };
  }

  // A CLI that refused Assisted would keep the answer for the whole session, not for the turn.
  const rule =
    hostMayApprove && isAssisted === (permissionMode === "assisted")
      ? sessionRule(request, invocation.promptRequest)
      : undefined;
  return {
    type: "ask",
    card: {
      ...cardText(request, invocation.promptRequest),
      options: [
        { decision: "cancel", label: "Cancel" },
        { decision: "decline", label: "Decline" },
        ...(rule === undefined
          ? []
          : [
              {
                decision: "acceptForSession" as const,
                // Under Assisted review Copilot drops these answers when the turn ends.
                label: `Always allow ${rule.scope} this ${isAssisted ? "turn" : "session"}`,
              },
            ]),
        { decision: "accept", label: "Approve" },
      ],
    },
    result: (decision, feedback) => {
      switch (decision) {
        case "accept":
          return APPROVED;
        case "acceptForSession":
          return rule?.result ?? APPROVED;
        case "cancel":
          return REFUSED;
        case "decline":
        case "acceptAlways":
          return { kind: "reject", feedback: feedback?.trim() || "Permission was denied." };
      }
    },
  };
}

const urlOrigin = (url: string) => {
  if (!URL.canParse(url)) return undefined;
  const { origin, protocol } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? origin : undefined;
};

/**
 * The narrowest rule "Always allow" can stand for, or undefined when only this one request can be
 * approved. Copilot remembers nothing without a rule, and refuses a URL approval without one.
 */
function sessionRule(
  request: PermissionRequest,
  prompt: PromptRequest | undefined,
): { readonly scope: string; readonly result: PermissionRequestResult } | undefined {
  switch (prompt?.kind) {
    case "commands": {
      const [identifier, ...others] = prompt.commandIdentifiers;
      // Copilot can name one command of a longer line, which the rule would then cover in part.
      if (
        request.kind !== "shell" ||
        identifier === undefined ||
        others.length > 0 ||
        request.commandSegments?.length !== 1 ||
        request.hasWriteFileRedirection ||
        !request.canOfferSessionApproval ||
        !prompt.canOfferSessionApproval
      ) {
        return undefined;
      }
      return {
        scope: `"${identifier}" commands`,
        result: {
          kind: "approve-for-session",
          approval: { kind: "commands", commandIdentifiers: [identifier] },
        },
      };
    }
    case "write":
      return request.kind === "write" &&
        request.canOfferSessionApproval &&
        prompt.canOfferSessionApproval
        ? {
            scope: "all file writes",
            result: { kind: "approve-for-session", approval: { kind: "write" } },
          }
        : undefined;
    // The request names the tool `server-tool`; the rule needs the server's own name for it.
    case "mcp": {
      const { serverName, toolName } = prompt;
      return {
        scope: `${toolName} from ${serverName}`,
        result: {
          kind: "approve-for-session",
          approval: { kind: "mcp", serverName, toolName },
        },
      };
    }
    case "url": {
      const domain =
        request.kind === "shell" && !request.canOfferSessionApproval
          ? undefined
          : urlOrigin(prompt.url);
      return domain === undefined
        ? undefined
        : { scope: domain, result: { kind: "approve-for-session", domain } };
    }
    default:
      return undefined;
  }
}

type CardText = Pick<ApprovalCard, "requestKind" | "prompt">;

/**
 * What an approval card shows: the action itself, because Copilot's `intention` is the model's own
 * description of it. `prompt` is the narrower question the CLI asks when it derives one.
 */
function cardText(request: PermissionRequest, prompt: PromptRequest | undefined): CardText {
  const card = action(request, prompt);
  // The narrower prompt can leave these out, so they come from the request itself.
  if (!("requestSandboxBypass" in request) || request.requestSandboxBypass !== true) return card;
  const command = request.kind === "shell" ? request.fullCommandText : undefined;
  const showsCommand = command !== undefined && `\n${card.prompt}`.endsWith(`\n${command}`);
  const reason = request.requestSandboxBypassReason;
  return {
    ...card,
    prompt: [
      request.kind === "shell" && request.requestSandboxPermissive === true
        ? "Run with the sandbox's file and process limits lifted."
        : "Run outside the sandbox.",
      "",
      ...(command === undefined || showsCommand ? [] : [command, ""]),
      card.prompt,
      // Copilot's explanation can fill the card on its own, so what will run comes first.
      ...(reason === undefined ? [] : ["", reason]),
    ].join("\n"),
  };
}

function action(request: PermissionRequest, prompt: PromptRequest | undefined): CardText {
  const asked = prompt ?? request;
  const permission = (text: string): CardText => ({ requestKind: "permission", prompt: text });
  switch (asked.kind) {
    case "shell":
    case "commands":
      return { requestKind: "command", prompt: asked.fullCommandText };
    case "path":
      return permission(
        [
          `Allow ${asked.accessKind} access to:`,
          ...asked.paths,
          ...(asked.fullCommandText === undefined ? [] : ["", asked.fullCommandText]),
        ].join("\n"),
      );
    case "read":
      return { requestKind: "file-read", prompt: `Read ${asked.path}` };
    case "write":
      return {
        requestKind: "file-change",
        prompt: writeText(request.kind === "write" ? request : asked),
      };
    case "url":
      return permission(
        asked.redirectedFrom === undefined
          ? asked.url
          : `${asked.url}\nRedirected from ${asked.redirectedFrom}`,
      );
    case "mcp":
      return permission(`${asked.serverName}: ${asked.toolName}${shownArguments(asked.args)}`);
    case "custom-tool":
      return permission(`${asked.toolName}${shownArguments(asked.args)}`);
    case "hook":
      return permission(
        `${asked.hookMessage ?? "A hook asks for approval"}\n${asked.toolName}${shownArguments(asked.toolArgs)}`,
      );
    case "memory":
      return permission(`Memory: ${asked.fact}`);
    case "workflow":
      return permission(`Workflow ${asked.operation}: ${asked.name}`);
    case "extension-management":
      return permission(`Extension ${asked.operation}: ${asked.extensionName ?? "all"}`);
    case "extension-launch":
      return permission(`Start extension ${asked.extensionName}`);
    case "extension-env-access":
      return permission(
        `Extension ${asked.extensionName} reads: ${asked.environmentVariables.join(", ")}`,
      );
  }
}

/** The files a write touches and the change itself. */
function writeText({
  fileName,
  diff,
  fileEdits,
}: Pick<Extract<PermissionRequest, { kind: "write" }>, "fileName" | "diff" | "fileEdits">): string {
  const paths = (fileEdits ?? []).flatMap(({ before, after }) =>
    [before?.path, after?.path].filter((path) => path !== undefined),
  );
  const sections = diff.split(DIFF_SECTIONS).filter((section) => section.trim() !== "");
  if (sections.length === 0) return fileName;
  return sections
    .map((section) => {
      const file = copilotFileDiff(section, paths);
      // Whoever approves this has to see all of it, also what cannot be read as a diff.
      if (file === undefined) return shortened(section.trim());
      const { change, hunks } = file;
      const title =
        change.operation === "move" ? `${change.oldPath}\n→ ${change.path}` : change.path;
      const verb = change.operation === "delete" ? "Delete " : "";
      return `${verb}${title}${hunks === undefined ? "" : `\n\n${shortened(hunks.replace(/\n$/, ""))}`}`;
    })
    .join("\n\n");
}

const MAX_SHOWN = 4_000;

const shortened = (text: string) =>
  text.length <= MAX_SHOWN
    ? text
    : `${text.slice(0, MAX_SHOWN)}\n… ${text.length - MAX_SHOWN} more characters`;

const SECRET_KEY =
  /token|secret|passw|passphrase|authorization|cookie|credential|(?:api|private|access)key/i;

const withoutSecrets = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (!Predicate.isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_KEY.test(key.replace(/[^a-z]/gi, "")) ? "[hidden]" : withoutSecrets(entry),
    ]),
  );
};

const shownArguments = (args: unknown) =>
  args === undefined ? "" : `\n${shortened(JSON.stringify(withoutSecrets(args), null, 2))}`;
