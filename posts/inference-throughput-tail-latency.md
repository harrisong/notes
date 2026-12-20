---
title: "Part 5: A faster inference benchmark can still have a slower p99"
date: 2026-12-19
description: "Reading a short mock scheduling benchmark alongside a real model's streaming timeline without confusing the two."
tags: [Benchmarking, Observability, AI infrastructure]
draft: false
---

In one scheduling run, estimated-load handled **406.4 requests/s** against round-robin's **353.3**. It also had a *worse* p99: **84.43 ms** against **69.17 ms**. A throughput headline would have hidden what happened to the slowest clients.

## What the clock includes

```mermaid
flowchart LR
    Send[Client sends] --> Wait[Admission and queue wait] --> Work[Worker executes] --> First[First content] --> End[Response complete]
```

The scheduling benchmark measures client send to completed JSON response. Twelve clients each make twenty requests, issuing their next request only when the last one finishes. That closed-loop design is useful for comparing policies, but it doesn't model a fixed arrival rate during a traffic spike. The 10 and 50 ms workers sleep instead of generating tokens. Their times are known to the estimator. Registration is outside the clock; the gateway queue is inside it.

Repeating each policy five times changed the p99 ordering: median *per-run* p99 was 70.03 ms for estimated-load and 74.08 ms for round-robin. That's not a pooled percentile. With only 240 requests per run, a handful of observations determine the tail. The runs took less than a second each. Keep the per-run numbers rather than promising a production ranking.

## A real stream measures something else

For a live system, the first question I'd ask about a rising p99 is **where did the request spend that time?** From the platform repo, `docker compose --profile observability up --build -d` starts the mock stack with Prometheus and a provisioned [Grafana dashboard](http://localhost:13000/d/inference). Add `--profile gpu` before `up` to collect vLLM metrics too.

Prometheus scrapes the gateway for end-to-end request duration, queue wait, queue depth, admission rejections, and per-worker in-flight counts. If queue wait rises while workers sit at their slot caps, clients are waiting for admission. If queue wait stays low but gateway latency rises, look at worker duration and vLLM's time-to-first-token histogram. The gateway includes response forwarding in worker duration; vLLM reports its own generation timings. Neither is a GPU utilization measurement. A short queue spike can fall between scrapes, so check the rejection counters as well as the depth graph. The [operator runbook](https://github.com/harrisong/distributed-inference-platform/blob/main/docs/runbook.md) connects these panels to the request ID in the gateway's structured logs.

On a laptop RTX 5070 Ti, a Qwen prompt asking for Japan's capital produced an empty initial event, `Tok` at 105.223 ms, `yo` at 184.507 ms, and `[DONE]` at 221.013 ms. Timing the first HTTP event would understate time to first **content**. The gap between those two client chunks is not a general per-token generation latency: buffering, transport, and how the server groups tokens all matter. It's one live interoperability measurement, not a GPU throughput benchmark.

[Single-run CSV](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/benchmarks/results/mock-scheduling.csv) · [Five-run report and reproduction commands](https://github.com/harrisong/distributed-inference-platform/blob/537355d/docs/experiments.md) · [Raw Qwen stream timing](https://github.com/harrisong/distributed-inference-platform/blob/537355d/benchmarks/results/qwen-stream.json).

Previous: [Part 4 measures the failure-detection window](../inference-worker-failure-window/). Next: [Part 6 tests what clients and workers see when inference fails](../inference-platform-failure-modes/).
