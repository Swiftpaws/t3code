import type { EnvironmentUsageStatus } from "@t3tools/client-runtime/state/usage-selection";
import type { UsageProviderKind } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { part, plural, useGT, useLocale } from "gt-react";

const USD_PER_CREDIT = 0.01;

/**
 * Formats a cost, for GitHub Copilot as the AI credits it charged with the dollars beside them.
 * Costs that are partly T3 Code's own estimate, or priced by the user, stay in dollars.
 */
export function useCostFormatter(environments: readonly EnvironmentUsageStatus[]) {
  const gt = useGT();
  const locale = useLocale();
  const estimatedModels = new Set(
    environments.flatMap(({ summary }) =>
      (summary?.buckets ?? []).flatMap((bucket) =>
        bucket.provider === "githubCopilot" && bucket.costSource !== "providerReported"
          ? [bucket.model]
          : [],
      ),
    ),
  );
  return (costUsd: number, provider: UsageProviderKind, model?: string) => {
    const usd = formatUsd(costUsd, locale);
    const estimated = model === undefined ? estimatedModels.size > 0 : estimatedModels.has(model);
    if (provider !== "githubCopilot" || estimated) return usd;
    const count = costUsd / USD_PER_CREDIT;
    const credits = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(count);
    return gt`${plural(
      { count },
      {
        one: part`${{ credits }} credit (${{ usd }})`,
        other: part`${{ credits }} credits (${{ usd }})`,
      },
    )}`;
  };
}
