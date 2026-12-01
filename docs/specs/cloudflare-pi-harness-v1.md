# Cloudflare Pi Harness (v1 Spec)

Status: approved by Neil on 2026-11-30. Moves Polynet's live Pi agent execution loop
onto Cloudflare Agents SDK + Durable Objects (`PiHarness` / `@earendil-works/pi-durable`)
while keeping Convex as the canonical authority for users, memberships, role lenses,
funding budgets, tool authorization, stored messages, and memory.

## 1) Why

Polynet already runs `@earendil-works/pi-agent-core` inside Convex actions
(`shared/piRuntimeKernel.ts`, `convex/communityAgentRun.ts`). Moving the live Pi loop
to Cloudflare Durable Objects unlocks:

- **Refresh-proof streaming:** Hibernating WebSockets reconnect and replay an in-flight
  turn across page reloads, mobile sleep, and tab switches at $0 idle DO duration cost.
- **True mid-turn steering & instant stop:** Steers and cancellations go straight into
  the Durable Object's Pi inbox instead of polling a cancellation row in Convex.
- **Crash recovery & approval pause/resume:** Durable Object SQLite checkpoints tool
  steps so long-running Chief of Staff turns can survive restarts, pause on an approval
  card, and resume in the exact same turn hours later.

## 2) Authority Split (Non-Negotiable)

Per `AGENTS.md` §6:

- **Convex (canonical truth & authority):**
  - Identity, communities, memberships, entitlements, and role lenses (`member_private`,
    `builder_private`, `guide_public`, `worker`).
  - Founder funding admission, budget headroom, claim leases, settlement, and usage
    receipts (`convex/founderInference.ts`, `convex/founderInferenceRuntime.ts`).
  - Tool authorization and execution (`convex/agentTools.ts`, `shared/lens.ts`,
    `shared/communityTurnContract.ts`).
  - Canonical thread messages, run records, audit receipts, and community/personal memory.
- **Cloudflare Durable Object (`CommunityAgentDO` in `workers/polynet-agent/`):**
  - Ephemeral live turn state (Pi SQLite checkpoints, pending steer/follow-up inbox,
    active WebSocket fanout, OpenAI Responses streaming loop).
  - Never canonical product truth and never grants permissions or spends without a
    Convex-issued funding claim.

## 3) Runtime Isolation & Package Pins

- **Separate Worker (`workers/polynet-agent/`):** Deployed independently (`polynet-agent`
  and `polynet-agent-staging`) and reached from `polynet-web` via a Cloudflare Service
  Binding (`AGENT_RUNTIME`). Keeps `www.polynet.ai` auth/landing/MCP fast and isolated.
- **Durable Object keying:**
  - Private talks: `community:${communityId}:thread:${threadKey}` (strict 1:1 per member
    private thread so private words never share DO storage and concurrent members never
    contend on one DO).
  - Proactive worker (Slice 4): `community:${communityId}:worker`.
- **Pinned compatible packages (for Slice 2):**
  - `agents@0.34.1`
  - `@earendil-works/pi-durable@~1.6.1`
  - `@earendil-works/pi-ai@~1.6.1`
  - `@earendil-works/pi-schema@~1.6.1`
  - `@earendil-works/chord@~1.6.1`

## 4) Convex DO Bridge Contract (Slice 1)

Every bridge endpoint under `/runtime/agent_do/*` requires **double authentication**:
1. Constant-time `X-Arx-Auth-Bridge-Secret` matching `ARX_AUTH_BRIDGE_SECRET`.
2. Verified actor WorkOS Bearer JWT (`Authorization: Bearer ...` via `requireAuthenticatedActor`).

Neither credential alone is accepted.

### `POST /runtime/agent_do/admit`
Resolves membership, lens, funding admission, turn contract, community card/handbook/
memory layers, and budgeted conversation history via the exact same helpers as
`/runtime/runtime_turn`:
- Returns `{ ok: true, replay }` with zero funding claim if `idempotency_key` already
  produced a completed reply.
