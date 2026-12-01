import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CommunityAgentStoredMessage } from "../shared/communityAgentConversationContext.ts";
import { selectCommunityAgentHistoryForBudget } from "../shared/communityAgentHistorySelection.ts";

function read(path: string): string {
  return readFileSync(path, "utf8");
}

const threads = read("convex/threads.ts");
const resolution = read("convex/runtimeTurnResolution.ts");
const doBridge = read("convex/httpAgentDoBridge.ts");
const runtimeLoop = read("convex/runtimeAgentLoop.ts");
const contextBuilder = read("shared/communityAgentConversationContext.ts");

assert.match(
  threads,
  /listCommunityAgentRuntimeMessagesInternal = internalQuery[\s\S]*beforeSeq: v\.optional\(v\.number\(\)\)[\s\S]*lte\("seq", expected\.seq\)[\s\S]*lt\("seq", beforeSeq\)[\s\S]*take\(COMMUNITY_AGENT_CONTEXT_PAGE_SIZE \+ 1\)/,
  "persisted history must use an authorized newest-first page with lookahead",
);
assert.match(
  threads,
  /thread\.ownerId !== args\.ownerId[\s\S]*expected\.threadId !== thread\._id[\s\S]*expected\.role !== "user"/,
  "every persisted-history page must remain bound to the owner, thread, and exact user turn",
);
assert.match(
  resolution,
  /usesPersistedConversation = invocationSurface === "member_agent_dock"[\s\S]*persistedConversationHistory = \{[\s\S]*expectedUserMessageKey/,
  "community agent turns seed from persisted history",
);
assert.match(
  doBridge,
  /preparePrivateTalkProviderContext\(\{[\s\S]*persistedConversationHistory,/,
  "the resolved history seed must reach preparePrivateTalkProviderContext in the DO admit bridge",
);
assert.match(
  runtimeLoop,
  /toolSchemas: resolvedProviderToolSchemas[\s\S]*while \(hasMore && !selection\.blockedByBudget && !selection\.atTurnLimit\)[\s\S]*selectCommunityAgentHistoryForBudget[\s\S]*runtime_persisted_history_selected/,
  "the runtime must page until model budget or history exhaustion and persist selection lineage",
);
assert.doesNotMatch(
  `${runtimeLoop}\n${contextBuilder}`,
  /COMMUNITY_AGENT_CONTEXT_MAX_PAGES_PER_TURN|max_pages_per_turn|page_limit/,
  "persisted history must not retain a fixed page-count ceiling under another name",
);
assert.match(
  runtimeLoop,
  /const resolvedProviderToolSchemas[\s\S]*toolSchemas: resolvedProviderToolSchemas[\s\S]*toolSchemas: resolvedProviderToolSchemas/,
  "history selection and the runtime kernel must use the same canonical provider tool schemas",
);
assert.doesNotMatch(
  contextBuilder,
  /COMMUNITY_AGENT_CONTEXT_MAX_MESSAGES/,
  "the old fixed message ceiling must not survive under a legacy name",
);

const beyondSixtyRows: CommunityAgentStoredMessage[] = [];
let seq = 1;
for (let episode = 1; episode <= 31; episode += 1) {
  beyondSixtyRows.push({
    messageKey: `user-${episode}`,
    seq: seq++,
    role: "user",
    contentJson: { text: `question ${episode}` },
  });
  beyondSixtyRows.push({
    messageKey: `assistant-${episode}`,
    seq: seq++,
    role: "assistant",
    contentJson: { text: `answer ${episode}` },
  });
}
beyondSixtyRows.push({
  messageKey: "user-current",
  seq: seq++,
  role: "user",
  contentJson: { text: "current question" },
});

const beyondSixty = selectCommunityAgentHistoryForBudget({
  rows: beyondSixtyRows,
  expectedUserMessageKey: "user-current",
  systemPrompt: "You are a governed community agent.",
  transport: "openai_responses",
  modelRef: "openai/gpt-6-luna",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
});
assert.equal(beyondSixty.ok, true);
if (!beyondSixty.ok) throw new Error(beyondSixty.code);
assert.equal(beyondSixty.selectedEntries.length, 63);
assert.equal(beyondSixty.selectedEpisodeCount, 32);
assert.equal(beyondSixty.blockedByBudget, false);
assert.equal(beyondSixty.selectedEntries[0]?.messageKey, "user-1");
assert.equal(beyondSixty.selectedEntries.at(-1)?.messageKey, "user-current");

// The turn cap (POL-38): the same 32 turns with a 20-turn cap keep the 20 most
// recent (19 earlier turns plus the current one); the rest stay stored.
const capped = selectCommunityAgentHistoryForBudget({
  rows: beyondSixtyRows,
  expectedUserMessageKey: "user-current",
  systemPrompt: "You are a governed community agent.",
  transport: "openai_responses",
  modelRef: "openai/gpt-6-luna",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
  maxTurns: 20,
});
assert.equal(capped.ok, true);
if (!capped.ok) throw new Error(capped.code);
assert.equal(capped.selectedEpisodeCount, 20);
assert.equal(capped.atTurnLimit, true);
assert.equal(capped.blockedByBudget, false);
assert.equal(capped.selectedEntries[0]?.messageKey, "user-13");
assert.equal(capped.selectedEntries.at(-1)?.messageKey, "user-current");
const underCap = selectCommunityAgentHistoryForBudget({
  rows: beyondSixtyRows.slice(-5),
  expectedUserMessageKey: "user-current",
  systemPrompt: "You are a governed community agent.",
  transport: "openai_responses",
  modelRef: "openai/gpt-6-luna",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
  maxTurns: 20,
});
assert.equal(underCap.ok, true);
if (!underCap.ok) throw new Error(underCap.code);
assert.equal(underCap.atTurnLimit, false);
assert.match(read("convex/runtimeAgentLoop.ts"), /maxTurns: turnContract\?\.historyTurns \?\? COMMUNITY_TURN_HISTORY_TURNS/);
assert.match(read("convex/runtimeAgentLoop.ts"), /\? "turn_limit"/);

const beyondFormerPageCeilingRows: CommunityAgentStoredMessage[] = [];
seq = 1;
for (let episode = 1; episode <= 970; episode += 1) {
  beyondFormerPageCeilingRows.push({
    messageKey: `deep-user-${episode}`,
    seq: seq++,
    role: "user",
    contentJson: { text: `q${episode}` },
  });
  beyondFormerPageCeilingRows.push({
    messageKey: `deep-assistant-${episode}`,
    seq: seq++,
    role: "assistant",
    contentJson: { text: `a${episode}` },
  });
}
beyondFormerPageCeilingRows.push({
  messageKey: "deep-user-current",
  seq: seq++,
  role: "user",
  contentJson: { text: "current" },
});

const beyondFormerPageCeiling = selectCommunityAgentHistoryForBudget({
  rows: beyondFormerPageCeilingRows,
  expectedUserMessageKey: "deep-user-current",
  systemPrompt: "system",
  transport: "openai_responses",
  modelRef: "openai/gpt-5.6-sol",
  toolSchemas: [],
  reservedOutputTokens: 8_192,
});
assert.equal(beyondFormerPageCeiling.ok, true);
if (!beyondFormerPageCeiling.ok) {
  throw new Error(beyondFormerPageCeiling.code);
}
assert.equal(
  beyondFormerPageCeiling.selectedEntries.length,
  beyondFormerPageCeilingRows.length,
  "otherwise admissible history beyond the former 1,920-row page ceiling must remain selectable",
);
assert.equal(beyondFormerPageCeiling.blockedByBudget, false);

const budgetBoundary = selectCommunityAgentHistoryForBudget({
  rows: [
    {
      messageKey: "old-user",
      seq: 1,
      role: "user",
      contentJson: { text: "q".repeat(1_440_000) },
    },
    {
      messageKey: "old-assistant",
      seq: 2,
      role: "assistant",
      contentJson: { text: "a".repeat(1_440_000) },
    },
    {
      messageKey: "current-user",
      seq: 3,
      role: "user",
      contentJson: { text: "current" },
    },
  ],
  expectedUserMessageKey: "current-user",
  systemPrompt: "system",
  transport: "openai_responses",
  modelRef: "openai/gpt-6-luna",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
});
assert.equal(budgetBoundary.ok, true);
if (!budgetBoundary.ok) throw new Error(budgetBoundary.code);
assert.equal(budgetBoundary.blockedByBudget, true);
assert.deepEqual(
  budgetBoundary.selectedEntries.map((entry) => entry.messageKey),
  ["current-user"],
  "a large older episode must be omitted atomically without dropping the current turn",
);

const splitBoundary = selectCommunityAgentHistoryForBudget({
  rows: [
    {
      messageKey: "orphan-assistant",
      seq: 1,
      role: "assistant",
      contentJson: { text: "page split" },
    },
    {
      messageKey: "prior-user",
      seq: 2,
      role: "user",
      contentJson: { text: "prior" },
    },
    {
      messageKey: "prior-assistant",
      seq: 3,
      role: "assistant",
      contentJson: { text: "answer" },
    },
    {
      messageKey: "current-user",
      seq: 4,
      role: "user",
      contentJson: { text: "current" },
    },
  ],
  expectedUserMessageKey: "current-user",
  systemPrompt: "system",
  transport: "openai_responses",
  modelRef: "openai/gpt-6-luna",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
});
assert.equal(splitBoundary.ok, true);
if (!splitBoundary.ok) throw new Error(splitBoundary.code);
assert.equal(splitBoundary.ignoredLeadingMessageCount, 1);
assert.deepEqual(
  splitBoundary.selectedEntries.map((entry) => entry.messageKey),
  ["prior-user", "prior-assistant", "current-user"],
  "an orphan assistant at a page boundary must never become provider context",
);

const unknownCapacity = selectCommunityAgentHistoryForBudget({
  rows: [
    {
      messageKey: "current-user",
      seq: 1,
      role: "user",
      contentJson: { text: "current" },
    },
  ],
  expectedUserMessageKey: "current-user",
  systemPrompt: "system",
  transport: "openai_responses",
  modelRef: "unknown/model",
  toolSchemas: [],
  reservedOutputTokens: 4_096,
});
assert.equal(unknownCapacity.ok, true);
if (!unknownCapacity.ok) throw new Error(unknownCapacity.code);
assert.equal(unknownCapacity.blockedByBudget, true);
assert.equal(
  unknownCapacity.budgetPlan.failureCode,
  "runtime_model_capacity_unknown",
);

console.log("runtime_persisted_history_pagination_contract_proof: ok");
