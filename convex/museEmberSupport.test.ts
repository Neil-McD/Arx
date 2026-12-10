import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildInferenceModelRef,
  COMMUNITY_OWNER_FUNDED_MODEL_ID,
  isRequestBreakdownPricedModel,
  META_MUSE_EMBER_1_1_MODEL_ID,
  resolveInferenceProvider,
} from "../shared/founderInference";
import { resolveRuntimeModelCapacityProfile } from "../shared/runtimeInputBudget";
import { resolveCommunityInferenceModelForReceipt } from "./founderInferenceCore";
import {
  createFounderInferenceUsageTotals,
  founderProviderRequests,
  recordFounderProviderSuccess,
} from "./founderInferenceUsage";
import {
  calculateFounderRequestCosts,
  calculateFounderRunCostMicros,
  snapshotFounderRunPricing,
} from "./founderPlanPricing";
import {
  parseFounderProviderRequestUsage,
  runOpenAiNativeToolCompletion,
} from "./openAiNativeToolCompletion";

describe("Meta Muse Ember 1.1 inference support", () => {
  const originalMetaKey = process.env.META_API_KEY;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalAllowSeed = process.env.POLYNET_ALLOW_SEED;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalMetaKey === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = originalMetaKey;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
    if (originalAllowSeed === undefined) delete process.env.POLYNET_ALLOW_SEED;
    else process.env.POLYNET_ALLOW_SEED = originalAllowSeed;
  });

  test("resolves Meta provider, capacity profile, and flat 1M-context pricing without surcharge", () => {
    expect(resolveInferenceProvider(META_MUSE_EMBER_1_1_MODEL_ID)).toBe("meta");
    expect(buildInferenceModelRef(META_MUSE_EMBER_1_1_MODEL_ID)).toBe("meta/muse-ember-1.1");
    expect(isRequestBreakdownPricedModel(META_MUSE_EMBER_1_1_MODEL_ID)).toBe(true);

    const capacity = resolveRuntimeModelCapacityProfile({
      transport: "openai_responses",
      modelRef: "meta/muse-ember-1.1",
    });
    expect(capacity?.contextWindowTokens).toBe(1_048_576);

    const pricing = snapshotFounderRunPricing("muse-ember-1.1", {
      pricingVersion: "founder_plan_luna_v1",
      inputCostMicrosPerMillionTokens: 0,
      outputCostMicrosPerMillionTokens: 0,
    });
    expect(pricing).toEqual({
      modelId: "muse-ember-1.1",
      pricingVersion: "muse_ember_1_1_standard_v1",
      inputCostMicrosPerMillionTokens: 70_000,
      outputCostMicrosPerMillionTokens: 350_000,
      cachedInputCostMicrosPerMillionTokens: 2_000,
      cacheWriteCostMicrosPerMillionTokens: 0,
    });

    // 500k prompt (>272k) with 400k cached + 10k output stays flat (no 2x long-context surcharge):
    // uncached: 100k * 0.07 = 7,000 micros; cached: 400k * 0.002 = 800 micros; output: 10k * 0.35 = 3,500 micros -> 11,300 micros.
    const cost = calculateFounderRunCostMicros({
      promptTokens: 500_000,
      completionTokens: 10_000,
      cachedInputTokens: 400_000,
      cacheWriteTokens: 0,
      pricing,
    });
    expect(cost).toBe(11_300);

    expect(
      calculateFounderRequestCosts({
        requests: [
          {
            requestId: "resp_meta_1",
            modelId: "muse-ember-1.1",
            serviceTier: "default",
            promptTokens: 500_000,
            completionTokens: 10_000,
            cachedInputTokens: 400_000,
            cacheWriteTokens: 0,
          },
        ],
        pricing,
        promptTokens: 500_000,
        completionTokens: 10_000,
      }),
    ).toBe(11_300);
  });

  test("parseFounderProviderRequestUsage normalizes Meta responses while staying strict for OpenAI gpt-6-luna", () => {
    // Meta omits service_tier and cache_write_tokens
    const metaParsed = parseFounderProviderRequestUsage({
      id: "resp_meta_abc",
      model: "muse-ember-1.1",
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        input_tokens_details: { cached_tokens: 800 },
      },
    });
    expect(metaParsed).toEqual({
      requestId: "resp_meta_abc",
      modelId: "muse-ember-1.1",
      serviceTier: "default",
      promptTokens: 1200,
      completionTokens: 300,
      cachedInputTokens: 800,
      cacheWriteTokens: 0,
    });

    // OpenAI gpt-6-luna still fails closed when service_tier or cache_write_tokens is omitted
    const strictOpenAi = parseFounderProviderRequestUsage({
      id: "resp_openai_abc",
      model: "gpt-6-luna",
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        input_tokens_details: { cached_tokens: 800 },
      },
    });
    expect(strictOpenAi).toBeUndefined();
  });

  test("runOpenAiNativeToolCompletion routes muse-ember-1.1 to Meta /v1/responses without OpenAI-only fields", async () => {
    process.env.META_API_KEY = "meta-secret-eval-key";
    process.env.OPENAI_API_KEY = "openai-secret-unused";

    let capturedUrl = "";
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          id: "resp_meta_live_1",
          model: "muse-ember-1.1",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "Hello from Muse Ember 1.1." }],
            },
          ],
          usage: {
            input_tokens: 200,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 50 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await runOpenAiNativeToolCompletion({
      modelId: "muse-ember-1.1",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Say hello." },
      ],
      tools: [],
      maxTokens: 256,
      promptCacheKey: "community:test:guide",
    });

    expect(result.ok).toBe(true);
    expect(capturedUrl).toBe("https://api.meta.ai/v1/responses");
    expect(capturedAuth).toBe("Bearer meta-secret-eval-key");
    expect(capturedBody.model).toBe("muse-ember-1.1");
    expect(capturedBody.reasoning).toEqual({ effort: "medium" });
    expect(capturedBody.service_tier).toBeUndefined();
    expect(capturedBody.prompt_cache_options).toBeUndefined();
    expect(capturedBody.prompt_cache_key).toBeUndefined();
    if (result.ok && result.type === "assistant") {
      expect(result.assistantText).toBe("Hello from Muse Ember 1.1.");
      expect(result.providerRequestUsage?.cachedInputTokens).toBe(50);
      expect(result.providerRequestUsage?.cacheWriteTokens).toBe(0);
    }
  });

  test("recordFounderProviderSuccess accepts dated snapshot model IDs for muse-ember-1.1 and settles accurately", () => {
    const totals = createFounderInferenceUsageTotals("muse-ember-1.1");
    recordFounderProviderSuccess(totals, {
      promptTokens: 100_000,
      completionTokens: 2_000,
      providerRequestUsage: {
        requestId: "resp_meta_snap_1",
        modelId: "muse-ember-1.1-20261208",
        serviceTier: "default",
        promptTokens: 100_000,
        completionTokens: 2_000,
        cachedInputTokens: 80_000,
        cacheWriteTokens: 0,
      },
    });
    expect(totals.complete).toBe(true);
    expect(founderProviderRequests(totals)).toHaveLength(1);

    const pricing = snapshotFounderRunPricing("muse-ember-1.1", {
      pricingVersion: "founder_plan_luna_v1",
      inputCostMicrosPerMillionTokens: 0,
      outputCostMicrosPerMillionTokens: 0,
    });
    // uncached 20k * 0.07 = 1,400; cached 80k * 0.002 = 160; output 2k * 0.35 = 700 -> 2,260 micros
    expect(
      calculateFounderRequestCosts({
        requests: founderProviderRequests(totals)!,
        pricing,
        promptTokens: totals.promptTokens,
        completionTokens: totals.completionTokens,
      }),
    ).toBe(2_260);

    // Unrelated model ID still fails closed (marks usage incomplete)
    recordFounderProviderSuccess(totals, {
      promptTokens: 1_000,
      completionTokens: 100,
      providerRequestUsage: {
        requestId: "resp_wrong_model",
        modelId: "gpt-6-luna",
        serviceTier: "default",
        promptTokens: 1_000,
        completionTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
      },
    });
    expect(totals.complete).toBe(false);
  });

  test("resolveCommunityInferenceModelForReceipt honors evalModelId only when POLYNET_ALLOW_SEED=1", async () => {
    const emptyReceiptCtx = {
      db: {
        query: () => ({
          withIndex: () => ({
            take: async () => [],
          }),
        }),
      },
    };

    // Production (POLYNET_ALLOW_SEED unset): evalModelId is ignored, stays pinned to COMMUNITY_OWNER_FUNDED_MODEL_ID
    delete process.env.POLYNET_ALLOW_SEED;
    expect(
      await resolveCommunityInferenceModelForReceipt(emptyReceiptCtx, {
        communityId: "comm_1",
        surface: "member_agent_dock",
        receiptKey: "rk_prod_1",
        evalModelId: META_MUSE_EMBER_1_1_MODEL_ID,
      }),
    ).toBe(COMMUNITY_OWNER_FUNDED_MODEL_ID);

    // Staging (POLYNET_ALLOW_SEED=1): allowlisted evalModelId is honored, unknown fails closed
    process.env.POLYNET_ALLOW_SEED = "1";
    expect(
      await resolveCommunityInferenceModelForReceipt(emptyReceiptCtx, {
        communityId: "comm_1",
        surface: "member_agent_dock",
        receiptKey: "rk_staging_1",
        evalModelId: META_MUSE_EMBER_1_1_MODEL_ID,
      }),
    ).toBe(META_MUSE_EMBER_1_1_MODEL_ID);

    await expect(
      resolveCommunityInferenceModelForReceipt(emptyReceiptCtx, {
        communityId: "comm_1",
        surface: "member_agent_dock",
        receiptKey: "rk_staging_2",
        evalModelId: "unknown-model-999",
      }),
    ).rejects.toThrow("founder_inference_model_unsupported");
  });
});