- Otherwise starts the cloud run (`ensureRuntimeRunStarted`), persists the user message
  if needed, resolves `admittedModelId`, claims founder funding
  (`claimCommunityInferenceFundingSession`), marks provider execution handed off
  (`markCommunityInferenceFundingSessionProviderStarted`) BEFORE returning the runnable
  packet so an abandoned DO cannot expire as known no-spend, and returns the complete
  execution packet (`run_id`, `thread_id`, `thread_key`, `community_id`, `lens`,
  `admitted_model_id`, `max_output_tokens`, `prompt_cache_key`, `messages`, `tools`,
  `allowed_tool_names`, `budget`, `funding_session`, `user_message_key`,
  `assistant_message_key`).
- On any failure after starting the run, marks the run `error` and releases any claimed
  funding before responding.

### `POST /runtime/agent_do/tool`
Executes one tool call on behalf of an active DO run:
- Verifies the thread and run exist, belong to `actor.dbUserId`, match `thread_id`,
  `thread_key`, and `community_id`, and the run has `status === "running"`.
- Re-derives the actor's live `TalkLens` from stored Convex state
  (`resolveRuntimeCommunityPromptContextInternal`) on every call (including crash-retries
  so a revoked member fails closed even on cached receipts), and verifies
  `lensHasTool` + `talkToolNames`.
- **Crash-recovery idempotency:** Looks up a persisted `do_tool_receipt` run event keyed
  by `${runId}:do_tool_receipt:${providerCallId}` matching `tool_name`. If present, returns
  the cached `RuntimeKernelToolExecutionResult` immediately without re-executing the tool.
- Normalizes arguments (returning structured `invalid_tool_arguments` on malformed input),
  enforces `checkCommunityTurnToolCall`, executes `runAgentTool`, records
  `tool_call_started`, `tool_call_finished`, and `do_tool_receipt`, touches the run
  heartbeat, and returns the tool result (including a structured `park` descriptor
  `{ question_id, question, wait_ms }` whenever `communityGuideQuestions` creates a
  waiting approval card).

### `POST /runtime/agent_do/park` (Slice 4A)
Atomically settles the pre-park founder funding slice and transitions a running DO turn to
`status: "waiting_approval"` (`internal.threads.parkAgentDoTurnAtomicInternal`) so the
10-minute funding lease is cleanly released before the Durable Object hibernates:
- Verifies double auth, thread/run ownership, matching waiting `communityGuideQuestions`
  row, and `claim_token`.
- Enforces the same atomic cancellation fence as `/settle` (`run.status === "cancelled"`
  prevents parking and settles as cancelled).
- Idempotent on retry. Any newer turn started on the same thread automatically supersedes
  an unanswered parked run (`superseded_by_new_turn`).

### `POST /runtime/agent_do/resume` (Slice 4A)
Re-authorizes and resumes a parked DO turn once the person has answered the approval card:
- Verifies double auth (`X-Arx-Auth-Bridge-Secret` + fresh actor WorkOS Bearer JWT) and
  reads the authoritative server-stored `communityGuideQuestions` outcome (`done`,
  `declined`, or `failed` — fails closed `409` while still `waiting`).
- Re-derives live membership, active community state, live `TalkLens`, and founder funding
  admission; atomically acquires the exclusive resume fence (`waiting_approval -> running`
  in `internal.threads.resumeAgentDoTurnAtomicInternal`) BEFORE claiming the fresh
  post-resume receipt (`member_agent_dock:${runId}:resume:${questionId}`) so racing
  duplicates fail closed with `409` and never clobber the winner's active receipt; and
  marks provider handoff before returning the runnable resume packet.

### `POST /runtime/agent_do/settle`
Finalizes a DO run and reconciles its founder funding claim in **one atomic Convex
transaction** (`internal.threads.settleAgentDoTurnAtomicInternal`):
- Verifies thread/run ownership (`actor.dbUserId`, `thread_id`, `thread_key`,
  `community_id`), `receipt_key` (`member_agent_dock:${runId}` or
  `member_agent_dock:${runId}:resume:${questionId}`), and the receipt's
  `claim_token` + identity before mutating any state.
