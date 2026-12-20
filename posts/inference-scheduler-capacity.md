---
title: "Part 3: Which worker gets the next inference request?"
date: 2026-12-19
description: "Why capacity filtering comes before round-robin, least-in-flight or estimated-load scoring."
tags: [Scheduling, AI infrastructure, Go]
draft: false
---

Two workers serve the same model. One has three requests in flight and takes about 10 ms per request. The other is idle but takes 50 ms. Which gets the next request? Counting assignments favors the idle worker. Estimating work can favor the busy one. Neither answer matters if the busy worker has already filled its last slot.

## Eligibility first, preference second

```mermaid
flowchart LR
    Request --> Match[Match model and stream capability]
    Match --> Ready[Keep ready workers]
    Ready --> Capacity[Keep workers with a free slot]
    Capacity --> Score[Choose by policy]
```

Round-robin rotates among *eligible* workers, not among every registered address. This explains an initially surprising result: even round-robin sent a median 192 of 240 requests to the fast worker. The fast worker re-entered the candidate set sooner. Least-in-flight took the smallest active count. Estimated-load multiplied the configured service-time estimate by one new assignment, current assignments, and a fractional share of waiting same-model requests. The queue is shared; this formula doesn't imply each GPU owns a queue.

## Where the estimate helps, and where it lies

The admission decision happens *before* any of the three scheduling strategies gets to choose. With the defaults, a worker can hold four assignments, including open streams. If every compatible, ready worker is full, the gateway lets up to 32 requests wait across all models. A 33rd waiter gets `429 queue full` immediately. An admitted waiter that cannot get a slot within two seconds gets `429 queue wait expired`. When a slot opens, waiters check eligibility again: a worker might have started draining while they waited. This bounds waiting inference work; it doesn't guarantee FIFO ordering or bound the memory of the entire HTTP server.

To compare `round-robin`, `least-in-flight`, and `estimated-load` without a GPU, run `go run ./cmd/scheduling-benchmark` in the platform repo. It sends the same request workload to each policy and prints worker distribution alongside latency, queue wait, throughput, and errors. That distribution answers a question throughput alone can't: *did the change actually move work to the other worker?*

With fixed 10 and 50 ms delays, four slots per worker, and estimates equal to the real delays, estimated-load reached a median 400.3 requests/s over five runs; round-robin reached 343.5. The experiment deliberately gives the estimator good information. A language model with changing prompt lengths and continuous batching need not behave like either mock. An overloaded worker isn't identified by a GPU sensor here: reaching its slot cap is sufficient to exclude it temporarily, without declaring it unhealthy.

[Read the selector](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/internal/platform/scheduler.go) · [Run the same comparison](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/docs/scheduling.md).

Previous: [Part 2 covers worker readiness](../inference-worker-control-plane/). Next: [Part 4 kills a worker while the scheduler is still sending it traffic](../inference-worker-failure-window/).
