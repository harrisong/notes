---
title: "PeerPhotos: a photo library with no server to trust"
slug: peerphotos-deep-dive
date: 2026-12-16
description: "A shared photo album where the photos live only on the phones of the people in it. How the sync works, drawn out step by step, and what the design gives up to get there."
tags:
  - Architecture
  - Distributed systems
  - Local-first
  - Cryptography
---

Every shared photo album has to answer one question: **where does the copy live
while nobody is looking at it?**

Almost every product answers "on a server" — someone's datacentre, or the box in
your cupboard. [PeerPhotos](https://github.com/harrisong/peer-photos) answers
something stranger: *it lives on the phones of the people in the album, and
nowhere else.* There is no photo server to run, to pay for, or to trust.

That one constraint makes nearly every decision downstream non-obvious. Here is
how it works, in plain terms.

## The problem

Four phones, one trip, three hundred photos scattered across them. Today you
pick one of three bad options:

1. **Upload everything** to a company that keeps a readable copy forever, and
   pay for storage indefinitely.
2. **Run a server** — a machine, a disk, certificates, backups, and someone to
   fix it when it breaks.
3. **Send squashed copies through a chat app** and lose the originals.

But notice what is already true. Every phone involved *already holds the
original photos*, and *already has a way to reach the other phones.* The storage
problem is solved. What's missing is an agreement — a protocol — that lets those
phones show each other what they have.

```mermaid Two ways to share an album. On the left every photo passes through one place; on the right the copies move straight between the devices that already hold them.
flowchart LR
    subgraph usual ["Through a server"]
        direction TB
        P1["Mei's phone"] --> S(["A server"])
        P2["Sam's phone"] --> S
        P3["Ana's phone"] --> S
    end

    subgraph peer ["Straight between devices"]
        direction TB
        Q1["Mei's phone"] <--> Q2["Sam's phone"]
        Q2 <--> Q3["Ana's phone"]
        Q1 <--> Q3
    end

    usual ~~~ peer
```

:::takeaway
The whole idea in three words: **replication without custody.** Get the photos
onto everyone's device, without anyone — including whoever built the app — ever
holding a copy.
:::

## What lives on each device

Three applications exist — Android, iOS and a web app — and each one is a
separate, independent implementation of the same agreement. Roughly 44 Kotlin
files, 35 Swift, 34 TypeScript, with no shared code between them.

Each keeps a simple folder:

```text
catalog.json             what albums exist and what is in them
<fingerprint>.original   the exact photo bytes, untouched
<fingerprint>.jpg        a small thumbnail, made locally
```

The interesting part is the filename. A photo is not stored under
`IMG_4821.jpg`. It is stored under a **fingerprint of its own contents** — a
SHA-256 hash, a short string that changes completely if even one byte of the
photo changes.

```mermaid The same bytes always produce the same fingerprint, so a duplicate is never stored twice
flowchart LR
    A["photo sent by Mei"] --> H{{"SHA-256"}}
    B["the same photo,
    sent by Sam"] --> H
    H --> F["a3f9…2b7c.original
    stored once"]
```

Naming files this way buys three things at once:

- **Duplicates disappear.** The same photo arriving from two people is one file.
  Importing it again does nothing.
- **A malicious peer can't write where it shouldn't.** The sender doesn't get to
  choose the filename — the *receiver* calculates it from the bytes. A peer
  claiming its photo is called `../../etc/passwd` simply gets ignored.
- **Checking a photo is the same act as naming it.** Bytes are accepted only if
  they hash to the fingerprint that was asked for. There is no separate
  "verify" step to forget.

The apps also go out of their way to stay out of other clouds: on Android the
folder is marked as "never back this up", and on iOS it's excluded from iCloud.
Quietly syncing the vault to a cloud would undo the entire point.

One rule governs the order of writes: **save the photo first, then record it.**
A crash can leave a file on disk that nothing points at — harmless, reusable,
cleaned up later. The opposite order would leave a record pointing at a file
that doesn't exist, which is a broken library.

## How two phones actually sync

### Joining: a key, not an account

There are no user accounts, no sign-up, no directory of users. **An album is a
32-byte secret** — a random number. An invitation is that number plus the
album's name, packed into a link or a QR code.

Think of it as a physical key rather than a guest list. Whoever holds the key
can open the door, and nobody keeps a list of who has one. (That's a real
weakness, and I'll come back to it.)

Two nice consequences fall out:

- You can accept an invitation while the sender is asleep with their phone off,
  because joining is a purely local act. It creates an empty album and the
  ability to prove, later, that you belong.
- When an invitation travels as a web link, the key sits in the part of the URL
  *after the `#`* — the part browsers never send to the server. So an invitation
  page can be hosted anywhere without that host ever learning the key.

### Proving you belong

When two devices meet, neither sends the key. Instead each proves it has the
key, the way you'd prove you know a password without saying it:

1. One side sends a random number.
2. The other sends its own random number, plus a short code computed from both
   numbers **and** the secret key.
3. The first side checks that code, then sends one back.

Only something holding the real key can produce the right code. Both sides then
mix the key and the two random numbers together to produce **fresh encryption
keys for this conversation only** — a different one for each direction, so the
two sides can never talk over each other's encryption.

Everything after that is encrypted and authenticated. Replayed, reordered or
tampered-with data doesn't get detected after the fact — it fails to decrypt at
all.

There's also some deeply unglamorous plumbing that matters: every message is
preceded by its length, and that length is checked against a limit *before* any
memory is reserved. That one habit is the difference between a parser and a way
to crash someone's phone.

### The conversation

Once both sides trust each other, the sync is a short, predictable exchange.
Neither device is in charge; they take turns.

```mermaid One sync session: swap lists, each side pulls what it is missing, then both agree they are finished
sequenceDiagram
    autonumber
    participant M as Mei's phone
    participant S as Sam's phone

    M->>S: here is every photo I have in this album
    S->>M: here is mine
    Note over M,S: each side compares the two lists

    S-->>M: the photos Mei is missing
    M->>S: your turn
    M-->>S: the photos Sam is missing

    M->>S: done
    S->>M: done
```

That's the whole session. No central coordinator decides who has what — each
side simply compares the other's list to its own and asks for the difference.

### One photo at a time

Inside that session, each photo moves through a short pipeline. The last step is
the one I'd defend hardest.

```mermaid Moving one photo. The acknowledgement is sent only once the file is verified and safely on disk, so the sender never over-counts its copies.
flowchart LR
    B["the encrypted
    chunks arrive"] --> C{"right size?
    right fingerprint?"}
    C -- yes --> D["save the file,
    record it"]
    D -- "only now" --> E["acknowledge:
    sender may count
    two copies"]
    C -- no --> R["no acknowledgement:
    still one copy,
    retried later"]
```

**The sender does not believe a copy exists anywhere else until the receiver has
checked it, written it to disk, and recorded it.** If the fingerprint is wrong,
or the disk is full, or the app dies mid-write, no acknowledgement is sent — so
the sender keeps counting one copy and tries again later.

This is the discipline of a database write path, applied to a photo transfer.
It's also why the app can honestly tell you which of your photos exist in more
than one place: it never counts a copy it didn't see confirmed.

### Disagreeing without a referee

Two people can edit the same album while both are offline, on different
continents. When they finally meet, something has to decide whose version wins —
and there is no server to ask.

The trick is to make every change carry a **counter and a name**: "change number
7, by Mei's phone." Every device, whenever it changes something, takes the
highest counter it has ever seen for that album and adds one. When two devices
compare notes, the higher counter wins; if the counters tie, the device names
are compared alphabetically so both sides reach the *same* answer independently.

Each photo is tracked separately, so two people adding different photos never
conflict at all. Removals leave behind a marker saying "this was removed at
change 12" rather than just vanishing — otherwise a device that was offline
during the removal would helpfully add the photo back.

The genuinely interesting part is what is deliberately **left out** of the
shared state:

- **Favourites, archive, trash and your own caption edits never leave your
  device.** How you organise a shared album is nobody else's business.
- **The album key is never sent**, not even between members.
- **Face names are never shared.** Each member names their own people.

Most shared-album products replicate everything, which turns every private
gesture into a social act. Here the only shared fact is *which photos belong to
this album.*

The hardest case is deleting a photo for everyone. That needs a permanent
marker, strong enough that a device returning from two weeks offline can't
re-add the photo, and able to travel through *any* member rather than requiring
the person who deleted it to be online. Older app versions that predate the
feature are refused a completed sync in such albums, because they can't be
trusted to clean up the file. A system that admits a gap and stops is better
engineered than one that pretends.

## Five ways to reach a peer, one set of rules

Everything above is written against an abstract idea: "an encrypted stream of
bytes to the other device." Underneath sit five very different situations.

```mermaid Five network situations sit beneath one encrypted stream, so the sync rules are written only once
flowchart TB
    R["The sync rules
    lists, chunks, fingerprints,
    acknowledgements, deletions"]
    R --> E["One encrypted
    stream of bytes"]
    E --> T1["same Wi-Fi,
    direct socket"]
    E --> T2["internet,
    direct link"]
    E --> T3["Wi-Fi with
    no internet"]
    E --> T4["public rooms,
    introductions only"]
    E --> T5["your own relay,
    forwards bytes blindly"]
```

**Same Wi-Fi.** The phones find each other by shouting on the local network, the
way printers do, and then open a direct connection. No internet, no service, no
account.

**Over the internet, directly.** A peer-to-peer connection between the two
devices, with chunks of photo fed in at a rate the connection can actually
absorb.

**Wi-Fi with no internet at all.** My favourite. One phone becomes the
introduction service for the local network, and the apps refuse any address that
isn't a local one. Two phones on a café access point with the uplink unplugged
will still sync, contacting nothing whatsoever.

**Public rooms, for introductions only.** Peers meet in a public room whose name
is derived from the album key, so the room looks like meaningless noise to
everyone else. The room is used to exchange "here's how to reach me" and nothing
more — no photo ever passes through it.

**Your own relay.** A small service you can run that pairs exactly two devices
and forwards bytes it cannot read. No database, no files, no history. What it
*can* see is written down rather than glossed over: IP addresses, how much was
transferred and when. It cannot see album names, filenames or photos. A real
privacy leak, labelled as one.

:::note
Five network situations, one sync implementation. Adding a new path never
touches lists, chunks, fingerprints, acknowledgements or deletions — which is
why there are no path-specific sync bugs to hunt.
:::

## The features that usually need a cloud

Grouping photos by who's in them is the standard argument for sending everything
to a server. Here it runs on the phone: the platform's own detector finds faces,
a bundled model turns each face into a list of numbers, and faces with similar
numbers are grouped together.

The matching is deliberately cautious — it would rather leave two groups
unmerged than merge the wrong people — and any correction you make always beats
the automatic guess.

Three details make it more than a checkbox:

1. **Names and face data never leave the device.** There is no shared face
   index, which is both a privacy property and a deliberate refusal of the
   feature that makes cloud photo services uncomfortable.
2. **A late result can't resurrect a deleted photo**, because writing an
   annotation re-checks that the photo still exists.
3. **Nobody trusts anyone else's analysis.** Each device analyses its own copy.
   More battery, zero delegated trust.

The honest cost is accuracy. A large model on a server with a global index will
do better. That's the trade, stated as one.

## Where it sits

The landscape, with the trade-offs laid flat:

| | Google Photos | Immich | Ente | Syncthing | PeerPhotos |
| --- | --- | --- | --- | --- | --- |
| Photos held by | Provider | Your server | Provider (encrypted) | Your devices | Members' devices |
| Provider can read them | Yes | n/a | No | n/a | No service exists |
| Always-on machine needed | Theirs | Yours | Theirs | Optional | None |
| Recurring cost | Storage tier | Hardware + power | Subscription | None | None |
| Works when others are offline | Yes | Yes | Yes | Partly | **No** |
| Syncs in the background | Yes | Yes | Yes | Yes | **No** |
| Can you revoke access | Per account | Per account | Per account | Per device | **No** |
| Search | Cloud, semantic | Server, semantic | On-device, semantic | None | On-device, names and text |

Read the last three rows as the price of the first four. Nothing in that table
is better than everything else in it. Which column you want depends on whether
your real constraint is a bill, a machine to maintain, or a copy of your photos
you can never delete.

## What it can't do

A write-up that only admires the design isn't worth much, so:

**Syncing happens while the app is open.** Phones suspend background work, and
the project chose to say so plainly rather than fake it. The consequence is
real: syncing is something you do, not something that happens to you.

**Invitations can't be taken back.** A key that anyone can use is exactly what
makes joining pleasant — no account, works offline, one link — and exactly why a
leaked link is permanent. Giving each member their own identity is the biggest
outstanding change.

**One big file listing the whole library won't scale.** Fine for a few thousand
photos, hopeless at sixty thousand. A proper local database is the unavoidable
next step.

**There are hard ceilings.** 50 MB per photo, one transfer at a time, and an
interrupted file restarts rather than resuming where it stopped.

**Availability is the premise, not a bug.** If every member loses the file, the
photo is gone. The app shows you what it *last saw* — "someone told me they had
this" — not a live audit. The project's own README says it better than I could:

> Losing every copy loses the photo; "joined album" does not mean "backed up."

## What's worth stealing

Whether or not you'd use the app, these generalise:

1. **Define one clean channel, then write the network paths beneath it.** Five
   situations, one implementation.
2. **Only acknowledge after a verified, durable write.** Your bookkeeping must
   never run ahead of the disk.
3. **Name things by their contents.** Deduplication, integrity and safety for
   the price of one hash.
4. **Check lengths before you allocate.** Limits and timeouts belong in the
   design document, not in a later security advisory.
5. **Keep private state private by design**, not by accident.
6. **Write down what your design cannot do.** It's what makes the rest of the
   claims believable.

PeerPhotos isn't going to replace anyone's cloud, and it isn't trying to. What
it shows is narrower and more useful: a shared photo album — invitations,
conflict resolution, deletions, face grouping, five network paths — can be built
with **no server in the middle at all**, and the trade-offs can be stated
plainly enough that a person can decide for themselves whether they want them.

---

*Source: [github.com/harrisong/peer-photos](https://github.com/harrisong/peer-photos)
(Apache-2.0). The web app runs at
[harrisong.github.io/peer-photos](https://harrisong.github.io/peer-photos/), and
the full protocol is specified in the repository's `docs/` directory.*