- **Atomic cancellation fencing:** Checks live `run.status` inside the same serializable
  transaction as assistant message persistence. If `/runtime/runtime_cancel` committed
  first (`run.status === "cancelled"`), `effectiveOutcome` is forced to `"cancelled"` so
  a racing completion can never write a non-partial assistant reply.
- **Recoverable terminal funding:** If the receipt is already terminal (`settled`,
  `indeterminate`, or `failed`, e.g. after lease expiration or `usage_complete: false`),
  verified `claim_token` identity still reconciles and finishes the run cleanly instead
  of stranding it in `"running"`.
- Server-derives `assistant_message_key` (`assistant:${threadKey}:${runId}`), persists the
  assistant message (with `partial_run` metadata for cancelled/failed runs), appends an
  idempotent `do_settle_completed` receipt event, and finalizes the run record.
- **Idempotent on retry:** Repeated calls on an already-settled run return
  `{ ok: true, already_settled: true, status }`.
- If a DO dies permanently before calling settle, Convex's existing funding receipt
  `leaseExpiresAt` mechanism finalizes the handed-off receipt as `indeterminate`
  (`provider_execution_deadline_exceeded`), retaining indeterminate-cost accounting.

## 5) Phased Rollout

1. **Slice 0 (this doc) + Slice 1:** Convex DO bridge (`/runtime/agent_do/admit`,
   `/tool`, `/settle`) + shared context builder extraction + Vitest behavioral suite.
2. **Slice 2:** `workers/polynet-agent/` Durable Object (`CommunityAgentDO` on
   `PiHarness` + Hibernating WebSocket + OpenAI Responses streaming + crash-recovery
   and steer/stop tests).
3. **Slice 3:** `polynet-web` Service Binding (`/api/agent/*`) + flag-gated opt-in in
   `shared/useWebTurnRunnerController.ts`, verified on staging (`scripts/guide_eval.mjs`)
   and Neil's test community with instant fallback to `/runtime/runtime_turn`.
4. **Slice 4A (Mid-Turn Approval-Card Pause & Resume):**
   - **Slice 4A-1 (Convex):** `/runtime/agent_do/tool` park descriptor, `"waiting_approval"`
     run state, atomic `/runtime/agent_do/park` (pre-park lease settlement + cancel fencing),
     and atomic `/runtime/agent_do/resume` (exclusive run transition before fresh
     `:resume:${questionId}` funding claim + live lens/funding re-derivation).
   - **Slice 4A-2 (Cloudflare DO + Edge + Studio):** `ApprovalDecisionSignal` (`defineSignal`)
     + `ToolPark` sleep in `workers/polynet-agent/src/{approvalSignal,parkedTurnStore,piAdapter,turnRunner,communityAgentDo}.ts`
     (DO SQLite `polynet_parked_turns` with zero JWTs/secrets, cold-start expiry fallback with
     zero OpenAI calls, `POST /api/agent/resume` waking via `PiHarness.signal()` and settling
     incremental post-resume tokens), `workers/polynet-edge/src/agentProxy.ts` `/api/agent/resume`
     forwarding, and Studio `GuideAsks` `onAnswered` trigger + `parked` SSE/WS event handling.
5. **Phase C (Retire Vercel — shipped):** Deleted `api/`, `vercel.json`, `apps/web/vercel.json`,
   `.vercelignore`, and legacy Vercel deploy scripts; added `polynet.ai -> https://www.polynet.ai`
   308 apex redirect to `workers/polynet-edge/src/index.ts`; CI deploys exclusively to
   Convex + Cloudflare Workers (`polynet-agent` + `polynet-web`).
6. **Phase D (Retire Legacy Convex SSE Loop — shipped):** Removed `/runtime/runtime_turn`
   (`convex/runtimeTurnHandlers.ts`, `convex/httpStreaming.ts`) and legacy client opt-in/fallback
   branching in `shared/cloudRuntimeTransport.ts`; Studio routes all 1:1 community agent turns
   directly to `/api/agent/turn` (`CommunityAgentDO` + Convex `/runtime/agent_do/*` + `/runtime/runtime_cancel`).
