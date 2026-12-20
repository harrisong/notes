---
title: "Part 1: Building a chat gateway: the request isn't over when the headers arrive"
date: 2026-12-19
description: "Following one streaming completion through a Go gateway, from slot reservation to the final SSE marker."
tags: [Go, AI infrastructure, Streaming]
draft: false
---

The first version of my inference gateway had an easy definition of success: a mock worker returned a JSON object and the client read it. Then I added streaming. HTTP could now say `200 OK` while the model still had most of its answer left to generate.

## One endpoint, two response formats

First, here's the non-streaming path. From the [platform checkout](https://github.com/harrisong/distributed-inference-platform), start the Go gateway and its deterministic mock worker, then send a chat request:

```sh
docker compose up --build -d
curl -sS http://localhost:18080/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock","messages":[{"role":"user","content":"hello"}]}'
```

The JSON response contains `choices[0].message.content`: `mock: hello`. Add `"stream":true` to the request and use `curl -N` to see incremental output instead. For real inference, start Compose with `--profile gpu`, wait for `vllm-1` to report `READY`, and change `model` to `qwen`. The client URL stays the same. The gateway calls the mock's internal inference endpoint or vLLM's chat endpoint according to the worker's registration. “OpenAI-compatible” here means this [documented chat subset](https://github.com/harrisong/distributed-inference-platform/blob/main/docs/api-contracts.md), not every OpenAI option: unsupported fields such as `tools` and `temperature` are rejected.

## Terminology: what does “SSE data” mean?

**Server-Sent Events (SSE)** let the worker send updates over one HTTP response while the model is still generating its answer. In the diagram below, “First SSE data” means the first event the worker sends to the gateway. It can carry metadata before any visible text arrives.

When Qwen answered “Tokyo,” the content updates and completion marker looked like this (simplified):

```text
data: {"choices":[{"delta":{"content":"Tok"}}]}

data: {"choices":[{"delta":{"content":"yo"}}]}

data: [DONE]

```

`data:` carries the event payload; a blank line ends the event. The gateway forwards the stream, and the client appends each `delta.content` as it arrives: first `Tok`, then `Tokyo`. `[DONE]` is the OpenAI-compatible chat API's completion marker, not a requirement of SSE itself.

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

Next: [Part 2 explains how a worker earns a place in the routing pool](../inference-worker-control-plane/).
