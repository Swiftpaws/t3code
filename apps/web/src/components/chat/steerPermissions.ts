import { msg } from "gt-react";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts";

import type { MessageResolver } from "~/i18n/messages";
import { stackedThreadToast, toastManager } from "../ui/toast";

type SteerTarget = Pick<ThreadStructure, "runs" | "attempts"> & {
  readonly thread: Pick<ThreadStructure["thread"], "runtimeMode">;
};

/** A turn keeps the permissions it started with, so a message that joins it runs under those. */
export function runningTurnExceedsPermissions(projection: SteerTarget, selected: RuntimeMode) {
  const run = resolveActiveThreadRun(projection);
  if (run === null) return false;
  const started = projection.attempts.find((attempt) => attempt.id === run.activeAttemptId)
    ?.startedModes?.runtimeMode;
  return isRuntimeModeAbove(started ?? projection.thread.runtimeMode, selected);
}

export function warnSteerExceedsPermissions(
  projection: SteerTarget | null | undefined,
  selected: RuntimeMode,
  m: MessageResolver,
) {
  if (!projection || !runningTurnExceedsPermissions(projection, selected)) return false;
  toastManager.add(
    stackedThreadToast({
      type: "warning",
      title: m(msg("Message not sent")),
      description: m(
        msg("The current turn has looser permissions than you chose. Stop it, then send again."),
      ),
    }),
  );
  return true;
}
