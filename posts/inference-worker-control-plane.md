---
title: "Part 2: When should a worker be allowed back into rotation?"
date: 2026-12-19
description: "Registration, heartbeat probes and graceful drain in a small inference control plane."
tags: [Distributed systems, Go, Reliability]
draft: false
---

A worker can be in the registry without being eligible for a request. That distinction buys two useful behaviors: I can keep a dead worker visible for diagnosis, and I can stop new assignments to a healthy worker without interrupting its clients.

## Who checks whom?

The mock registers itself; for vLLM, a sidecar registers the model server's address. Every three seconds the sidecar sends a heartbeat. The gateway doesn't take the sidecar's word for it: it makes its own two-second probe to the registered server's `/health`. That catches a dead model server even if the sidecar is perfectly healthy. If heartbeats disappear entirely, the gateway instead expires the last successful heartbeat. Fifteen seconds is the default, not a universal answer to failure detection.

```mermaid
flowchart LR
    Sidecar -->|Heartbeat| Gateway
    Gateway -->|Readiness probe| vLLM
    Gateway -->|Eligible only if ready| Scheduler
```

## A healthy worker that should get no work

You can inspect both sides of the decision from the gateway. `GET /internal/v1/workers` shows the stable worker ID, model, last successful heartbeat, state, and active assignments. On registration the gateway probes the mock at `/readyz` or vLLM at `/health` **before** adding it as `READY`; registration alone is not enough. The Go process that accepts client chats also owns this registry. There is no separate control-plane database to bring up.

To retire a worker deliberately, send `POST /internal/v1/workers/{id}/drain`. A `204` acknowledges the change in admission policy. To decide whether it's safe to stop the container, look at `state` and `in_flight` in the registry rather than treating that HTTP response as proof that the last stream has ended.

Drain closes admission under the same lock used to assign slots. I ran it while a worker was servicing a 300 ms mock request. A new request saw `503` because there was no alternative; the existing request finished in 303.44 ms. At zero assignments the registry reported `STOPPED`. The process was still alive. Neither normal heartbeats nor a successful readiness probe should undo an operator's decision to drain.

The boundary matters if you're automating shutdown. Wait for zero active requests, then stop the process yourself. The registry does not deregister it automatically; a request deadline is not an independent drain timeout. And because the registry lives in memory, restarting the gateway loses the drain decision. [Lifecycle contract](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/docs/lifecycle-state-machine.md) · [Measured drain behavior](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/docs/section9-experiments.md).

Previous: [Part 1 follows a streaming request](../inference-gateway-streaming/). Next: [Part 3 compares ways to choose between ready workers](../inference-scheduler-capacity/).
