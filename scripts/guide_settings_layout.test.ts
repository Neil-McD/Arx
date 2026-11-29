import { createRequire } from "node:module";
import { describe, expect, test, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const root = createRequire(import.meta.url);
if (web.resolve("react") !== root.resolve("react")) {
  vi.doMock(web.resolve("react"), () => React);
}

const { WebCommunityAiAgentSection } = await import(
  "../apps/web/src/components/WebCommunityAiAgentSection"
);
const { GuideSoulMemoryCards } = await import(
  "../apps/web/src/components/GuideSoulMemoryCards"
);
const { settingsFirstLinePreview } = await import(
  "../apps/web/src/components/SettingsRows"
);

function makeBaseProps(overrides?: {
  planTier?: "guide" | "chief_of_staff" | null;
  fundingState?: "builder_active" | "unfunded";
  fundingMode?: "managed" | "operator_comp";
  isOwner?: boolean;
  prompt?: string;
}) {
  const fundingMode = overrides?.fundingMode ?? "managed";
  const fundingState = overrides?.fundingState ?? "builder_active";
  const planTier = overrides && "planTier" in overrides ? overrides.planTier ?? null : "chief_of_staff";
  const isOwner = overrides?.isOwner ?? true;
  return {
    activeCommunity: { id: "c1", name: "Builders" },
    hasSession: true,
    canManageMembersActiveCommunity: true,
    isLoadingCommunityAgentConfig: false,
    communityAgentConfigError: null,
    onRequireSignIn: () => {},
    communityId: "c1",
    isOwner,
    session: {},
    ensureSession: async () => null,
    instructionsEditorProps: {
      communityAgentConfigDirtyRef: { current: false },
      handleSaveCommunityAgentConfig: () => true,
      handleResetCommunityAgentConfig: () => {},
      isSavingCommunityAgentConfig: false,
      communityAgentConfigSaveError: null,
      communityAgentConfigCommunitySystemPrompt:
        overrides?.prompt ?? "# Tone\nKeep answers concise and grounded.",
      setCommunityAgentConfigCommunitySystemPrompt: () => {},
      markCommunityAgentConfigDirty: () => {},
    },
    handbookEditorProps: {
      communityId: "c1",
      session: {},
      ensureSession: async () => null,
    },
    soulMemoryRows: isOwner
      ? React.createElement(GuideSoulMemoryCards, {
          mode: "community",
          bare: true,
          communityId: "c1",
          session: {},
          ensureSession: async () => null,
        })
      : null,
    agentPlan: {
      community: {
        community_id: "c1",
        community_name: "Builders",
        community_slug: "builders",
        lifecycle_status: "active" as const,
        lifecycle_generation: 1,
        archive_billing_cleanup_status: null,
        funding_lane: "builder" as const,
        funding_state: fundingState,
        allowed_actions: [],
        funding_mode: fundingMode,
        status: fundingState === "builder_active" ? ("active" as const) : ("managed_required" as const),
        plan_tier: planTier,
        pending_checkout_plan_tier: null,
        monthly_price_base_units: planTier === "guide" ? 2_000 : 10_000,
        platform_fee_bps: 290,
        checkout_pending: false,
        subscription_id: fundingState === "builder_active" ? "sub_1" : null,
        current_period_start_at: null,
        current_period_end_at: null,
        cancel_at_period_end: false,
      },
      guideTierAvailable: true,
      isLoading: false,
      isActing: false,
      error: null,
      openPortal: async () => {},
      refresh: async () => {},
    },
  };
}

function extractGroupLabels(html: string): string[] {
  return [...html.matchAll(/<div class="settings-v1-group-label">([^<]+)<\/div>/g)].map(
    (match) => match[1].replace(/&#x27;/g, "'").replace(/&amp;/g, "&"),
  );
}

describe("Guide Settings four-group layout", () => {
  test("Chief of Staff renders exactly 4 calm groups with zero open text boxes on initial load", () => {
    const html = renderToStaticMarkup(
      React.createElement(WebCommunityAiAgentSection, makeBaseProps()),
    );

    expect(extractGroupLabels(html)).toEqual([
      "Plan & credits",
      "Voice & knowledge",
      "Proactive work",
      "Members' own AIs",
    ]);

    // Zero open textareas on initial load — Instructions, Handbook, Voice and habits, and House rules are folded.
    expect(html).not.toContain("<textarea");
    expect(html).toContain("Instructions");
    expect(html).toContain("Keep answers concise and grounded.");
    expect(html).toContain("Custom");
    expect(html).toContain("Handbook");
    expect(html).toContain("Voice and habits");
    expect(html).toContain("What it has learned");

    // Proactive work combines Morning brief + Member check-ins + Auto-reply in one group.
    expect(html).toContain("Morning brief time");
    expect(html).toContain("Also send by email");
    expect(html).toContain("Member check-ins");
    expect(html).toContain("Send routine check-ins automatically");
    expect(html).toContain("Auto-reply to unanswered questions");

    // Members' own AIs uses the same folded row pattern.
    expect(html).toContain("Let members&#x27; AIs post here");
    expect(html).toContain("House rules");
  });

  test("empty instructions show None status and default help copy", () => {
    const html = renderToStaticMarkup(
      React.createElement(WebCommunityAiAgentSection, makeBaseProps({ prompt: "" })),
    );
    expect(html).toContain("How the guide should help here.");
    expect(html).toContain(">None<");
  });

  test("Guide tier omits Proactive work while keeping Plan & credits, Voice & knowledge, and Members' own AIs", () => {
    const html = renderToStaticMarkup(
      React.createElement(WebCommunityAiAgentSection, makeBaseProps({ planTier: "guide" })),
    );
    expect(extractGroupLabels(html)).toEqual([
      "Plan & credits",
      "Voice & knowledge",
      "Members' own AIs",
    ]);
    expect(html).not.toContain("Morning brief time");
    expect(html).not.toContain("Member check-ins");
  });

  test("Free tier omits Proactive work while keeping Plan & credits, Voice & knowledge, and Members' own AIs", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        WebCommunityAiAgentSection,
        makeBaseProps({ planTier: null, fundingState: "unfunded" }),
      ),
    );
    expect(extractGroupLabels(html)).toEqual([
      "Plan & credits",
      "Voice & knowledge",
      "Members' own AIs",
    ]);
    expect(html).not.toContain("Morning brief time");
    expect(html).not.toContain("Member check-ins");
  });

  test("non-owner admin sees Voice & knowledge and Members' own AIs without Proactive work", () => {
    const html = renderToStaticMarkup(
      React.createElement(WebCommunityAiAgentSection, makeBaseProps({ isOwner: false })),
    );
    expect(extractGroupLabels(html)).toEqual([
      "Plan & credits",
      "Voice & knowledge",
      "Members' own AIs",
    ]);
    expect(html).not.toContain("Voice and habits");
    expect(html).not.toContain("Morning brief time");
  });

  test("settingsFirstLinePreview skips markdown headings and strips formatting marks", () => {
    expect(settingsFirstLinePreview("# Heading\n- **Always** cite *lessons*.")).toBe(
      "Always cite lessons.",
    );
    expect(settingsFirstLinePreview("# Only heading")).toBe("Only heading");
    expect(settingsFirstLinePreview("   \n  ")).toBe("");
  });
});
