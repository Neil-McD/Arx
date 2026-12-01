import { describe, expect, test } from "vitest";

import type { CommunityInteractionRootBundle } from "../shared/cloudCommunityInteractionsGateway";
import type { CommunityActivityEvent } from "../shared/communityTypes";
import {
  groupInteractionFeed,
  resolveFirstUnreadRootId,
} from "../apps/web/src/components/groupInteractionFeed";

const BASE_MS = Date.parse("2026-08-14T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function arrival(id: string, userId: string, offsetMs: number): CommunityActivityEvent {
  return {
    id,
    community_id: "community-1",
    type: "member_joined",
    actor_user_id: userId,
    target_type: "membership",
    target_id: `membership-${id}`,
    target_title: null,
    created_at: new Date(BASE_MS + offsetMs).toISOString(),
  };
}

function root(id: string, offsetMs: number, actorUserId = `actor-${id}`): CommunityInteractionRootBundle {
  return {
    root: {
      id,
      actor_type: "human",
      actor_user_id: actorUserId,
      actor_agent_key: null,
      kind: "discussion",
      created_at: new Date(BASE_MS + offsetMs).toISOString(),
    },
  } as unknown as CommunityInteractionRootBundle;
}

describe("groupInteractionFeed member arrivals & unread splitting", () => {
  test("collapses all consecutive same-day arrivals with zero messages between them, and splits across days", () => {
    const segments = groupInteractionFeed(
      [],
      [
        arrival("a", "user-a", 0),
        arrival("b", "user-b", 2 * HOUR_MS),
        arrival("c", "user-c", 4 * HOUR_MS),
        arrival("d", "user-d", DAY_MS + HOUR_MS),
      ],
      BASE_MS,
    );
    const arrivals = segments.filter((segment) => segment.type === "member_arrivals");
    expect(arrivals).toHaveLength(2);
    expect(arrivals[0]).toMatchObject({ events: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    expect(arrivals[1]).toMatchObject({ events: [{ id: "d" }] });
  });

  test("a canonical interaction breaks an arrival group and preserves chronology", () => {
    const segments = groupInteractionFeed(
      [root("root-1", 5 * 60 * 1000)],
      [
        arrival("a", "user-a", 0),
        arrival("b", "user-b", 10 * 60 * 1000),
      ],
      BASE_MS,
    );
    expect(segments.map((segment) => segment.type)).toEqual([
      "day",
      "member_arrivals",
      "group",
      "member_arrivals",
    ]);
  });

  test("splits a same-author run cleanly at firstUnreadRootId so the New divider sits above the exact unread message", () => {
    const roots = [
      root("r1", 0, "alice"),
      root("r2", 30_000, "alice"),
      root("r3", 60_000, "alice"),
    ];
    const firstUnreadRootId = resolveFirstUnreadRootId(roots, BASE_MS + 15_000, "viewer");
    expect(firstUnreadRootId).toBe("r2");
    const segments = groupInteractionFeed(roots, [], BASE_MS + 120_000, { firstUnreadRootId });
    const groups = segments.filter((segment) => segment.type === "group");
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ bundles: [{ root: { id: "r1" } }] });
    expect(groups[1]).toMatchObject({ bundles: [{ root: { id: "r2" } }, { root: { id: "r3" } }] });
  });

  test("ignores non-arrival activity rows", () => {
    const resource = {
      ...arrival("resource", "user-a", 0),
      type: "resource_added" as const,
      target_type: "resource" as const,
    };
    expect(groupInteractionFeed([], [resource], BASE_MS)).toEqual([]);
  });
});
