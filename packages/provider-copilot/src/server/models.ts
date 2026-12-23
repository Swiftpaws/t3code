import type { Model, ModelBillingTokenPrices } from "@microsoft/copilot-sdk";

import type { CopilotSdkAutoTier, CopilotSdkModelCatalog } from "./copilotSdkClient.ts";

export const isAutoModel = (modelId: string) => modelId === "auto" || modelId === "fusion";

export const visibleAutoTiers = (
  auto: CopilotSdkModelCatalog["auto"],
): ReadonlyArray<CopilotSdkAutoTier> =>
  (auto?.tiers ?? []).filter((tier) => tier.status.enabled && tier.status.pickerVisible !== false);

export const currentAutoTier = (
  current: { readonly autoTier?: string; readonly pendingAutoTier?: string | null },
  auto: CopilotSdkModelCatalog["auto"],
) =>
  current.pendingAutoTier === null
    ? auto?.defaultTier
    : (current.pendingAutoTier ?? current.autoTier ?? auto?.defaultTier);

const formatTokens = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}K`;

const priceRatio = (long: number | undefined, base: number | undefined) =>
  long === undefined || base === undefined || base <= 0
    ? undefined
    : Number((long / base).toFixed(2));

const longContextCost = (prices: ModelBillingTokenPrices | undefined): string | undefined => {
  const input = priceRatio(prices?.longContext?.inputPrice, prices?.inputPrice);
  const output = priceRatio(prices?.longContext?.outputPrice, prices?.outputPrice);
  if (input === undefined || output === undefined) return undefined;
  if (input <= 1 && output <= 1) return undefined;
  const rate = input === output ? `${input}x` : `${input}x in, ${output}x out`;
  // GitHub's pricing table applies the long rate only to requests larger than the default window.
  const window = prices?.maxPromptTokens;
  return window === undefined ? `${rate} past Default` : `${rate} above ${formatTokens(window)}`;
};

/** The context windows a model can be pinned to; empty when Copilot offers only one. */
export const contextTiers = (
  model: Pick<Model, "billing" | "supportedContextTiers"> | undefined,
): ReadonlyArray<{
  readonly id: "default" | "long_context";
  readonly label: string;
  readonly description?: string;
}> => {
  const prices = model?.billing?.tokenPrices;
  if (
    prices?.longContext === undefined &&
    model?.supportedContextTiers?.includes("long_context") !== true
  ) {
    return [];
  }
  const label = (name: string, tokens: number | undefined) =>
    tokens === undefined ? name : `${name} (${formatTokens(tokens)})`;
  const cost = longContextCost(prices);
  return [
    { id: "default", label: label("Default", prices?.maxPromptTokens) },
    {
      id: "long_context",
      label: label("Long", prices?.longContext?.maxPromptTokens),
      ...(cost === undefined ? {} : { description: cost }),
    },
  ];
};
