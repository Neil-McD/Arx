# Per-Community Onboarding (v1 Spec)

Status: approved by Neil (2026-11-28). Slice 1 shipped in PR #932; Slice 2 shipped in PR #933; chat-centric Welcome Pop-Up polish shipped in PR #934.  
Companion to [design-principles-v0.md](design-principles-v0.md), [proactive-community-agent-v0.md](proactive-community-agent-v0.md), [agent-pricing-and-overage-v1.md](agent-pricing-and-overage-v1.md), and [../community-lens-contract-v1.md](../community-lens-contract-v1.md).

---

## 1) Why this matters

Every member's first two minutes inside a community decide three things at once:

1. **Whether they activate.** A member who understands where they are, sees real people, and takes one concrete first step (first lesson, first intro, RSVP, or launching the founder's app) retains at multiples of a member dropped into an empty feed.
2. **Whether the ontology wakes up on Day 0.** Today, a brand-new member's profile starts blank until they happen to chat or post enough. Per-community onboarding populates real, member-approved context in the first 30 seconds—immediately making all three lenses smarter.
3. **Whether the tier ladder feels unmistakable from Minute 1.** Free, Guide ($20/mo), and Chief of Staff ($100/mo) each deliver a distinct, honest, high-craft arrival without artificial crippling or SaaS clutter.

---

## 2) The Vibe

Grounded directly in Polynet's core design philosophy: **one path, one guide, your people.**

- **A warm host at the door, never a survey.** Walking into a community should feel like arriving at a thoughtful salon or club where someone greets you by name, tells you what's happening, asks what brought you here, and introduces you to the right room.
- **Real faces and real work.** Show the founder's face, real members who are here now, and real starting places (an actual lesson, an actual upcoming call, an actual channel or connected app). Never stock illustrations, never confetti, never fake progress bars, never "Step 1 of 6" SaaS tooltip tours.
- **Calm, dark-first, near-monochrome.** Community accent color leads; generous whitespace; strong typography; few words; one clear primary action per beat.
- **Zero-typing by default, rich when they want to talk.** Busy members on mobile can tap through in under 30 seconds using smart community-tailored chips. Eager members can write freely and share real depth.
- **One continuous path—never a dead-end pop-up.** Whatever happens in onboarding flows directly into Home. Nothing disappears into a void when the member closes the greeting.
- **Zero required setup for founders.** Every community gets a great Day-0 onboarding out of the box from what the founder already set up—with an optional plain-English preview and editor in Settings.

---

## 3) How Onboarding Powers All 3 Lenses (and Respects Privacy)

Polynet already has the canonical member ontology (`memberFacts` + `confirmMemberInterviewFacts` with `stated_interview` provenance) and unified three-lens reader (`communityPersonFacts`). Per-community onboarding feeds that exact backbone—zero duplicate profile tables, zero drift.

| Lens | What wakes up on Day 0 | Privacy boundary |
|---|---|---|
| **Member lens** *(Member's Guide + their own connected AI via MCP)* | Guide immediately knows the member's stated goal, starting point, and focus—tailoring answers, lesson picks, and next steps from Turn 1. Their own external AI gets the same context in `members/me/context.md`. | Members see, edit, or remove every saved fact at any time. Private 1:1 follow-up chats stay strictly in their private memory/Soul and never become shared People Facts. |
| **Builder lens** *(Member Board + Daily Founder Brief + Builder's connected AI via MCP)* | New members arrive on the Member Board with consented goals and starting context already visible, and appear in tomorrow's Daily Founder Brief ("Maya joined — wants to launch her first funnel in 30 days, started Quickstart") without the founder building a single form. | Builders see only consented People Facts, onboarding completion status, and milestone outcomes—never private 1:1 chat words. |
| **Public / Community lens** *(Rooms, Member cards, public @mentions)* | Approved People Facts enrich the member's community card so peers and public @mentions know who they are and what they're working on. If the member chooses to post the optional drafted intro, it lands cleanly in the intro/general room. | Private onboarding answers are never silently posted to a channel. People Facts are explicitly labeled as part of their community profile before confirmation; any intro post requires an explicit member click. |

---

## First contribution and return

- The public join flow, approval email and ordinary member entry open community Home. Explicit links to threads and lessons keep their destination.
- A new or reopened application can alert the owner once per community per clock hour. The email links to Home without applicant details. Before sending, verify ownership, lifecycle, email, preferences and that requests are still pending.
- General greets the whole group. Founder setup, pricing and Stripe instructions stay in founder controls. An old automatic setup post displays the new greeting only when the original generated post is still unedited. The stored post, replies and pins are preserved.
- When there is one live course with published lessons, the inline welcome leads with **Start**. Otherwise it leads with the configured introduction room when available. Other destinations appear under **More ways to get started**. Introductions use an active room open for all members to post in. If the configured room is unavailable, prefer an introduction room, then General, then the first eligible room. Omit the prompt if introductions are disabled, already posted or no room qualifies. The member chooses whether to post.
- **Start** and **Continue** open the course directly. The classroom resolves the first unfinished lesson in course order from current progress. An explicit lesson link still opens that lesson. Saved course steps use the same route, disappear if unpublished and check off automatically only for progress in that course. Older steps without a course ID open the library.
- Home keeps **Continue** available on every tier after the welcome retires. The free version reads only the member's lesson progress and live course content for this action. A dismissed welcome must not immediately reappear as a request to introduce yourself.
- Human replies notify the direct parent author. Skip self-replies, inaccessible sources and duplicate alerts for an explicit tag. The entire Home row opens the original thread. A reply notification never appears as an authored mention in the message.
- Unread replies and mentions share the existing 15-minute email delay and recipient cooldown. Recheck access and unread state before dispatch. Account settings control these emails separately from join requests and weekly digests. Turning email off preserves unread activity in the app.

## 4) The Three-Tier Arrival Experience

One shared backbone, three distinct levels of intelligence:

### Tier 1: Free ($0/month) — Clean Arrival
- No AI, no pop-up, no upsell banner cluttering the member's screen.
- Member lands on a calm **Home**: community name, founder's one-liner/description, real faces of who's here, and the clearest existing starting points (rooms, starter course, next upcoming event).

### Tier 2: Guide ($20/month) — Inline Home Welcome & Orientation → Q&A
No pop-up. Calm, inline, right at the top of **Home** on the member's first visit:

```text
┌─────────────────────────────────────────────────────────────────┐
│  [Founder avatar]  Welcome to [Community], Maya                 │
│                                                                 │
│  A 2–3 sentence orientation in the community's voice explaining │
│  what this place is for and how members get value here.         │
│                                                                 │
│  START HERE                                                     │
│  • Quickstart — Lesson 1: Day 1 Setup                      →    │
│  • Say hi in #general                                      →    │
│  • Weekly Kickoff Call · Thu 2:00 pm                       →    │
│  • Open [Connected App] (if connected)                     →    │
│                                                                 │
│  ASK GUIDE                                                      │
│  [ Where should I start? ]  [ What happens each week? ]         │
│  [ How do members get the most out of this? ]                   │
│                                                                 │
│  [ Ask anything...                                     Send ]   │
│                                                  Got it · Hide  │
└─────────────────────────────────────────────────────────────────┘
```

- **Zero extra AI spend on load:** The orientation block is assembled deterministically from the community's description/handbook, live starter course, general/intro channel, next visible event, and connected app (or the founder's custom welcome note if set). AI only runs if the member clicks a starter question or types into Guide.
- **No duplicate name & honest returning-member framing:** Because Home already greets the member by name above ("Good morning, Maya."), the inline welcome header uses `"Welcome to [Community]"` without repeating their name. For existing zero-activity members who already visited on earlier days, it uses a clean `"Start here"` heading instead of pretending they just joined.
- **Context-based auto-retirement:** Automatically retires without needing a "Hide" click as soon as the member has real community or Guide context (saved profile notes, personal Guide memory, a 1:1 Guide chat, or any post, reply, or completed lesson)—or when they click **Got it · Hide**.
- **Seamless Q&A transition:** Clicking any starter chip opens the member's 1:1 Guide conversation right there and answers with full community context.
- **Respects Guide tier boundaries:** Strictly reactive—no proactive pop-up, no automated background follow-ups, no Chief of Staff check-ins.

### Tier 3: Chief of Staff ($100/month) — Chat-Centric Welcome Pop-Up
A **one-time, skippable, centered Welcome Chat Pop-Up** over a softly dimmed Home on the member's very first visit—designed to feel like a real human host greeting you at the door:

- **One natural conversation (no multi-question survey):**
  - **The guide introduces itself first.** Under the community's banner (name + member count), the guide's purple mark and "[Community]'s guide · set up by [Founder]". Its hello has three parts: who it is ("I'm the guide here. [Founder] set me up so nobody has to figure out [Community] alone."), the founder's welcome note passed on in their name when set, a fixed promise of what it does (remember what you're working on, point you to lessons and people, answer any time), then one question: "To start, what brought you here?"
  - Three short, distinct quick answers (*Just getting started*, *Already building something*, *Mostly looking around*) or free typing. The guide speaks in large type with no bubbles; the member's replies are small bubbles; the light breathes while the guide thinks, and what it picks up appears under its message as it goes.
  - **Strict two-question cap & natural mirroring:** Every reply starts by repeating back what the member just shared in plain, natural words so they feel genuinely heard. Question #1 is in the opening; if their first reply is broad or short (e.g., *"Just getting started"*, *"Already building something"*, *"Mostly looking around"*, *"hi"*, *"grow my business"*), the guide mirrors it back and asks **at most one** warm, specific follow-up question. If their first reply is already concrete, or once they answer Question #2, it mirrors back what it heard, points to one real starting step, and wraps up cleanly with zero further questions (enforced in both prompt and code—never dragging to a 3rd question).
  - Behind the scenes, the Chief of Staff quietly extracts structured, member-stated profile notes (`goal`, `situation`, `interest`, `skill`, `preference`), ranks their best starting points, and drafts an optional natural hello for the intro room.
- **A warm handoff inside the chat:**
  - "What I'll remember": the extracted notes as plain lines the member can edit or forget, with "[Founder] and I can see these. Your chat stays between us."
  - Optional "Say hi in #[room] for me" with an editable draft (strictly opt-in, unticked by default, never auto-posted).
  - One **Go in** button and "I'm in the Guide tab whenever you need me."
  - Clear **"Maybe later"** exit at all times.
- **Seamless Guide thread & Home continuity:**
  - Clicking **Go in** writes the confirmed facts to `memberFacts` (`stated_interview` → `approved`, immediately lighting up all 3 lenses), carries the actual welcome chat exchange into the member's private 1:1 Guide thread with community-namespaced idempotency keys, saves their tailored starting steps on Home, updates their Member Board card and Daily Founder Brief, and expires/suppresses redundant background Day-0 welcome touches.
  - **Context-based retirement & zero ambushes on existing members:** If the Guide already has context on the member in this community (saved profile notes, personal Guide memory, or a prior 1:1 Guide chat), onboarding retires automatically (`mode: "none"`). If an existing member already visited on an earlier day (or already posted/replied/completed a lesson) and simply hasn't talked to the Guide yet, the pop-up **never** ambushes them—instead they see one quiet, dismissible Home line (*"Tell your guide what you're working on — 30 sec"*) that opens with an honest *"we haven't properly met yet"* opener.
  - **If skipped:** The pop-up **never interrupts them again.** Instead, one quiet, dismissible row sits on Home (*"Chat 30 sec with Guide so we can tailor your start"*), which also auto-retires as soon as the Guide gains context on them. Chief of Staff also knows they skipped and may gently offer a single check-in later within existing caps and quiet hours.

---

## 5) Founder Experience (Zero-Setup Default + Plain-English Control)

Founders should never have to design an onboarding flow just to launch a community.

- **Works out of the box:** On Day 1, Polynet derives sensible defaults automatically from:
  - Community name, one-liner, and handbook
  - Stage 1 goal and checkpoints on the Member Board (if configured)
  - First live course/module and its Lesson 1
  - Next visible live event (within 14 days)
  - General / introductions channel
  - Connected app (if configured)
- **Settings → New member welcome (clean, tucked away, zero bloat):**
  - **Live preview button:** Opens the exact member arrival experience (Guide inline card or Chief of Staff pop-up) in safe preview mode—never writes real facts or sends messages.
  - **Welcome note (Guide & Chief of Staff):** Optional plain-English override for the welcome greeting.
  - **Onboarding questions (Chief of Staff only):** Shows the 2–3 default questions (with their quick-pick options) in plain English; founder can edit, reorder, or reset to defaults in seconds.
  - **Optional intro post toggle (Chief of Staff only):** On by default when a general/intro room exists; founder can choose the target room or turn it off.
  - **Never shown to owners/admins as real onboarding:** Hosts are never interrupted by the member pop-up on their own community—they use the preview button whenever they want to see it.

---

## 6) Architecture: Reuse, Add, Guardrails

### Reuse (already built in Polynet)
- **Ontology & 3-lens facts:** `convex/memberOntology.ts` (`confirmMemberInterviewFacts`), `shared/memberOntology.ts` (`MEMBER_FACT_KINDS`, `stated_interview` → `approved`), `convex/communityPersonFacts.ts` (all 3 lenses).
- **Home steps & signals:** `convex/communityHomeMoments.ts`, `shared/communityHomeMoments.ts`, `apps/web/src/components/WebCommunityHomeSection.tsx`.
- **Day-0 Chief of Staff deduplication & Member Board:** `convex/communityMemberCoach.ts` (coordinate with existing `member_onboarding` dedupe so live concierge onboarding and background Day-0 welcome never double-greet), `convex/communityMemberJourney.ts`, `convex/communityFounderBrief.ts`.
- **Tier gating:** `shared/founderPlan.ts` (`free` | `guide` | `chief_of_staff`).

### Add (minimal, additive, reversible)
1. **Per-community onboarding config** (optional fields on community settings or one small `communityOnboardingConfig` table): custom welcome note, custom Chief of Staff questions + quick-pick chips, optional intro channel + toggle. Absent row = zero-setup automatic defaults.
2. **Per-member onboarding state** (scoped to `(communityId, userId, activationSequence)` so a member who leaves and rejoins gets a fresh, sensible arrival): `status` (`not_started` | `completed` | `skipped` | `dismissed`), `completedAt`, `startingPlanSteps`, `introPostedAt`.
3. **Deterministic default generator + lightweight Chief of Staff plan synthesizer:**
   - Guide orientation card: 100% deterministic ($0 AI cost on page load); AI only fires when the member asks a question.
   - Chief of Staff pop-up: questions load deterministically ($0 AI cost to open); one small, bounded, allowance-checked model call synthesizes the personalized starting plan, concise ontology fact summaries, and optional intro draft (with clean deterministic fallback if the community is at 100% AI allowance or offline, so onboarding **never** breaks or errors!).
4. **UI surfaces:**
   - Inline Home Welcome & Orientation card (Guide + Free clean arrival).
   - Focused, accessible, keyboard-friendly Chief of Staff Welcome Pop-Up (desktop modal + mobile sheet).
   - Founder Settings **"New member welcome"** preview & plain-English editor.

### Non-Negotiable Invariants
- **Fail closed on membership & blocks:** Only active, non-blocked members of that community can read or submit onboarding for that community; owners/admins use preview-only mode.
- **No silent writes:** Ontology facts are only written when the member explicitly confirms; intro posts are only created when the member explicitly clicks post.
- **No nagging:** Chief of Staff pop-up auto-opens at most once per membership activation cycle (`activationSequence`). Skipping closes it permanently and leaves only a calm, dismissible Home prompt.
- **No double-welcoming:** Completing live Chief of Staff onboarding suppresses any redundant background Day-0 `member_onboarding` touch for that same `activationSequence`.
- **Zero-crash allowance degradation:** If a Chief of Staff community hits its monthly AI cap, onboarding still completes smoothly using deterministic starting steps and direct member answers—never blocking a new member from entering the community.
- **Strict lens separation:** Private 1:1 Guide chats remain private; consented onboarding facts enter `memberFacts` honestly labeled as part of their community profile.

---

## 7) Phased Build Plan

### Slice 1 — Foundation + Guide Inline Home Welcome & Orientation → Q&A
- **Schema & domain foundation (`convex/communityOnboarding.ts`, `shared/communityOnboarding.ts`):**
  - Additive per-community onboarding settings (`communityOnboardingConfig`: optional custom welcome note, intro channel override, and Slice 2-ready optional question overrides + intro toggle). Absent row = zero-setup automatic defaults.
  - Additive per-member onboarding state (`communityMemberOnboarding`, keyed by `(communityId, userId, activationSequence)` so rejoins get a clean arrival): `status` (`not_started` | `completed` | `skipped` | `dismissed`), timestamps, and Slice 2-ready `startingPlanSteps` + `introPostedAt`.
  - Deterministic arrival builder (`getMemberOnboardingArrival`): returns tier (`free` | `guide` | `chief_of_staff`), founder display/avatar, live welcome note (custom override or clean auto-summary from community one-liner/handbook), real starting points (first live course + Lesson 1, general/intro channel, next visible event within 14 days, connected app if any), and 3 tailored Q&A starter prompts—**$0 AI cost on page load**, strictly fail-closed on active non-blocked membership.
  - Member actions: dismiss/complete orientation (`setMemberOnboardingState`), plus owner/admin config read & update (`getCommunityOnboardingSettings` / `updateCommunityOnboardingSettings`) and safe preview query (`previewCommunityOnboardingArrival` — owner/admin only, writes zero member state).
- **Member Home UI (`WebCommunityHomeSection.tsx` + `WebCommunityAgentDock.tsx`):**
  - **Guide & Chief of Staff (until Slice 2 adds the pop-up):** On a member's first visit (`not_started`), Home renders a calm, inline **Welcome & Orientation** card right at the top—founder's face + personal greeting, concise orientation note, real clickable starting points, 3 one-tap starter Q&A chips wired directly into the member's 1:1 Guide conversation, and a quiet **Got it · Hide** action that settles Home cleanly into its normal daily view.
  - **Free ($0):** Clean, uncluttered Home arrival with the founder's welcome note and real starting points—zero AI, zero upsell banner.
  - **Zero layout shift:** Onboarding arrival loads alongside Home's ready gate so nothing jumps after paint; hosts/owners never see the member arrival card on their own community.
- **Founder Settings UI (`CommunityOnboardingSettingsSection.tsx` in Settings → Guide/Agent & General):**
  - Simple **"New member welcome"** card for owners/admins: plain-English welcome note editor (shows automatic default when blank), **Preview as new member** modal/sheet showing the exact member arrival experience safely, and a calm preview note showing where Chief of Staff's interactive pop-up questions will plug in on Slice 2.
- **Verification (Fast Lane PR):**
  - Behavioral Vitest suite (`convex/communityOnboarding.test.ts` + pure unit tests) verifying zero-setup defaults, custom welcome overrides, tier gating (`free` vs `guide` vs `chief_of_staff`), fail-closed non-member/blocked rejection, owner preview safety, and rejoin `activationSequence` reset.
  - Local typecheck, unit tests, invariants, and live browser check of Free arrival, Guide inline orientation → Q&A handoff, dismiss persistence, and Founder Settings preview.

### Slice 2 — Chief of Staff Concierge Pop-Up + Ontology + Founder Loop
- One-time, skippable **Welcome Concierge Pop-Up** for Chief of Staff communities (2–3 tailored questions with quick-pick chips + optional free text).
- Combined **Personal Starting Plan + Editable Memory Chips** reveal card, writing member-approved facts through `confirmMemberInterviewFacts` into `memberFacts` (immediately lighting up all 3 lenses: Member Guide/MCP, Member Cards, Builder Member Board/MCP).
- Optional **one-click drafted intro post** (inline editable, member-confirmed, routed to the founder's chosen channel).
- **Home continuity:** Live "Start here" steps on Home when completed; single quiet dismissible prompt on Home when skipped.
- **Founder loop integration:** Enrich Member Board cards & Daily Founder Brief with new-member onboarding outcomes, suppress duplicate background Day-0 welcome touches, and add Chief of Staff question customization + intro toggle in Settings (with safe preview mode).
- **Verification:** Behavioral Vitest tests covering ontology writes across all 3 lenses, consent & privacy walls, one-time pop-up / skip behavior, duplicate Day-0 welcome suppression, AI-cap deterministic fallback, and live browser verification of both Guide and Chief of Staff flows.

---

## 8) Open Decisions to Confirm Before Building

1. **Slice order:** Ship **Slice 1 (Guide inline orientation + foundation + Settings)** first, then **Slice 2 (Chief of Staff concierge pop-up + ontology + founder loop)** right after—or wait until both are ready together? *(Recommended: ship Slice 1 first as a clean Fast Lane PR, then Slice 2 right behind it so each stays small and verifiable.)*
2. **Onboarding fact visibility default:** Since approved interview facts flow into the community's People Facts (visible to Guide, peers on the member card, and builders across all 3 lenses), does the transparent *"Saved to your profile here so Guide & community know how to help (edit or remove anytime)"* framing feel right, or do you want an extra toggle like *"Keep private to just me & Guide"*? *(Recommended: keep it simple in v1 with the clear, honest community-profile framing + editable pills, since every pill can be edited or removed in one tap.)*
3. **Default intro-post prompt:** On by default for Chief of Staff communities (always member-approved before posting), or off until the founder turns it on? *(Recommended: on by default—it's the highest-leverage activation moment, and members can always skip it in one tap.)*
