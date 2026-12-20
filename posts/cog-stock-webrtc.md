---
title: "One stock price, no coordinator"
slug: cog-stock-webrtc
date: 2026-12-19
indexOrder: 1
description: "How the company offices in Cog in a Corp preserve concurrent gains and losses using two counters per browser tab."
tags:
  - Distributed systems
  - WebRTC
---

**TL;DR:** Each tab shares its own cumulative gains and losses; every peer merges those counters and calculates the stock price locally.

In the first post, phones exchanged album metadata to discover missing photos, then sent the actual media bytes over WebRTC. Two phones could add two different photos, and the album kept both. In a multiplayer company office in [*Cog in a Corp*](https://harrisong.github.io/cog-in-a-corp/), players see just **one stock price**. How can two players move that number at the same time without one undoing the other?

## Share the contributions, not the quote

Suppose two tabs see the opening price of **$142.80**. One player earns the company $1.20 per share; another earns it $9.40. If they broadcast replacement prices, peers have to choose between `$144.00` and `$152.20`. Neither is right: the company earned both gains, so the price should be **$153.40**.

The game never asks which price was written last. Each live tab generates a writer ID and sends a `market` message containing one row: `{ writer, gains, losses }`. The numbers are cumulative **integer cents**, not the latest change. A positive move increases `gains`; a negative move increases `losses`. Neither counter goes backwards.

## What a peer does with a row

For the incoming writer ID, the receiver keeps the larger of the stored and incoming `gains`, and separately the larger of the two `losses`. Different writers have different rows, so their updates never compete for the same slot. This is a **positive-negative counter**: merge by maximum *within* each writer’s row, then sum *across* writers.

```mermaid Tab A's newer row arrives first. The older row and a duplicate arrive later. Neither changes the result.
sequenceDiagram
    participant A as Tab A
    participant B as Tab B
    Note over A: Gain 120 cents, then lose 500 cents
    Note over B: Gain 940 cents locally
    A->>B: A totals (120 gains, 500 losses)
    Note over B: Keep A (120, 500) alongside B (940, 0)
    A-->>B: Delayed A totals (120, 0)
    Note over B: Keep 500 losses. The delay cannot undo the loss.
    A-->>B: Duplicate A totals (120, 500)
    Note over B: Same maxima. Nothing to add twice.
    B->>A: B totals (940 gains, 0 losses)
    Note over A,B: Both compute 142.80 + 1.20 - 5.00 + 9.40 = 148.40
```

## Why not send the net?

Look at the two messages from A in the diagram. If they carried only a net balance, B would receive `−380` cents first and `+120` cents second. Did A just earn another $5, or did an old message arrive late? **The numbers alone can’t tell you.** Keeping the larger net gives `+120`. Keeping the last arrival also gives `+120`. Both erase a real $5 loss. With two counters, B can see exactly what the delayed message lacks: it reports zero cents lost, but B has already seen 500.

A single net *could* work if each writer attached a strictly increasing revision number. B could then keep `{ revision: 2, net: −380 }` and ignore `{ revision: 1, net: +120 }`. The game takes a different route: the two accounting totals already contain enough information to merge safely.

They are **not Lamport timestamps**. A logical clock advances to order events. These counters advance by the *amount of money* involved: a $5 loss adds 500 to `losses` and nothing to `gains`. When two writers act concurrently, nobody needs to decide which acted first. Each writer has a row; both contributions count.

## Where the price lives

Every peer keeps its own map of writer rows. When a row changes, the game updates a running net total by the difference from the previous row. The displayed quote is **opening price + net contributions**, with a **$10 floor**. The floor applies to the display, not to the counters, so peers get the same answer even if they saw gains and losses in different orders.

Rows are saved in browser storage under the company ID and writer ID. On entering an office, a tab loads its saved rows. When another peer joins, it sends that peer every row it knows, including contributions from writers who have left. Prices can differ while messages are in flight. **Once two peers have the same rows, they have the same price.** No peer has to be in charge of the ticker.

## What happened with 1,000 writers?

I ran the game’s actual market and office networking code in a browserless test. Each active tab connected directly to every other active tab over WebRTC. Discovery stayed in one process, and each tab had its own simulated browser storage. The harness checked the answers; it never sent a price to the peers.

Each writer made three moves: **+$1.20, −$5.00, +$9.40**. Its final row had **1,060 cents gained and 500 lost**, or **+$5.60 net**. That gives an expected closing quote we can calculate before running the game: `$142.80 + $5.60 × number of writers`.

| Distinct writers | Most tabs online at once | Opening quote | Verified closing quote |
| ---: | ---: | ---: | ---: |
| 32 | 32 | $142.80 | $322.00 |
| 201 | 12 | $142.80 | $1,268.40 |
| 1,000 | 12 | $142.80 | $5,742.80 |

Matching the price alone wasn’t enough: a missing gain and a missing loss could cancel out. The harness checked **every writer’s row on every active peer**, then replayed a stale row and a duplicate over the network and checked again. In the rotating runs, newcomers recovered past writers’ rows from an ordinary peer. After everyone disconnected, a fresh tab restored the same closing price from one tab’s saved rows alone.

The 32-writer run tested a simultaneous full mesh. The 1,000-writer run tested something different: whether a company still counts all 1,000 contributors correctly when at most 12 are around to remember them at any one time.

## Appendix: references

- [First post: PeerPhotos, a photo library with no server to trust](../peerphotos-deep-dive/)
- [CompanyMarket: counter merges, integer arithmetic, and the price floor](https://github.com/harrisong/cog-in-a-corp/blob/33e31a0462576085390cd94fe586d6dd12470f0e/src/company-market.ts)
- [CompanyWorld: writer IDs, market messages, local storage, and catch-up on join](https://github.com/harrisong/cog-in-a-corp/blob/33e31a0462576085390cd94fe586d6dd12470f0e/src/company-world.ts)
- [Game regression test: concurrent moves, a stale replay, and a duplicate](https://github.com/harrisong/cog-in-a-corp/blob/33e31a0462576085390cd94fe586d6dd12470f0e/src/company-market.test.ts)
- [Trystero: the WebRTC room transport](https://github.com/dmotz/trystero)
- [Coordinator-free load test: peer setup, replay checks, and quote verification](https://github.com/harrisong/cog-in-a-corp/blob/f30f0d268247879245cf8196fbef69bb403e7cf8/scripts/room-traffic-test.mjs)
