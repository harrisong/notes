---
title: "Building a chat gateway: the request isn't over when the headers arrive"
date: 2026-12-19
description: "Following one streaming completion through a Go gateway, from slot reservation to the final SSE marker."
tags: [Go, AI infrastructure, Streaming]
draft: false
---

The first version of my inference gateway had an easy definition of success: a mock worker returned a JSON object and the client read it. Then I added streaming. HTTP could now say `200 OK` while the model still had most of its answer left to generate.

## A slot belongs to the whole response

The client posts to `/v1/chat/completions`. The gateway validates its supported subset, assigns a request ID, and finds a ready worker serving that model. For `stream: true`, it also requires streaming capability. It reserves a slot before releasing the registry lock. A second client making the same decision cannot claim that slot in the gap between selection and dispatch.

```mermaid
sequenceDiagram
    Client->>Gateway: Chat request, stream=true
    Gateway->>Worker: Reserve slot and forward request
    Worker-->>Gateway: First SSE data
    Gateway-->>Client: Flush without waiting for completion
    Worker-->>Gateway: Remaining data and DONE
    Gateway-->>Client: Forward and release slot
```

To test flushing, I used a worker that *could not finish*: it sent `one` and waited for the client to release a gate. If the proxy buffered the whole body, both ends would wait. Instead the client saw `one` after 2.46 ms while the worker still held the slot. That's a stronger test of streaming behavior than two chunks arriving close together. Separately, a real Qwen response delivered `Tok`, then `yo`, then `[DONE]`.

## The incomplete success

When the fixture closed the connection after `one`, the client received no `[DONE]`. The slot was released correctly, but the request metric still recorded `200`: clean transport EOF is not proof of application-level completion. A retry here could duplicate text the client has already displayed. This gateway doesn't attempt one.

[Read the proxy](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/internal/platform/gateway.go) and [repeat the gated-stream experiment](https://github.com/harrisong/distributed-inference-platform/blob/4e1a721/docs/section9-experiments.md).
