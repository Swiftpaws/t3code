import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";

import { APP_VERSION, FORK_BUILD } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const UNCOMMITTED_CHANGES = msg("Uncommitted changes");

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
  const build = [
    APP_VERSION,
    FORK_BUILD?.commit,
    FORK_BUILD?.modified ? messages(UNCOMMITTED_CHANGES) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });

  return (
    <span className="inline-flex items-baseline gap-2">
      <span>
        <T>Version</T>
      </span>
      <code className="min-w-0 text-2xs font-medium [--inline-button-text-align:start] [--inline-button-white-space:normal]">
        <SharedTooltipTrigger
          render={
            <InlineButton
              tone="muted"
              aria-label={gt`Copy version ${{ version: build }}`}
              onClick={() => copyToClipboard(build, undefined)}
            >
              {build}
            </InlineButton>
          }
          label={
            <>
              <T>Copy version</T>
            </>
          }
        />
      </code>
    </span>
  );
}
