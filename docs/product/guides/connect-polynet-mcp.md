---
id: product.guide.connect_polynet_mcp
title: Connect Polynet MCP
audience: builder, member, llm
status: alpha-current
last_verified: 2026-11-25
---

# Connect Polynet MCP

## Goal

Connect your own AI harness to the official Polynet MCP provider without
copying credentials or weakening community access controls.

Anyone can connect. In each community you belong to, your AI gets the lens
of your role there: a member reads what members see and writes their own
posts, reactions and lesson progress; a moderator also reviews join requests
and removes posts; an owner or admin also gets the builder lens.

## Setup

1. Sign in to Polynet.
2. Open Settings → Account or complete the onboarding MCP handoff.
3. Copy the Polynet MCP setup packet.
4. Configure it in the external harness.
5. Complete Polynet OAuth in the browser.
6. Start a fresh harness session if the client does not reload MCP state.
7. Call `polynet_list` at `/`, follow the returned `communities/` path, and
   explicitly open a community you belong to.

## Tool Surface

The official provider exposes three general read tools (`polynet_list`,
`polynet_read`, `polynet_search`) plus named action tools scoped to the
authenticated person's role. Every tool routes through the same canonical
authorization, rate limits, and idempotent receipts.

## Find a guide with your agent

Ask your connected agent to find the guide for a task, such as verifying a paid
membership. The public reader at [Polynet Docs](https://www.polynet.ai/docs)
has a **Copy for agent** button for sharing a specific guide or section.

1. Call `polynet_list` at `/` and follow the returned `/docs/` directory.
2. Use `polynet_search` there with a short query, or list the directory to see
   every guide. Search results include the section link and its Markdown path.
3. Pass the result’s `path`, `offset` and `limit` to `polynet_read` for that section.
   If the revision changes, search again. To read the full guide, start with
   just the path and follow `next_offset` until complete. Cite the section link.

An agent without MCP can start at [llms.txt](https://www.polynet.ai/llms.txt)
and fetch the linked Markdown. Public guides describe the product. Checking
a particular community's plans or settings requires a separate authorized read.

## Authority Boundary

The setup packet identifies the Polynet provider. It does not grant community
access. The server derives the authenticated user and revalidates
community membership, entitlements, role, and capabilities for every tool
call.

## Rules

1. Never paste a bearer token into Polynet or the setup packet.
2. Never treat `workspace_context_id` as authority.
3. Use only the official Polynet endpoint.
4. Do not configure third-party MCP servers inside Polynet.
5. Treat a successful OAuth handoff and an authorized tool call as separate
   proofs.
6. Discover paths and versioned capabilities before writing or calling.

## Related Concepts

- `polynet-mcp`
- `community-lens`
- `entitlement`
- `resource`
