type OperatorRoleRow = {
  role?: unknown;
  active?: unknown;
};

export async function isActivePlatformOwner(
  ctx: any,
  userId: any,
): Promise<boolean> {
  const rows = (await ctx.db
    .query("operatorRoles" as any)
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .collect()) as OperatorRoleRow[];
  const activeRows = rows.filter((row) => row.active === true);
  return activeRows.length === 1 && activeRows[0]?.role === "owner";
}

// The complimentary plan follows ownership. Receiving a plan is never
// itself evidence of ownership.
export const hasPlatformOwnerComplimentaryAccess = isActivePlatformOwner;
