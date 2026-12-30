# PLATFORM.md

## Purpose

Use this guide to explain Polynet and make product decisions. Check the [product documentation](docs/product/README.md) and runtime contracts before describing a capability as available.

## Platform Truth

Polynet helps founders run programmable communities and sell memberships. A community has one built-in agent. It can draw on shared answers, resources and accepted notes to help members within their permissions. Founders set the rules and can connect their own products through the SDK and their tools through the official MCP.

The outcome we want is a community that gets more useful with each contribution. Founders should be able to serve more paying members with less repetitive work. Measure time saved, questions resolved and member retention before claiming business results.

## Local and hosted direction

**Decision · 30 December 2026.** Make desktop the preferred place for daily work, keep private work local by default and preserve full participation through the web. Someone following a link on a phone should be able to pay, join and participate without installing anything.

**Today** the managed backend remains authoritative for users, communities, membership, entitlements, billing, shared history and community memory. The Mac preview supports a limited offline copy and separately authorized text posting. The [core contract](docs/core-contract.md) governs every accepted change.

**Target responsibilities** guide future work. They do not expand current permissions or establish feature availability.

| Job | Where it belongs |
|---|---|
| Find and join a community | Hosted discovery, public pages, sign-in, checkout, provider verification, access and payouts |
| Participate every day | Local reading, search, drafting and an explicit send queue on permitted copies. Full browser participation, including calls, media and administration |
| Think privately | Personal notes, files and on-device inference under the person's control. Make any transfer to a hosted model explicit, including with a personal API key |
| Decide what becomes shared | The service rechecks access at delivery, orders accepted changes and confirms each send once. A refused send stays recoverable. Revoking access cannot recall prior copies |
| Keep the community running | Hosted delivery, accepted knowledge, enabled community AI and approved recurring work continue while the founder's computer sleeps |
| Recover or leave | Test private recovery separately from a permission-aware owner backup. Verify a restore before claiming portability. Independent hosting comes later if founders want it. Distributed hosting is optional research |

In the proposed desktop workflow, a local agent can draft an answer from permitted material. The app must enforce review of the content and destination before sharing private work. Reading a file confers no permission to publish it. Community posts cannot grant tools or authorize spending. Keep hosted tools separate from local files and shell access. Scope agent grants by community, action and duration, with current authorization checked on each request.

## Core Mechanism

A member asks a question. A founder or another member shares a useful answer. Someone tries it and reports the result. The community can keep the answer, outcome and source together so its agent can help the next member. Private drafts and personal AI conversations stay outside that shared knowledge.

## What Builders Use Polynet For

- Sell access through a community link or connect an existing product and its membership rules.
- Give members a place to ask questions, take courses, join events and share results.
- Use the community agent to answer recurring questions and surface work that needs the founder's judgment.

## What Makes Polynet Different

Founders can program how their product and community work together. The same community rules apply across the browser, connected apps and agents. People can contribute what they learn without granting the community general access to their private work.

## How Polynet Helps a Builder Build a Business

A founder can turn expertise into a paid membership. Shared answers help members get value even when the founder is away. Track whether the next member gets a useful answer sooner and whether the founder spends less time repeating it.

Our pricing direction is to keep ownership and local use accessible and charge for managed services that save work, including hosted AI, unattended operations and commerce. Managed recovery is a future option. Existing pricing and entitlements remain unchanged.

## Collective Intelligence

Shared knowledge comes from permitted community activity, curated resources and accepted memory. Preserve sources and respect visibility when reusing an answer. A private exchange with a hosted agent still uses the hosted service. Never imply that a private conversation runs on the device or automatically teaches the whole community.

## Canonical Explanation

Polynet lets you run a paid community that learns from what members share. Connect your product, set the rules and let your community agent use past answers to help the next member.

## Explanation Guidance

Lead with what a founder or member can accomplish. Explain where work runs and who can see it. Distinguish the hosted product, limited Mac preview and roadmap. Reserve claims of local inference, complete recovery and independence for workflows that have passed the corresponding checks.

## Feature Truthfulness

If asked about a specific current feature, capability, or workflow:

- answer clearly if the information is known
- distinguish between what Polynet is designed for and what is already implemented
- do not overclaim
- if uncertain, say so plainly
