import {
  isRequestBreakdownPricedModel,
  type FounderProviderRequestUsage,
} from "../shared/founderInference";

export type FounderInferenceUsageTotals = {
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  providerRequests: FounderProviderRequestUsage[];
  complete: boolean;
};

export function createFounderInferenceUsageTotals(modelId: string): FounderInferenceUsageTotals {
  return { modelId, promptTokens: 0, completionTokens: 0, providerRequests: [], complete: true };
}

function providerUsageModelMatches(actual: string | undefined, expected: string): boolean {
  return actual === expected || (typeof actual === "string" && actual.startsWith(`${expected}-`));
}

export function recordFounderProviderSuccess(
  totals: FounderInferenceUsageTotals,
  result: { promptTokens?: number | null; completionTokens?: number | null; providerRequestUsage?: FounderProviderRequestUsage },
): void {
  if (result.promptTokens == null || result.completionTokens == null) {
    totals.complete = false;
    return;
  }
  if (isRequestBreakdownPricedModel(totals.modelId)) {
    if (result.providerRequestUsage && providerUsageModelMatches(result.providerRequestUsage.modelId, totals.modelId)) {
      totals.providerRequests.push(result.providerRequestUsage);
    } else {
      totals.complete = false;
    }
  }
  totals.promptTokens += Math.max(0, Math.floor(Number(result.promptTokens)));
  totals.completionTokens += Math.max(0, Math.floor(Number(result.completionTokens)));
}

export function observeFounderProviderResult(
  totals: FounderInferenceUsageTotals,
  result: { ok: boolean; promptTokens?: number | null; completionTokens?: number | null; providerRequestUsage?: FounderProviderRequestUsage },
  knownPreSpend: boolean,
): void {
  if (result.ok || result.promptTokens != null || result.completionTokens != null || result.providerRequestUsage) {
    recordFounderProviderSuccess(totals, result);
  } else if (!knownPreSpend) {
    totals.complete = false;
  }
}

export function founderProviderRequests(totals: FounderInferenceUsageTotals): FounderProviderRequestUsage[] | undefined {
  return totals.providerRequests.length ? totals.providerRequests : undefined;
}
