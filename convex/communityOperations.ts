// A change to the community itself from a person's own AI (the MCP), applied
// with its receipt in one transaction: if either fails, neither happens, so a
// retry after a crash replays the answer instead of making the change again.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

const refs = internal as any;

export const applyCommunityOperationInternal = internalMutation({
  args: {
    userId: v.id("users"),
    communityId: v.id("communities"),
    operation: v.string(),
    input: v.any(),
    idempotencyKey: v.string(),
    requestFingerprint: v.string(),
    attemptToken: v.string(),
    // The answer without its result: { ok, operation, receipt }.
    answer: v.any(),
    // Whose receipt this is: a person's own AI, or the guide in their private talk.
    principalKind: v.optional(v.union(v.literal("external_mcp"), v.literal("community_agent_for_member"))),
  },
  handler: async (ctx, args) => {
    const scope = { userId: args.userId, communityId: args.communityId };
    const input = args.input as Record<string, unknown>;
    const result = args.operation === "community.settings.update"
      ? await ctx.runMutation(refs.communityLifecycle.updateCommunityProfileForTrustedUserInternal, {
        ...scope, expectedSettingsRevision: input.expected_revision,
        ...("name" in input ? { name: input.name } : {}), ...("slug" in input ? { slug: input.slug } : {}),
        ...("one_liner" in input ? { oneLiner: input.one_liner } : {}), ...("about" in input ? { about: input.about } : {}),
        ...("visibility" in input ? { visibility: input.visibility } : {}) })
      : args.operation === "community.join_mode.set"
        ? await ctx.runMutation(refs.communityAdmin.setCommunityFreeAccessModeForTrustedUserInternal, { ...scope, mode: input.mode })
      : args.operation === "community.agent.instructions.set"
        ? await ctx.runMutation(refs.communityAgent.setCommunityAgentInstructionsForTrustedUserInternal, { ...scope, text: input.text })
      : args.operation === "community.handbook.save_draft"
        ? await ctx.runMutation(refs.communityHandbook.saveCommunityHandbookDraftForTrustedUserInternal, { ...scope, text: input.text })
      : args.operation === "community.handbook.approve"
        ? await ctx.runMutation(refs.communityHandbook.approveCommunityHandbookForTrustedUserInternal, { ...scope, text: input.text })
      : args.operation.startsWith("community.event.")
        ? await ctx.runMutation(refs.communityEvents.applyEventOperationForTrustedUserInternal, { ...scope, operation: args.operation, input })
      : args.operation === "community.announcement.post"
        ? await ctx.runMutation(refs.communityInteractions.postCommunityAnnouncementForTrustedManagerInternal, {
          ...scope,
          channelSlug: String(input.channel ?? ""),
          text: String(input.text ?? ""),
          sendEmail: input.send_email !== false,
          idempotencyKey: args.idempotencyKey,
          asCommunityAgent: args.principalKind === "community_agent_for_member",
        })
      : args.operation.startsWith("community.course.")
        ? await ctx.runMutation(refs.communityResources.applyCourseCardForTrustedUserInternal, { ...scope, operation: args.operation, input })
      : args.operation.startsWith("community.channel.")
        ? await ctx.runMutation(refs.communityChannels.applyChannelOperationForTrustedUserInternal, { ...scope, operation: args.operation, input })
      : args.operation.startsWith("community.note.")
        ? await ctx.runMutation(refs.communityNotes.applyCommunityNoteOperationForTrustedManagerInternal, { ...scope, operation: args.operation, input })
      : args.operation === "community.pod.request_join"
        ? await ctx.runMutation(refs.communityPods.requestJoinPodForTrustedMemberInternal, {
            ...scope,
            podSlug: String(input.pod ?? "").trim().toLowerCase(),
          })
      : args.operation.startsWith("community.pod.")
        ? await ctx.runMutation(refs.communityPods.applyPodOperationForTrustedManagerInternal, { ...scope, operation: args.operation, input })
      : args.operation.startsWith("community.character.")
        ? await ctx.runMutation(refs.communityCharacters.applyCharacterOperationForTrustedManagerInternal, { ...scope, operation: args.operation, input })
      : args.operation.startsWith("community.journey.")
        ? await ctx.runMutation(refs.communityMemberJourney.applyJourneyOperationForTrustedManagerInternal, {
          ...scope,
          operation: args.operation,
          input,
          source: args.principalKind === "community_agent_for_member" ? "agent" : "mcp",
        })
      : args.operation === "community.guide_draft.send" || args.operation === "community.guide_draft.skip"
        ? (input.draft_kind === "check_in"
            ? await ctx.runMutation(refs.communityMemberCoach.decideCoachDraftForTrustedOwnerInternal, {
                ...scope,
                draftId: String(input.draft_id ?? "").trim(),
                action: args.operation === "community.guide_draft.send" ? "send" : "skip",
                ...(typeof input.text === "string" ? { text: input.text } : {}),
              })
            : input.draft_kind === "reply"
              ? await ctx.runMutation(refs.communityReplyDrafts.decideReplyDraftForTrustedOwnerInternal, {
                  ...scope,
                  draftId: String(input.draft_id ?? "").trim(),
                  action: args.operation === "community.guide_draft.send" ? "send" : "skip",
                  ...(typeof input.text === "string" ? { text: input.text } : {}),
                })
              : (() => { throw new Error("invalid_tool_args"); })())
      : (() => { throw new Error("operation_not_found"); })();
    const value = { ...args.answer, result };
    const completed = await ctx.runMutation(refs.polynetCanonicalReceipts.completeCanonicalOperationReceiptInternal, {
      ...scope, principalKind: args.principalKind ?? "external_mcp", toolName: "polynet_call", idempotencyKey: args.idempotencyKey,
      requestFingerprint: args.requestFingerprint, attemptToken: args.attemptToken, result: value,
    });
    return completed.deduped === true ? { replayed: completed.result } : { value };
  },
});
