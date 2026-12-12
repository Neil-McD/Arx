import { internalMutation } from "./_generated/server";
import { sha256Hex } from "./communityCheckoutBuyer";
import { v } from "convex/values";

const principalKindValidator = v.union(
  v.literal("community_agent_for_member"),
  v.literal("external_mcp"),
  v.literal("community_agent"),
  v.literal("community_app"),
);

const mutatingToolNameValidator = v.union(
  v.literal("polynet_write"),
  v.literal("polynet_call"),
);

export const CANONICAL_OPERATION_LEASE_MS = 60_000;

function newAttemptToken(): string {
  return `canonical_attempt:${crypto.randomUUID()}`;
}

// Scope all three phases identically, even across session renewal.
export async function receiptScope<T extends {
  connectedAppId?: string; communityId: string; userId: string; principalKind: string; idempotencyKey: string;
}>(args: T) {
  if (args.connectedAppId === undefined) return args;
  if (!args.connectedAppId || args.principalKind !== "community_app") throw new Error("invalid_connected_app_scope");
  const hash = await sha256Hex(JSON.stringify([
    args.connectedAppId, args.communityId, args.userId, args.idempotencyKey,
  ]));
  return { ...args, idempotencyKey: `appv1:${hash}` };
}

export async function findReceipt(ctx: any, args: {
  connectedAppId?: string;
  communityId: any;
  userId: any;
  principalKind: "community_agent_for_member" | "external_mcp" | "community_agent" | "community_app";
  toolName: "polynet_write" | "polynet_call";
  idempotencyKey: string;
}) {
  const lookup = (principalKind: string) => ctx.db
    .query("polynetCanonicalOperationReceipts" as any)
    .withIndex("by_scope_key", (q: any) =>
      q
        .eq("communityId", args.communityId)
        .eq("userId", args.userId)
        .eq("principalKind", principalKind)
        .eq("toolName", args.toolName)
        .eq("idempotencyKey", args.idempotencyKey),
    )
    .first();
  const row = await lookup(args.principalKind);
  if (row && row.connectedAppId !== args.connectedAppId) throw new Error("idempotency_key_conflict");
  return row;
}

export const reserveCanonicalOperationReceiptInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    communityId: v.id("communities"),
    userId: v.id("users"),
    principalKind: principalKindValidator,
    toolName: mutatingToolNameValidator,
    idempotencyKey: v.string(),
    requestFingerprint: v.string(),
  },
  handler: async (ctx, input) => {
    const args = await receiptScope(input);
    const existing = await findReceipt(ctx, args);
    if (existing) {
      if (existing.requestFingerprint !== args.requestFingerprint) {
        return {
          ok: false,
          code: "idempotency_key_conflict",
          message:
            "This idempotency key was already reserved for a different request.",
        };
      }
      if (existing.status === "completed") {
        return {
          ok: true,
          status: "completed",
          result: existing.result ?? null,
        };
      }
      const nowMs = Date.now();
      const leaseExpiresAt =
        typeof existing.leaseExpiresAt === "number"
          ? existing.leaseExpiresAt
          : existing.updatedAt + CANONICAL_OPERATION_LEASE_MS;
      if (existing.status === "executing" && leaseExpiresAt > nowMs) {
        return {
          ok: false,
          code: "operation_in_progress",
          message:
            "This operation is already executing. Retry after its lease expires.",
          retryAfterMs: leaseExpiresAt - nowMs,
        };
      }
      const attemptToken = newAttemptToken();
      const nextLeaseExpiresAt = nowMs + CANONICAL_OPERATION_LEASE_MS;
      const attemptCount =
        (typeof existing.attemptCount === "number"
          ? existing.attemptCount
          : 1) + 1;
      await ctx.db.patch(existing._id, {
        status: "executing",
        attemptToken,
        attemptCount,
        leaseExpiresAt: nextLeaseExpiresAt,
        updatedAt: nowMs,
      });
      return {
        ok: true,
        status: "executing",
        attemptToken,
        attemptCount,
        leaseExpiresAt: nextLeaseExpiresAt,
        reclaimed: true,
      };
    }
    const nowMs = Date.now();
    const attemptToken = newAttemptToken();
    const leaseExpiresAt = nowMs + CANONICAL_OPERATION_LEASE_MS;
    await ctx.db.insert("polynetCanonicalOperationReceipts" as any, {
      ...args,
      status: "executing",
      attemptToken,
      attemptCount: 1,
      leaseExpiresAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    return {
      ok: true,
      status: "executing",
      attemptToken,
      attemptCount: 1,
      leaseExpiresAt,
      reclaimed: false,
    };
  },
});

export const completeCanonicalOperationReceiptInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    communityId: v.id("communities"),
    userId: v.id("users"),
    principalKind: principalKindValidator,
    toolName: mutatingToolNameValidator,
    idempotencyKey: v.string(),
    requestFingerprint: v.string(),
    attemptToken: v.string(),
    result: v.any(),
  },
  handler: async (ctx, input) => {
    const args = await receiptScope(input);
    const existing = await findReceipt(ctx, args);
    if (!existing) {
      throw new Error("polynet_operation_receipt_reservation_missing");
    }
    if (existing.requestFingerprint !== args.requestFingerprint) {
      throw new Error("idempotency_key_conflict");
    }
    if (existing.attemptToken !== args.attemptToken) {
      throw new Error("polynet_operation_attempt_not_owner");
    }
    if (existing.status === "completed") {
      return {
        ok: true,
        deduped: true,
        result: existing.result ?? null,
      };
    }
    if (existing.status !== "executing") {
      throw new Error("polynet_operation_attempt_not_active");
    }
    await ctx.db.patch(existing._id, {
      status: "completed",
      result: args.result,
      leaseExpiresAt: undefined,
      updatedAt: Date.now(),
    });
    return { ok: true, deduped: false, result: args.result };
  },
});

export const failCanonicalOperationReceiptInternal = internalMutation({
  args: {
    connectedAppId: v.optional(v.string()),
    communityId: v.id("communities"),
    userId: v.id("users"),
    principalKind: principalKindValidator,
    toolName: mutatingToolNameValidator,
    idempotencyKey: v.string(),
    requestFingerprint: v.string(),
    attemptToken: v.string(),
    errorCode: v.string(),
    errorMessage: v.string(),
  },
  handler: async (ctx, input) => {
    const args = await receiptScope(input);
    const existing = await findReceipt(ctx, args);
    if (!existing) {
      throw new Error("polynet_operation_receipt_reservation_missing");
    }
    if (existing.requestFingerprint !== args.requestFingerprint) {
      throw new Error("idempotency_key_conflict");
    }
    if (existing.attemptToken !== args.attemptToken) {
      throw new Error("polynet_operation_attempt_not_owner");
    }
    if (existing.status === "completed") {
      return { ok: true, status: "completed" };
    }
    if (existing.status === "failed") {
      return { ok: true, status: "failed" };
    }
    const nowMs = Date.now();
    await ctx.db.patch(existing._id, {
      status: "failed",
      leaseExpiresAt: undefined,
      lastErrorCode: args.errorCode.trim().slice(0, 120),
      lastErrorMessage: args.errorMessage.trim().slice(0, 1_000),
      failedAt: nowMs,
      updatedAt: nowMs,
    });
    return { ok: true, status: "failed" };
  },
});
