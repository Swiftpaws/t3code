import type { ModelTotals, ProviderTotals } from "@t3tools/shared/usageMerge";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { part, plural, useGT, useLocale } from "gt-react";

const USD_PER_CREDIT = 0.01;

/**
 * Formats a cost, for GitHub Copilot as the AI credits it charged with the dollars beside them.
 * Costs that are partly T3 Code's own estimate, or priced by the user, stay in dollars.
 */
export function useCostFormatter() {
  const gt = useGT();
  const locale = useLocale();
  return (totals: ProviderTotals | ModelTotals | undefined) => {
    const costUsd = totals?.costUsd ?? 0;
    const usd = formatUsd(costUsd, locale);
    if (totals?.provider !== "githubCopilot" || !totals.costReported) return usd;
    const count = Math.round((costUsd / USD_PER_CREDIT) * 10) / 10;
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
