---
title: "Building a Distributed LLM Inference Platform: From Request Routing to Worker Failure Recovery"
date: 2026-12-19
indexOrder: -1
description: "One Go gateway, two kinds of worker, and four seconds in which a dead worker still looked ready. A case study in streaming, admission control, and what failure experiments actually proved."
tags: [Distributed systems, AI infrastructure, Go, Reliability]
---

I killed an inference worker while it had two requests in flight. Nearly four seconds later, the gateway stopped sending it traffic. The next eight requests all reached the surviving worker. In the loaded interval around the kill, clients saw **87 errors**. Both numbers belong in the description of the same system: the routing decision recovered, but the requests that failed did not.

This is the engineering story behind a [runnable Go inference platform](https://github.com/harrisong/distributed-inference-platform). It serves JSON and streaming chat completions through a single endpoint, runs with either deterministic mock workers or a real vLLM model server, and includes experiments that let someone else challenge its behavior. The central design question was not how to generate a token. It was **when the gateway has enough information to promise a worker slot to a caller, and when that promise ends**.

## Why I built it

Calling a model on a laptop answered the easy question: can I get a completion? It didn't tell me what the *next* caller should see if the only worker is busy, being retired, or dead. Those situations can all look like a slow response from outside. Inside, they call for three different decisions: wait within a budget, choose another worker, or fail the request.

I started with a mock that echoes the last message. Its delay and failure frequency are configurable. That let me put a request in a known state, kill a process at the right moment, and verify which worker received the *next* request. I kept vLLM as a separate backend to answer a different question: do those same HTTP and streaming contracts work with real generation? The mock made the control-plane experiments reproducible; the GPU check kept me from mistaking a working mock for a working model integration.

## Architecture: who owns which decision?

```mermaid 1. Request path. The gateway reserves a slot on one eligible worker and proxies its response back to the client.
flowchart TD
    C[Chat client] -->|Chat request| API
    subgraph G[Go gateway]
      API[Chat API and proxy] --> A[Admission and scheduling]
    end
    A --> M[Mock worker]
    A --> V[vLLM worker]
```

```mermaid 2. Control path. The mock registers itself; the sidecar registers vLLM. The gateway probes the actual servers and uses the registry to decide eligibility.
flowchart TD
    M[Mock worker] --> R
    S[vLLM sidecar] --> R
    R[Gateway registry] -->|Readiness probe| MH[Mock /readyz]
    R -->|Health probe| VH[vLLM /health]
```

```mermaid 3. Monitoring path. Prometheus scrapes both services; Grafana queries Prometheus. Neither handles chat traffic.
flowchart TD
    F[Grafana] -->|Query| P[Prometheus]
    P -->|Scrape| G[Gateway metrics]
    P -->|Scrape| V[vLLM metrics]
```

The model server owns execution. The gateway owns assignment and the client connection. The control plane is a role **inside the gateway process**: registration, readiness, drain, and reconciliation all update the registry the scheduler reads. The vLLM sidecar lets an unmodified model server participate. It sends heartbeats, but neither chat requests nor generated text pass through it.

Putting the registry and assignment in one process gave me a useful invariant at low cost. Selection checks model compatibility, stream support, readiness and free capacity, then increments the worker's active count **under the same lock**. Drain closes admission under that lock too. A request wins the slot before the drain, or it sees the drain and cannot take the slot. The lock is released before network I/O. What this does *not* guarantee is that the worker stays alive between selection and the HTTP call. That's the gap the kill experiment exercises.

## Follow one streaming request

Both modes use `POST /v1/chat/completions`. Without `stream: true`, the worker produces a JSON completion. With it, the gateway forwards Server-Sent Events (SSE), flushing upstream reads to the client as they arrive. The slot belongs to the forwarding operation, not just to the call that obtains HTTP headers. Releasing it at the first `200 OK` would let a worker accumulate open streams while claiming to have spare capacity.

I tested this with a worker that sent the text `one` and then *could not finish* until the client released a gate. This arrangement distinguishes actual streaming from a fast, buffered response. The first content reached the client in **2.46 ms**, while the worker still held its slot. Releasing the gate delivered `two`, then `[DONE]`. Closing the client instead released the slot before the fixture was allowed to finish.

A separate run through Qwen2.5-0.5B-Instruct on vLLM 0.10.2, using an RTX 5070 Ti Laptop GPU, delivered `Tok` at **105.223 ms**, `yo` at **184.507 ms**, and `[DONE]` at **221.013 ms**. The first SSE event had no content. That's why I measured the first nonempty delta rather than claiming time to first header was time to first token. These are [client timestamps for one prompt](https://github.com/harrisong/distributed-inference-platform/blob/537355d/benchmarks/results/qwen-stream.json), not GPU latency percentiles.

## Readiness, heartbeats, and a deliberate drain

A worker registers its ID, URL, model and streaming capability. Before admitting it, the gateway probes the actual inference endpoint's service: `/readyz` for the mock and `/health` for vLLM. Roughly every three seconds a heartbeat triggers the same check. If the sidecar survives but vLLM dies, the probe fails. If the sidecar dies but vLLM survives, the heartbeat ages out instead. The default timeout is 15 seconds. In either case the registry keeps the worker visible for diagnosis but removes it from new-request routing.

Drain is an operator decision, not a failed health check. A heartbeat must not undo it. In one test I drained the only eligible worker while it was serving a 300 ms request. A new client received `503`; the existing client received `200` after **303.44 ms**. The registry then said `STOPPED`, with zero active assignments. The worker process was still running. `STOPPED` describes the gateway's relationship to that worker, not the operating system's process table.

## Capacity before scheduling policy

With the defaults, each worker can hold four assignments. If every compatible, ready worker is full, up to 32 callers can wait across all models. A full queue gets an immediate `429`; a waiter that cannot obtain a slot in two seconds also gets `429`, with a different reason. A known model with *no* ready compatible worker gets `503` instead. Adding queue places cannot revive a dead backend.

Only after finding eligible workers with capacity does the gateway apply one of three policies. Round-robin rotates over those candidates. Least-in-flight picks the smallest active count. Estimated-load scores a candidate using `(1 + active + share of same-model queue) × estimated service time`. The queue share is a heuristic, not a measurement of a GPU's internal queue. The configured estimates can be wrong. These distinctions explain a seemingly odd result below: round-robin did not split requests evenly because a saturated worker wasn't always a candidate.

## Failure injection: look at assignments, not just state labels

Four closed-loop clients sent chats with a 40 ms pause between replies. The workers delayed responses by 100 and 350 ms. I temporarily shortened the heartbeat timeout to four seconds and sent `SIGKILL` to the slower process after both workers had active assignments. Here's the evidence that traffic moved:

| Observation | Survivor dispatch count | Victim dispatch count | What it establishes |
|---|---:|---:|---|
| Loaded interval ended after exclusion | 88 | 87 | Clients saw 88 successes and 87 HTTP 502s in this interval. |
| Eight more requests after exclusion | 96 | 87 | All eight reached the survivor; none were assigned to the victim. |
| Replacement registered; four more requests | 98 | 89 | The reused worker ID served traffic again after readiness. |

`UNHEALTHY` was observed **3.993 s** after the kill. Starting the mock replacement at a new address took **13.7 ms** to observed `READY`. That's not a model-loading measurement, and the client polling timestamp isn't an independent timestamp for the scheduler's internal cutoff. The counters also don't identify the two interrupted requests individually. There are no transparent retries: a connection failure can't tell me whether the backend started generating, and replaying a half-delivered stream could duplicate text.

For contrast I sent **24 synchronized clients** to one healthy 180 ms worker with one slot, three queue places and a 260 ms queue-wait limit. Two calls completed; 20 failed because the queue was full and two because their wait expired. Queue depth peaked at three. The post-burst probe succeeded with zero queue wait. Both experiments produced client errors, but only one called for a readiness transition. In Grafana I'd distinguish them by comparing heartbeat age and worker readiness against queue wait, queue depth, and rejection counters. A short queue spike can disappear between Prometheus scrapes; the rejection counter still records its consequence.

## Benchmark: does a better placement decision help the caller?

I compared policies using the same loopback workload on WSL Linux, an AMD Ryzen AI 9 HX 370 and Go 1.22.2. Twelve clients made 20 non-streaming requests each. Each policy got a fresh gateway, one 10 ms mock, one 50 ms mock, four slots per worker and a 32-place shared queue. Five repetitions per policy produced **3,600 requests**. Each number below is the median of five per-run statistics, not a percentile calculated by pooling all observations.

| Policy | Requests/s | p50 / p95 / p99 (ms) | Mean queue wait (ms) | Fast / slow dispatches | Errors |
|---|---:|---:|---:|---:|---:|
| Round-robin | 343.5 | 20.00 / 59.01 / 74.08 | 7.37 | 192 / 48 | 0 |
| Least-in-flight | 331.1 | 21.04 / 58.46 / 77.47 | 7.35 | 194 / 46 | 0 |
| Estimated-load | 400.3 | 21.17 / 57.85 / 70.03 | 7.27 | 197 / 43 | 0 |

Estimated-load put slightly more work on the fast worker and had the highest median throughput in this setup. I wouldn't make it the production default from that table alone. The estimate matched the mock delay exactly, the policy order was fixed, and each run lasted less than a second. In an [earlier single run](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/benchmarks/results/mock-scheduling.csv), the same policy had *higher* throughput **and worse p99** than round-robin. A closed-loop client also slows its arrival rate when service slows. It cannot tell me what an externally driven burst would do. That's why the overload experiment has its own workload and why none of these requests/s numbers are labeled tokens/s.

## Reproduce the measurements

These commands use the revision behind the [recorded results](https://github.com/harrisong/distributed-inference-platform/blob/537355d/benchmarks/results/experiments.json). The CPU suite needs Linux, Go and Python 3. It starts isolated processes, kills only its own worker, and writes machine-readable results. The Compose test additionally needs Docker Compose, Bash, curl and jq.

```sh
git clone https://github.com/harrisong/distributed-inference-platform.git
cd distributed-inference-platform
git switch --detach 537355d
go test -race ./...
bash scripts/test-compose.sh
python3 benchmarks/experiments.py > experiments-local.json
```

Inspect `B.counts_after_detection` and `B.counts_after_8_probes` for redistribution, and `C.requests` for the two different `429` reasons. For the real-model path, use a GPU-enabled Docker engine and run the following separately. Wait until the registry shows `vllm-1` as `READY` before sending the prompt; gateway readiness alone could mean only the mock is ready.

```sh
docker compose --profile gpu --profile observability up --build -d
curl -s http://localhost:18080/internal/v1/workers
python3 benchmarks/qwen-stream.py > qwen-local.json
```

## What I would change next

**First, count completed streams, not just successful HTTP responses.** A fixture closed cleanly after one content event without sending `[DONE]`. The client correctly saw incomplete output and the slot was released, but the gateway counted `200`. I'd track the application-level completion marker across read boundaries without delaying forwarding, and record distinct outcomes for completion, upstream truncation and client cancellation. The gated fixture gives me a regression test for the thing I don't want that change to break: early delivery.

**Second, separate retirement from process management.** The gateway has a request deadline but no independent drain deadline, automatic deregistration or process shutdown. Restarting it also discards in-memory drain decisions. Before adding multiple gateway replicas, I'd define who owns a worker's desired state, how a replacement is distinguished from its predecessor, and what an operator should see if the grace period expires with a stream still open. Otherwise a routine restart could silently readmit a worker an operator deliberately removed.

**Third, challenge the scheduler with worse information.** I'd vary prompt and output lengths, intentionally misestimate backend speed, randomize policy order, and use longer open-loop runs alongside the closed-loop comparison. For real GPUs I'd report client time to first content, vLLM generation metrics, and queue wait separately. The current stack doesn't measure GPU utilization. Nor is the unauthenticated, loopback-oriented control plane ready for a shared deployment. The evidence supports a working local inference gateway with tested failure semantics; it does not establish high availability or production throughput.

### The five engineering notes

For the follow-up investigation, see [When inference fails](../inference-platform-failure-modes/): backend errors, incomplete streams, cancelled waiters, and what happened to a drained worker after a gateway crash.

1. [The streaming gateway](../inference-gateway-streaming/) — the slot lifetime and the test that forces early forwarding.
2. [Worker registration, readiness, and drain](../inference-worker-control-plane/) — who checks whom and when a worker can re-enter service.
3. [Scheduling under capacity constraints](../inference-scheduler-capacity/) — how eligibility changes even round-robin's distribution.
4. [The four-second failure window](../inference-worker-failure-window/) — the difference between restoring routing and rescuing an in-flight request.
5. [Throughput versus tail latency](../inference-throughput-tail-latency/) — what a short mock benchmark and a single GPU stream can each tell us.
