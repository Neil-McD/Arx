import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { MAX_CHARACTER_NAME_CHARS, MAX_COMMUNITY_CHARACTER_ROWS, parseCharacterSave } from "../shared/communityCharacters";
import { fixture, denied } from "../tests/connectedAppMemberTestHelper";
import { executePolynetCanonicalTool } from "./polynetCanonicalExecutor";
import { actionTool, translateActionTool } from "../shared/actionTools";

const guideScope = "member:read guide:chat member:write";
const bridgeSecret = "private-bridge-only-chars";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function ok(response: Promise<Response>, status = 200) {
  const res = await response;
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(status);
  return body;
}

async function setup() {
  vi.stubEnv("ARX_AUTH_BRIDGE_SECRET", bridgeSecret);
  vi.stubEnv("POLYNET_LUNA_INPUT_COST_MICROS_PER_MILLION_TOKENS", "1000000");
  vi.stubEnv("POLYNET_LUNA_OUTPUT_COST_MICROS_PER_MILLION_TOKENS", "2000000");
  vi.stubEnv("POLYNET_FOUNDER_MAX_RUN_RESERVATION_COST_MICROS", "1000000");
  vi.stubEnv("ARX_PUBLIC_APP_URL", "https://polynet.test");

  const f = await fixture();
  const { t, communityId, ownerId, userId, app, mint } = f;
  const now = Date.now();
  const times = { createdAt: now, updatedAt: now };

  await t.run(async ({ db }) => {
    await db.insert("operatorRoles", { userId: ownerId, role: "owner", active: true, ...times });
    await db.insert("communityChannels", {
      communityId,
      slug: "general",
      name: "General",
      position: 0,
      systemRole: "general",
      status: "active",
      postingPolicy: "members",
      accessMode: "all_members",
      ...times,
    });
  });

  const token = await mint(f.member, app, guideScope);
  const headers = { authorization: "Bearer " + app.secret, "x-polynet-member-token": token };
  const attestedHeaders = { ...headers, "x-arx-auth-bridge-secret": bridgeSecret };

  const memberGet = (path: string, attested = false) =>
    t.fetch("/apps/v1/member/" + path, { headers: attested ? attestedHeaders : headers });

  const guidePost = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
    t.fetch("/apps/v1/member/guide/" + path, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });

  const sent: Array<{ scope: any; ticket: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, req: RequestInit) => {
      const reqHeaders = new Headers(req.headers);
      if (
        url !== "https://polynet.test/api/internal/guide/dispatch" ||
        reqHeaders.get("x-arx-auth-bridge-secret") !== bridgeSecret
      ) {
        throw new Error(`unexpected fetch: ${url}`);
      }
      const body = JSON.parse(String(req.body));
      sent.push({ scope: body, ticket: reqHeaders.get("x-polynet-guide-ticket")! });
      return Response.json({ ok: true, run_id: body.runId }, { status: 202 });
    }),
  );

  function bridge(index = 0) {
    const { scope, ticket } = sent[index];
    const execution = crypto.randomUUID();
    const call = (op: string, body: object = {}) =>
      t.fetch("/runtime/agent_do/" + op, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-arx-auth-bridge-secret": bridgeSecret,
          "x-polynet-guide-execution": execution,
          ...(["admit", "resume"].includes(op) ? { "x-polynet-guide-ticket": ticket } : {}),
        },
        body: JSON.stringify({
          app_id: scope.appId,
          user_id: scope.userId,
          community_id: scope.communityId,
          run_id: scope.runId,
          thread_id: scope.threadId,
          question_id: scope.questionId,
          ...body,
        }),
      });
    const tool = (admit: any, tool_name: string, args: unknown) =>
      call("tool", { thread_key: admit.thread_key, tool_name, args, provider_call_id: `call-${index}` });
    const finish = (admit: any, text = "Character reply", question_id?: string) =>
      call(question_id ? "park" : "settle", {
        thread_key: admit.thread_key,
        funding_session: admit.funding_session,
        question_id,
        outcome: "completed",
        assistant_text: text,
        provider_started: true,
        usage: {
          prompt_tokens: 20,
          completion_tokens: 12,
          usage_complete: true,
          provider_requests: [
            {
              requestId: `prov-${index}-${question_id ?? "done"}`,
              modelId: admit.admitted_model_id,
              serviceTier: "default",
              promptTokens: 20,
              completionTokens: 12,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
            },
          ],
        },
      });
    return { call, tool, finish, scope };
  }

  const ownerSubject = await t.run(async ({ db }) => (await db.get(ownerId))!.authSubject);
  const memberSubject = await t.run(async ({ db }) => (await db.get(userId))!.authSubject);

  const execCtx = (subject: string) => {
    const authed = t.withIdentity({ subject });
    return {
      runQuery: (fn: any, args: any) => authed.query(fn, args),
      runMutation: (fn: any, args: any) => authed.mutation(fn, args),
      runAction: (fn: any, args: any) => authed.action(fn, args),
    };
  };

  const mcpCall = (
    actorUserId: typeof ownerId,
    toolName: "polynet_list" | "polynet_read" | "polynet_call",
    input: Record<string, unknown>,
  ) => {
    const subject = actorUserId === ownerId ? ownerSubject : memberSubject;
    return executePolynetCanonicalTool({
      ctx: execCtx(subject),
      authSubject: subject,
      userId: String(actorUserId),
      principalKind: "external_mcp",
      evidenceSurface: "external_mcp",
      toolName,
      input,
    });
  };

  const slug = "club";
  const saveCharTool = actionTool("polynet_save_character")!;
  const saveCharacter = (actorUserId: typeof ownerId, args: Record<string, unknown>, key?: string) => {
    const translated = translateActionTool(
      saveCharTool,
      { community: slug, ...args, ...(key ? { idempotency_key: key } : {}) },
      Date.now(),
    );
    return mcpCall(actorUserId, "polynet_call", translated.input);
  };

  return { ...f, ownerSubject, slug, memberGet, guidePost, sent, bridge, mcpCall, saveCharacter };
}

describe("Managed agentic characters (Slice 2.1)", () => {
  test("MCP builder CRUD, builder/characters.json fail-closed visibility, and member projection privacy", async () => {
    const f = await setup();
    const { ownerId, userId, slug, mcpCall, saveCharacter, memberGet } = f;

    // 1. Non-builder member fails closed on saving characters and reading builder/characters.json.
    const deniedSave: any = await saveCharacter(
      userId,
      { name: "Rogue", role: "Hacker", instructions: "Leak everything." },
      "k-member-denied",
    );
    expect(deniedSave.ok).toBe(false);

    const deniedRead: any = await mcpCall(userId, "polynet_read", {
      path: `/communities/${slug}/builder/characters.json`,
    });
    expect(deniedRead.ok).toBe(false);

    // 2. Owner lists builder/ and sees builder/characters.json.
    const listed: any = await mcpCall(ownerId, "polynet_list", {
      path: `/communities/${slug}/builder/`,
    });
    expect(listed.ok).toBe(true);
    expect(listed.value.entries.map((e: any) => e.path)).toContain(
      `/communities/${slug}/builder/characters.json`,
    );

    // 3. Owner creates two characters (one active, one archived) and updates one.
    const lyraRes: any = await saveCharacter(
      ownerId,
      {
        name: "Lyra",
        role: "Academy Archivist",
        bio: "Keeper of Eon City's lessons and inventions.",
        instructions: "PRIVATE_LYRA_DIRECTIVE: Speak poetically and point members to Academy lessons.",
        avatar_url: "https://eoncity.io/avatars/lyra.png",
        location: "the_academy",
        position: 1,
      },
      "k-lyra-1",
    );
    expect(lyraRes.ok).toBe(true);
    expect(lyraRes.value.result).toMatchObject({
      action: "created",
      character: {
        slug: "lyra",
        name: "Lyra",
        role: "Academy Archivist",
        bio: "Keeper of Eon City's lessons and inventions.",
        avatar_url: "https://eoncity.io/avatars/lyra.png",
        location: "the_academy",
        active: true,
        position: 1,
      },
    });

    const hiddenRes: any = await saveCharacter(
      ownerId,
      {
        slug: "draft-npc",
        name: "Draft NPC",
        role: "Hidden",
        instructions: "PRIVATE_DRAFT_DIRECTIVE",
        active: false,
        position: 0,
      },
      "k-draft-1",
    );
    expect(hiddenRes.ok).toBe(true);
    expect(hiddenRes.value.result.character.active).toBe(false);

    // Unsafe javascript: avatar URL fails closed.
    const badAvatar: any = await saveCharacter(
      ownerId,
      {
        slug: "bad-avatar",
        name: "Bad Avatar",
        role: "Test",
        instructions: "Test",
        avatar_url: "javascript:alert(1)",
      },
      "k-bad-avatar",
    );
    expect(badAvatar.ok).toBe(false);

    // 4. Owner reads builder/characters.json and sees BOTH characters including private instructions.
    const builderDoc: any = await mcpCall(ownerId, "polynet_read", {
      path: `/communities/${slug}/builder/characters.json`,
    });
    expect(builderDoc.ok).toBe(true);
    const parsed = JSON.parse(builderDoc.value.body);
    expect(parsed.active_count).toBe(1);
    expect(parsed.characters).toHaveLength(2);
    expect(parsed.characters.find((c: any) => c.slug === "lyra").instructions).toContain(
      "PRIVATE_LYRA_DIRECTIVE",
    );

    // 5. Member API GET /apps/v1/member/characters (edge-attested pure query AND mutation path):
    // returns only public fields of active characters and omits instructions.
    for (const attested of [true, false]) {
      const body = await ok(memberGet("characters", attested));
      expect(body.items).toEqual([
        {
          slug: "lyra",
          name: "Lyra",
          role: "Academy Archivist",
          bio: "Keeper of Eon City's lessons and inventions.",
          avatar_url: "https://eoncity.io/avatars/lyra.png",
          location: "the_academy",
        },
      ]);
      expect(JSON.stringify(body)).not.toContain("PRIVATE_LYRA_DIRECTIVE");
      expect(JSON.stringify(body)).not.toContain("draft-npc");
    }
  });

  test("per-character Guide threads stay isolated, inject character persona, support approvals, and fail closed when archived", async () => {
    const f = await setup();
    const { ownerId, saveCharacter, memberGet, guidePost, bridge } = f;

    const created: any = await saveCharacter(
      ownerId,
      {
        slug: "lyra",
        name: "Lyra",
        role: "Academy Archivist",
        bio: "Keeper of the Academy.",
        instructions: "Always greet members with 'From the archives:' and stay concise.",
        location: "the_academy",
      },
      "k-create-lyra",
    );
    expect(created.ok).toBe(true);

    // Unknown character fails closed on thread, approvals, and turns.
    await denied(await memberGet("guide/thread?character=unknown", true), "resource_not_found", 404);
    await denied(await memberGet("guide/approvals?character=unknown", true), "resource_not_found", 404);
    await denied(await guidePost("turns", { text: "Hello?", character: "unknown" }, "k-unk"), "resource_not_found", 404);
    await denied(await guidePost("turns", { text: "Hello?", character: "BAD SLUG!" }, "k-bad"), "invalid_request", 400);

    // Isolated histories share one execution slot across all characters and the default Guide.
    const defaultTurn = await ok(guidePost("turns", { text: "Hi default guide" }, "k-def-1"), 202);
    expect(defaultTurn.character).toBeNull();
    const blocked = { text: "Wait for the default", character: "lyra" };
    await denied(await guidePost("turns", blocked), "guide_turn_active", 409);
    const bDefault = bridge(0);
    const admitDefault = await ok(bDefault.call("admit"));
    expect(admitDefault.messages[0].content).not.toContain("From the archives:");
    await denied(await guidePost("turns", blocked), "guide_turn_active", 409);
    expect(f.sent).toHaveLength(1);
    await ok(bDefault.finish(admitDefault, "Default guide answer"));

    const lyraTurn = await ok(
      guidePost(
        "turns",
        { text: "Hi Lyra, what lives in the Academy?", character: "lyra", surface_context: { location: "the_academy" } },
        "k-lyra-turn-1",
      ),
      202,
    );
    expect(lyraTurn.character).toBe("lyra");

    // Admit default turn vs Lyra turn: different thread_ids, distinct prompts.
    const bLyra = bridge(1);
    expect(bDefault.scope.threadId).not.toBe(bLyra.scope.threadId);

    const admitLyra = await ok(bLyra.call("admit"));
    expect(admitLyra.messages[0].content).toContain("You are Lyra (Academy Archivist)");
    expect(admitLyra.messages[0].content).toContain("From the archives:");

    // Lyra can also inspect member-visible characters via polynet_read (instructions omitted).
    const readChars = await ok(bLyra.tool(admitLyra, "polynet_read", { path: "characters" }));
    expect(readChars.ok).toBe(true);
    expect(readChars.tool_result.outputText).toContain("Academy Archivist");
    expect(readChars.tool_result.outputText).not.toContain("From the archives:");

    const draft = await ok(bLyra.tool(admitLyra, "polynet_post", { channel: "general", text: "Notes from Lyra" }));
    const approvalId = draft.park.question_id;
    await ok(bLyra.finish(admitLyra, "", approvalId));

    // Pending approval appears on Lyra's approvals list, NOT default Guide's approvals list.
    const defaultApprovals = await ok(memberGet("guide/approvals", true));
    expect(defaultApprovals.items).toEqual([]);
    const lyraApprovals = await ok(memberGet("guide/approvals?character=lyra", true));
    expect(lyraApprovals.items).toHaveLength(1);
    expect(lyraApprovals.items[0].id).toBe(approvalId);

    // Answering the approval works by ID without needing a character param.
    const answered = await ok(
      guidePost(`approvals/${approvalId}/answer`, { answer: "yes" }, "k-lyra-approve"),
      202,
    );
    expect(answered.status).toBe("done");

    const bLyraResume = bridge(2);
    const resumed = await ok(bLyraResume.call("resume", { thread_key: admitLyra.thread_key }));
    await ok(bLyraResume.finish(resumed, "From the archives: posted to General."));

    // Histories stay strictly isolated between default Guide and Lyra.
    const defaultHistory = await ok(memberGet("guide/thread", true));
    expect(defaultHistory.character).toBeNull();
    expect(defaultHistory.items.map((m: any) => m.text)).toEqual(["Hi default guide", "Default guide answer"]);

    const lyraHistory = await ok(memberGet("guide/thread?character=lyra", true));
    expect(lyraHistory.character).toBe("lyra");
    expect(lyraHistory.items.map((m: any) => m.text)).toEqual([
      "Hi Lyra, what lives in the Academy?",
      "From the archives: posted to General.",
    ]);

    // Turn lookup by ID works for character turns too.
    const fetchedLyraTurn = await ok(memberGet(`guide/turns/${lyraTurn.id}`, true));
    expect(fetchedLyraTurn.character).toBe("lyra");
    expect(fetchedLyraTurn.status).toBe("completed");

    // Archiving Lyra immediately blocks new turns, thread reads, AND live admission of queued turns.
    const queuedBeforeArchive = await ok(
      guidePost("turns", { text: "One more question", character: "lyra" }, "k-lyra-before-archive"),
      202,
    );
    expect(queuedBeforeArchive.status).toBe("queued");

    const archived: any = await saveCharacter(
      ownerId,
      {
        slug: "lyra",
        name: "Lyra",
        role: "Academy Archivist",
        instructions: "Archived.",
        active: false,
      },
      "k-archive-lyra",
    );
    expect(archived.ok).toBe(true);

    const replay = await ok(guidePost("turns", { text: "One more question", character: "lyra" }, "k-lyra-before-archive"), 202);
    expect(replay).toEqual(queuedBeforeArchive);
    expect(f.sent).toHaveLength(4);
    await denied(await guidePost("turns", { text: "Changed", character: "lyra" }, "k-lyra-before-archive"),
      "idempotency_key_conflict", 409);

    // Live admission re-verifies character active status and fails closed.
    const bArchived = bridge(3);
    const admitRes = await bArchived.call("admit");
    expect(admitRes.status).toBeGreaterThanOrEqual(400);

    await denied(await memberGet("guide/thread?character=lyra", true), "resource_not_found", 404);
    await denied(await guidePost("turns", { text: "After archive", character: "lyra" }, "k-after"), "resource_not_found", 404);
  });
  const persona = (slug: string) => ({ slug, name: slug, role: "Archivist", instructions: "Be clear.\nKeep it brief." });

  test("display length is measured after trimming padding", () => {
    const name = "x".repeat(MAX_CHARACTER_NAME_CHARS);
    expect(parseCharacterSave({ ...persona("host"), name: "  " + name + " " })).toMatchObject({ name });
    expect(parseCharacterSave({ ...persona("host"), name: name + "x" })).toMatchObject({ error: "invalid_character_input" });
  });

  test("only confirmed deletion of an archive frees a slot at the total cap", async () => {
    const { t, communityId, ownerSubject, ownerId, userId, saveCharacter, mcpCall, slug } = await setup();
    await t.run(async ({ db }) => {
      for (let i = 0; i < MAX_COMMUNITY_CHARACTER_ROWS; i++) {
        await db.insert("communityCharacters", {
          ...persona("voice-" + i), communityId, position: i, active: i === 0,
          createdByUserId: ownerId, updatedByUserId: ownerId, createdAt: i, updatedAt: i,
        });
      }
    });
    const remove = (actor: typeof ownerId, character: string) => mcpCall(actor, "polynet_call",
      translateActionTool(actionTool("polynet_delete_character")!, {
        community: slug, slug: character, idempotency_key: "delete-" + character,
      }, Date.now()).input);
    expect(await remove(userId, "voice-1")).toMatchObject({ ok: false });
    expect(await remove(ownerId, "voice-0")).toMatchObject({ ok: false, code: "character_active" });
    expect(await remove(ownerId, "voice-1")).toMatchObject({ ok: true, value: { status: "waiting_for_person" } });
    expect(await saveCharacter(ownerId, persona("extra"), "before")).toMatchObject({ ok: false, code: "character_row_limit_reached" });
    const question = await t.run(ctx => ctx.db.query("communityGuideQuestions").unique());
    const result = await t.withIdentity({ subject: ownerSubject }).action(api.communityGuideQuestions.answerGuideQuestion,
      { communityId, questionId: question!._id, answer: "yes" });
    expect(result).toMatchObject({ status: "done", line: "The archived character was deleted." });
    expect(await saveCharacter(ownerId, persona("extra"), "after")).toMatchObject({ ok: true });
    const rows = await t.run(ctx => ctx.db.query("communityCharacters").collect());
    expect(rows).toHaveLength(MAX_COMMUNITY_CHARACTER_ROWS);
    expect(rows.map(row => row.slug)).not.toContain("voice-1");
  });

  test("a queued turn blocks other characters until the ticket expiry sweep", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { t, guidePost, sent, saveCharacter, ownerId } = await setup();
    for (const slug of ["lyra", "sol"]) await saveCharacter(ownerId, persona(slug), slug);
    await ok(guidePost("turns", { text: "First", character: "lyra" }), 202);
    const turn = (await t.run(ctx => ctx.db.query("connectedAppGuideTurns").unique()))!;
    const next = () => guidePost("turns", { text: "Next", character: "sol" });
    vi.setSystemTime(turn.ticketExpiresAt! - 1);
    await t.mutation(internal.connectedAppMemberGuide.sweepGuideTurnsInternal);
    await denied(await next(), "guide_turn_active", 409);
    expect(sent).toHaveLength(1);
    vi.setSystemTime(turn.ticketExpiresAt! + 1);
    await t.mutation(internal.connectedAppMemberGuide.sweepGuideTurnsInternal);
    expect(await t.run(ctx => ctx.db.get(turn._id))).toMatchObject({ status: "failed", errorCode: "guide_unavailable" });
    expect(await ok(next(), 202)).toMatchObject({ status: "queued", character: "sol" });
    expect(sent).toHaveLength(2);
  });

  test("simultaneous starts across characters reserve one member slot and dispatch just once", async () => {
    const { t, guidePost, sent, saveCharacter, ownerId } = await setup();
    for (const slug of ["lyra", "sol"]) await saveCharacter(ownerId, persona(slug), slug);
    const responses = await Promise.all(["lyra", "sol"].map(character =>
      guidePost("turns", { text: "Hello", character }, "race-" + character)));
    expect(responses.map(r => r.status).sort()).toEqual([202, 409]);
    await denied(responses.find(r => r.status === 409)!, "guide_turn_active", 409);
    const accepted = await responses.find(r => r.status === 202)!.json();
    expect(sent).toHaveLength(1);
    expect(sent[0].scope.turnId).toBe(accepted.id);
    await t.run(async ({ db }) => {
      expect(await db.query("connectedAppGuideTurns").unique()).toMatchObject({ turnId: accepted.id, status: "queued" });
      expect(await db.query("threads").unique()).toMatchObject({ characterSlug: accepted.character });
    });
  });

  test("a legacy slug-only thread keeps its history and gains a stable ID on the next turn", async () => {
    const { t, guidePost, memberGet, bridge, saveCharacter, ownerId } = await setup();
    await saveCharacter(ownerId, persona("lyra"), "create");
    const first = await ok(guidePost("turns", { text: "First", character: "lyra" }, "first"), 202);
    const b = bridge();
    await ok(b.finish(await ok(b.call("admit")), "Answer"));
    const id = await t.run(async ({ db }) => {
      const original = (await db.query("connectedAppGuideTurns").unique())!;
      await db.patch(original.threadId, { characterId: undefined });
      await db.patch(original._id, { characterId: undefined });
      return original.characterId;
    });
    expect(id).toBeDefined();
    expect((await ok(memberGet("guide/thread?character=lyra", true))).items).toHaveLength(2);
    await ok(guidePost("turns", { text: "Second", character: "lyra" }), 202);
    expect(bridge(1).scope.threadId).toBe(b.scope.threadId);
    expect((await ok(memberGet("guide/turns/" + first.id))).message.text).toBe("Answer");
    await t.run(async ({ db }) => {
      expect((await db.query("threads").unique())?.characterId).toBe(id);
      expect((await db.query("connectedAppGuideTurns").order("desc").first())?.characterId).toBe(id);
    });
  });

  test("the active directory and cap survive 50 archived rows, including the Guide's 10-item request", async () => {
    const { t, ownerId, communityId, memberGet, guidePost, bridge, saveCharacter, mcpCall } = await setup();
    // Bypass today's insert limit to reproduce the structure of a legacy community.
    await t.run(async ({ db }) => {
      for (let i = 0; i < 62; i++) {
        await db.insert("communityCharacters", {
          ...persona("voice-" + i), communityId, position: i, active: i >= 50,
          createdByUserId: ownerId, updatedByUserId: ownerId, createdAt: i, updatedAt: i,
        });
      }
    });
    const slugs = Array.from({ length: 12 }, (_, i) => "voice-" + (i + 50));
    for (const edge of [true, false]) {
      const page = await ok(memberGet("characters?limit=10", edge));
      expect(page.items.map((c: { slug: string }) => c.slug)).toEqual(slugs);
      expect(page).toMatchObject({ next_cursor: null, has_more: false });
    }
    const builder = await mcpCall(ownerId, "polynet_read", { path: "/communities/club/builder/characters.json" });
    if (!builder.ok || typeof builder.value.body !== "string") throw new Error("Missing builder directory");
    expect(JSON.parse(builder.value.body)).toMatchObject({ active_count: 12, archived_truncated: true });
    await ok(guidePost("turns", { text: "Who is here?" }), 202);
    const b = bridge();
    const admit = await ok(b.call("admit"));
    const directory = await ok(b.tool(admit, "polynet_read", { path: "characters" }));
    expect(JSON.parse(directory.tool_result.outputText).items).toHaveLength(12);
    await ok(b.finish(admit));
    expect(await saveCharacter(ownerId, { ...persona("voice-0"), active: true }, "restore"))
      .toMatchObject({ ok: false, code: "character_limit_reached" });
    expect(await saveCharacter(ownerId, persona("extra"), "add")).toMatchObject({ ok: false, code: "character_limit_reached" });
    expect(await saveCharacter(ownerId, { ...persona("extra"), active: false }, "add-hidden"))
      .toMatchObject({ ok: false, code: "character_row_limit_reached" });
    expect(await saveCharacter(ownerId, { ...persona("voice-50"), active: false }, "archive")).toMatchObject({ ok: true });
    expect(await saveCharacter(ownerId, { ...persona("voice-0"), active: true }, "restore-again")).toMatchObject({ ok: true });
    expect((await ok(memberGet("characters"))).items[0].slug).toBe("voice-0");
  });

  test("derived slugs only create, explicit slugs update or archive, and display fields are single lines", async () => {
    const { ownerId, saveCharacter, memberGet } = await setup();
    const create = { name: "Blue Moon", role: "Host", instructions: "First line\nSecond line" };
    expect(await saveCharacter(ownerId, create, "create")).toMatchObject({ ok: true });
    expect(await saveCharacter(ownerId, create, "create")).toMatchObject({ ok: true });
    expect(await saveCharacter(ownerId, { ...create, name: "Blue! Moon", active: false }, "overwrite"))
      .toMatchObject({ ok: false, code: "character_slug_exists" });
    for (const [field, text] of [["name", "a\nb"], ["role", "a\rb"], ["bio", "a\u2028b"]]) {
      expect(await saveCharacter(ownerId, { ...create, slug: "blue-moon", [field]: text }, field))
        .toMatchObject({ ok: false, code: "invalid_tool_args" });
    }
    expect((await ok(memberGet("characters"))).items).toMatchObject([{ name: "Blue Moon", role: "Host" }]);
    expect(await saveCharacter(ownerId, { ...create, slug: "blue-moon", active: false }, "hide")).toMatchObject({ ok: true });
    expect(await saveCharacter(ownerId, create, "overwrite-hidden")).toMatchObject({ ok: false, code: "character_slug_exists" });
    expect((await ok(memberGet("characters"))).items).toEqual([]);
  });

  async function parkCharacter() {
    const f = await setup();
    for (const slug of ["lyra", "sol"]) {
      expect(await f.saveCharacter(f.ownerId, persona(slug), slug)).toMatchObject({ ok: true });
    }
    const turn = await ok(f.guidePost("turns", { text: "Draft", character: "lyra" }), 202);
    const b = f.bridge();
    const admit = await ok(b.call("admit"));
    const draft = await ok(b.tool(admit, "polynet_post", { channel: "general", text: "A draft" }));
    const id = draft.park.question_id;
    await ok(b.finish(admit, "", id));
    return { ...f, turn, path: `approvals/${id}/answer` };
  }

  test.each(["yes", "no"])("archiving a parked character expires a %s answer without posting or resuming", async answer => {
    const { t, ownerId, guidePost, saveCharacter, sent, path } = await parkCharacter();
    expect(await saveCharacter(ownerId, { ...persona("lyra"), active: false }, "hide")).toMatchObject({ ok: true });
    await denied(await guidePost(path, { answer }), "resource_not_found", 404);
    expect(sent).toHaveLength(1);
    await t.run(async ({ db }) => {
      expect(await db.query("communityInteractionRoots").collect()).toEqual([]);
      expect(await db.query("connectedAppGuideTurns").first()).toMatchObject({ status: "failed", errorCode: "resource_not_found" });
      expect(await db.query("communityGuideQuestions").first()).toMatchObject({ status: "declined", dropped: true });
      expect(await db.query("runtimeRuns").first()).toMatchObject({ status: "cancelled" });
    });
  });

  test("parked A permits B, but resuming A waits for B to finish and posts exactly once", async () => {
    const { t, guidePost, memberGet, path, bridge, sent } = await parkCharacter();
    await denied(await guidePost("turns", { text: "Second", character: "lyra" }), "guide_turn_active", 409);
    await ok(guidePost("turns", { text: "Hello", character: "sol" }), 202);
    const answer = () => guidePost(path, { answer: "yes" }, "approve");
    await denied(await answer(), "guide_turn_active", 409);
    const b = bridge(1);
    const admit = await ok(b.call("admit"));
    await denied(await answer(), "guide_turn_active", 409);
    expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toEqual([]);
    expect((await ok(memberGet("guide/approvals?character=lyra"))).items).toHaveLength(1);
    await ok(b.finish(admit));
    const result = await ok(answer(), 202);
    expect(result.status).toBe("done");
    expect(await ok(answer(), 202)).toEqual(result);
    expect(sent).toHaveLength(3);
    expect(await t.run(ctx => ctx.db.query("communityInteractionRoots").collect())).toHaveLength(1);
  });

  test("archiving during inference refuses tools but still settles the provider usage", async () => {
    const { t, guidePost, bridge, saveCharacter, ownerId } = await setup();
    await saveCharacter(ownerId, persona("lyra"), "create");
    await ok(guidePost("turns", { text: "Draft", character: "lyra" }), 202);
    const b = bridge();
    const admit = await ok(b.call("admit"));
    await saveCharacter(ownerId, { ...persona("lyra"), active: false }, "archive");
    expect((await b.tool(admit, "polynet_read", { path: "characters" })).status).toBe(403);
    expect((await b.tool(admit, "polynet_post", { channel: "general", text: "Draft" })).status).toBe(403);
    expect(await ok(b.finish(admit))).toMatchObject({ status: "cancelled" });
    await t.run(async ({ db }) => {
      expect(await db.query("communityGuideQuestions").collect()).toEqual([]);
      expect(await db.query("communityInferenceReceipts").first()).toMatchObject({ status: "settled" });
      expect(await db.query("cloudMessages").collect()).toHaveLength(1);
    });
  });

  test("Guide cursors bind the character and stable IDs preserve history across a slug change", async () => {
    const { t, guidePost, memberGet, bridge, saveCharacter, ownerId } = await setup();
    for (const slug of ["lyra", "sol"]) await saveCharacter(ownerId, persona(slug), slug);
    await ok(guidePost("turns", { text: "Question", character: "lyra" }), 202);
    const b = bridge();
    const admit = await ok(b.call("admit"));
    await ok(b.finish(admit, "Answer"));
    const page = await ok(memberGet("guide/thread?character=lyra&limit=1", true));
    expect(page.next_cursor).toBeTruthy();
    for (const edge of [true, false]) {
      const cursor = "cursor=" + page.next_cursor;
      expect((await ok(memberGet("guide/thread?character=lyra&" + cursor, edge))).items[0].text).toBe("Question");
      await denied(await memberGet("guide/thread?character=sol&" + cursor, edge), "invalid_cursor", 400);
      await denied(await memberGet("guide/thread?" + cursor, edge), "invalid_cursor", 400);
    }
    await t.run(async ({ db }) => {
      const character = (await db.query("communityCharacters").first())!;
      const thread = (await db.query("threads").first())!;
      const turn = (await db.query("connectedAppGuideTurns").first())!;
      expect(thread.characterId).toBe(character._id);
      expect(turn.characterId).toBe(character._id);
      await db.patch(character._id, { slug: "luna" });
    });
    await saveCharacter(ownerId, persona("lyra"), "new-lyra");
    expect((await ok(memberGet("guide/thread?character=lyra"))).items).toEqual([]);
    expect((await ok(memberGet("guide/thread?character=luna"))).items).toHaveLength(2);
    await ok(guidePost("turns", { text: "Continue", character: "luna" }), 202);
    expect(bridge(1).scope.threadId).toBe(b.scope.threadId);
  });
});
