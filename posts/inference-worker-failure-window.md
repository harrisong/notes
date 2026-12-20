---
title: "Part 4: When inference fails: a dead worker, an incomplete stream, and a forgotten drain"
date: 2026-12-19
description: "Killing a busy worker leaves a four-second routing window. Killing the gateway brings a drained worker back. Client responses and dispatch counts show what recovery means in each case."
tags: [Distributed systems, Reliability, Failure testing, AI infrastructure]
draft: false
---

I killed a busy worker and the gateway kept sending it traffic. Later I killed the gateway, left the workers running, and saw a deliberately retired worker receive a new chat. In the first experiment the registry remembered a worker for too long. In the second it forgot why a worker had been stopped. To understand both, I had to compare the registry with the requests clients actually made and the workers the gateway actually chose.

## Kill the worker before the gateway knows

Four clients sent non-streaming chats to two workers with 100 and 350 ms delays. Both workers had two active assignments when the slower process received `SIGKILL`. Its last successful heartbeat still looked fresh. No transport retry moved those calls to the survivor, and new requests could keep selecting the dead endpoint until its health state changed.

```mermaid
sequenceDiagram
    participant G as Gateway
    participant V as Victim
    participant S as Survivor
    G->>V: Assign while registry still says READY
    V--xG: Connection fails
    Note over G: Heartbeat expires, exclude victim
    G->>S: All eight post-exclusion probes
```

With a four-second timeout, the polling client observed `UNHEALTHY` after 3.993 seconds. The loaded interval contained 88 successes and **87 HTTP 502s**; the measurements don't identify the two interrupted requests individually. After exclusion I sent eight more chats. The survivor's dispatch count went from 88 to 96; the victim's remained at 87. A replacement registered under the same ID at a new address, passed readiness, and the next four calls split evenly. The counts show that routing recovered. They don't tell us how far the interrupted generations got.

I used a [second runner](https://github.com/harrisong/distributed-inference-platform/blob/5f4ae5b/benchmarks/failure-modes.py) to ask what else the registry could miss. It uses an HTTP backend whose readiness and inference responses I can control independently, a one-slot mock with a queue, and two mock workers that survive a gateway restart. I ran each setup three times on WSL Linux using fresh loopback listeners and temporary processes. None of the failure injections touched the GPU stack.

## No route: the client asks before the gateway can promise anything

These four new cases all failed before the fixture received an inference call. They should not send an operator down the same diagnostic path.

| Setup | Observed response | What the gateway knew |
|---|---|---|
| Chat sent to an empty registry | `503 no workers registered` | It could not serve any model. |
| Worker tried to register while its readiness probe returned 503 | `503 readiness failed` **to the registrant** | It had an address, but did not create a routable entry. |
| Registered JSON worker for `mock`; client requested `absent` | `404 unknown model` | The registry was populated but contained no registration for that model. |
| Same worker; client requested `mock` with `stream: true` | `503 no ready compatible worker` | The model existed; the requested capability did not. |

The particularly easy mistake is treating `GET /readyz` as a promise about Qwen. Gateway readiness means at least one worker is ready. It doesn't mean a particular model has loaded, or that a particular type of request has a route. During startup I look for the requested model, state **and streaming flag** in `GET /internal/v1/workers`. Increasing queue capacity doesn't help any of these four clients: there's no eligible worker whose slot could become free.

### A live heartbeat can report a dead backend

I first let the fixture pass its registration probe, then made only the health endpoint fail. The heartbeat HTTP request reached the gateway. Its reply was `503 readiness failed`; the existing worker became `UNHEALTHY`, and the next chat returned `503` without dispatch. Restoring the health response and sending another heartbeat returned `204` and made the worker `READY` again. Unlike an initially rejected registration, this entry stayed in the registry during the outage.

With vLLM, the sidecar sends the heartbeat but the gateway probes the model server directly. The experiment used a fixture, not a killed GPU process; it exercised the same distinction between a reachable heartbeat sender and a ready inference backend. Losing the sender entirely takes a different path: the gateway must wait for the last successful heartbeat to age out.

## What happens to a request that already has a queue place?

In a separate 24-client burst against a healthy one-slot worker, 22 clients received `429`, not the `502` seen after the worker kill. Twenty could not enter the three-place queue; two entered but waited too long. A shorter heartbeat timeout wouldn't have made that worker any faster. But what if a client gets into the queue and the only eligible worker drains while it waits?

I gave a 900 ms mock worker one slot and let a second client wait up to three seconds for it. Before closing a connection or changing the registry, I waited until the gateway reported a queue depth of one. That observation matters: without it, a `503` after a drain could just mean the second client arrived too late to enter the queue.

| Action while one request is active | What happened to the waiter | What happened to the active assignment |
|---|---|---|
| Close the queued client's connection | Depth returned to zero; no second dispatch appeared. There was no client left to receive a status. | Completed `200`. Total dispatch count was one. |
| Re-register the active worker ID | Registration returned `409 worker has active requests`. The test reused the same endpoint; even that registration did not overwrite the active entry. | Its original assignment remained intact. |
| Drain the only worker while the second request waits | The waiter woke, checked eligibility again, and received `503 no ready compatible worker`, not a queue timeout. | Completed `200`; the entry reached `STOPPED` with no extra dispatch. |

A queue place is permission to **wait**, not a reservation on a specific worker. Once the worker drained, making the queued caller wait out all three seconds would have delayed the same answer. Conversely, cancelling a waiter must not cancel the unrelated request that's using the slot. These cases test those properties through the normal client and registration endpoints.

There's a subtle measurement trap here. The runner records a missing `X-Queue-Wait-Us` response header as zero. The rejected drain waiter really did wait; I know because I observed `queue_depth == 1` before draining. Do not interpret zero in that failed client's result as proof of immediate rejection. Use the registry observation and the gateway queue histogram as well as the client timing.

## A ready worker can generate an unusable response

For these trials the worker passed readiness, advertised streaming, and stayed `READY`. I varied only the response from the inference handler. This isolates a limitation of readiness probes: they tell you the service passed a check, not that every answer conforms to the chat contract.

| Injected worker behavior | Client saw | Why the distinction matters |
|---|---|---|
| Returned HTTP `429` after accepting dispatch | `502 worker inference failed` | Worker-side overload is not surfaced as the gateway's own admission `429`. |
| Returned HTTP `500` | The same `502 worker inference failed` | The client cannot distinguish this from the preceding case by status or message. |
| Advertised an 80-byte JSON response, sent only `{"choices":`, then closed | `502 invalid worker response` | The gateway buffered the non-streaming body and could still replace it with an error. |
| Returned well-formed JSON `{"notice":"maintenance"}` with HTTP 200 | **`200` with that exact body** | JSON syntax passed. There was no `choices` array or assistant message. |
| Client requested a stream; worker returned `application/json` | `502 expected event stream` | The media-type check caught the mismatch before the client received streaming output. |

The first two outcomes have operational consequences. The gateway may see plenty of free slots while the backend rejects generation because of its own limits. A chart of gateway admission rejections alone misses that condition. Conversely, a single per-request 500 doesn't necessarily justify removing a worker that's successfully serving others. In these trials neither code triggered automatic eviction. I'd keep readiness and per-request failures as separate signals, but retain the upstream status category in telemetry so operators can distinguish them without logging prompt or response bodies.

The fourth outcome is the inverse problem: a green request counter and no usable answer. A client built around `choices[0].message.content` still fails. I'd test for the minimum response structure promised by the gateway while permitting extra provider fields. Syntactic validation alone is demonstrably insufficient; strict rejection of every unfamiliar field would be an unnecessary compatibility break.

## One deadline, two client-visible outcomes

I configured a **400 ms request deadline** and stalled the fixture for 700 ms. The only difference between the two tests was whether the worker sent a first event before stalling.

| Point at which time ran out | Three-trial observation | What was counted |
|---|---|---|
| Before upstream headers | JSON `504 worker timeout` after **402.01–402.64 ms** | Gateway request outcome `504`. |
| After `data: first` was flushed | HTTP **200**, first event, then end of body without `[DONE]` after **401.22–401.82 ms** | Gateway request outcome `stream_error`. |

The second result isn't an HTTP contradiction. Once the first bytes are flushed, the response status is on the wire. The gateway can't replace the status with 504 or substitute a new JSON error body. The worker slot returned to zero in both paths. That proves the gateway released capacity; it does **not** prove a model server stopped executing the instant the context was cancelled. The fixture itself can continue sleeping after the gateway has given up.

Compare that with the earlier premature-EOF test. The fixture emitted the first content and closed cleanly without an SSE `[DONE]` marker. The client again received an incomplete `200` stream, but the gateway metric in that case recorded **`200`**, not `stream_error`: a clean EOF looked like success to the transport layer. In a separate earlier disconnect test the client left after the first event, the outcome was `client_cancelled`, and both active streams and in-flight assignments went back to zero. Three superficially similar endings have three different meanings. A client that cares about complete answers should track the application-level completion marker rather than treating every EOF as success.

## Restarting the control plane changes the meaning of “stopped”

The gateway owns admission, registry and proxying in the same process. To test the consequences, I started two native mock workers, gave the gateway one slot per worker, and drained the faster worker before sending traffic. The remaining worker took a one-second request. With one request active and another visibly queued, I killed the gateway. Both worker processes stayed up. I then started a fresh gateway on the same address.

| Moment | What I observed in all three trials |
|---|---|
| Immediately before kill | Busy worker `READY` with one assignment; retired worker `STOPPED` with zero; queue depth one. |
| Old connections | **Both clients received `RemoteDisconnected`.** Neither received an HTTP error document. |
| First snapshot from the replacement gateway | Empty registry, zero ready workers, empty queue. |
| After the next worker heartbeats | Both workers registered again and were observed `READY` **2.992–3.000 s** after starting the replacement. |
| Before sending fresh chats | No completed dispatch counts on the new gateway; no observed replay. |
| Two fresh chats | Both returned `200`. One went to the worker that had been retired. |

This is a case where liveness recovery and operator intent point in opposite directions. A worker that survived a crash should normally reconnect. But it cannot infer from a missing registration whether the operator wants it back. The old gateway's drain decision died with the process. The mock's next heartbeat received “unknown worker,” so it registered again and passed a fresh readiness check. Neither component misread its local state. The cross-restart promise was never stored anywhere.

For maintenance today, wait until an explicit drain reaches zero in-flight requests and then stop the worker process. Don't leave it running and rely on `STOPPED` surviving a gateway restart. The earlier drain experiment also showed that a 600 ms request deadline cut off a two-second request with 504. That's a bound on **that request**, not an independent operator-configured grace period. There is no automatic deregistration or process shutdown.

## What I'd look at during an incident

When I [reran the queue tests with Prometheus and Grafana](https://github.com/harrisong/distributed-inference-platform/blob/93e47c1/docs/monitoring-experiments.md), the most instructive graph was flat. In all three queued-cancellation/drain trials, the registry reported one waiting request just before the fault, but Prometheus's maximum sampled queue depth was **zero**, even with 100 ms scrapes instead of the normal five seconds. Grafana correctly displayed the data Prometheus had. Neither could show a transient that was never sampled. The [timestamped samples, Grafana response frames, and client observations](https://github.com/harrisong/distributed-inference-platform/blob/93e47c1/benchmarks/results/monitoring/observations.json.gz) are kept together so that discrepancy is inspectable.

- **`503` while another model works:** inspect registrations for the exact model and streaming capability. Then check state and last successful heartbeat. A missing registration, a failed probe and an intentional drain call for different actions.
- **`429` during a burst:** compare queue depth and per-worker active counts with the queue-full and queue-expired counters. Scrapes can miss a brief queue spike. If there are `502`s instead, inspect backend logs too: this gateway translates an upstream 429 into a 502.
- **`200` but the UI has no answer:** for JSON, check whether a completion actually exists; for SSE, check whether the stream finished with `[DONE]`. Correlate the response's `X-Request-ID` with the structured gateway log. The active-stream gauge returning to zero says the handler ended, not that the answer was complete.
- **Everything drops at once, then workers recover:** check whether the gateway restarted before concluding both workers crashed. A counter reset, an empty registry and simultaneous client disconnects are consistent with the restart experiment. Recheck any intentionally drained worker. Request IDs are process-local and can repeat after restart; correlate them with time and process instance.

## Reproduce the tests and inspect the observations

The commands below use the revision containing the runner and data. Run on Linux with Go 1.22+ and Python 3.9+. No GPU is required. The runner uses real HTTP connections, builds the gateway and worker binaries into a temporary directory, and tears down its own listeners and child processes. It doesn't edit the running Compose deployment.

```sh
git clone https://github.com/harrisong/distributed-inference-platform.git
cd distributed-inference-platform
git switch --detach 5f4ae5b
go test -race -count=1 ./...
go vet ./...
python3 benchmarks/failure-modes.py > failures-local.json
python3 benchmarks/experiments.py > experiments-local.json
```

For the worker kill, check `B.before_kill` in `experiments-local.json` for the active assignments and `B.during_load_statuses` for client-visible failures. Compare the dispatch counts before and after the eight post-exclusion probes: the survivor's count grew by eight while the victim's stayed flat.

In `failures-local.json`, compare `trials[].worker_faults.midstream_timeout` with `before_headers_timeout`; the deadline is the same and the bodies differ. `queued_transitions` contains the waiter and registration outcomes. In `restart`, read `before`, `lost_clients`, `first_snapshot`, and `counts_after` in order. The [three recorded trials](https://github.com/harrisong/distributed-inference-platform/blob/5f4ae5b/benchmarks/results/failure-modes.json) include the client bodies and request IDs. The [earlier stream observations](https://github.com/harrisong/distributed-inference-platform/blob/5f4ae5b/benchmarks/results/experiments.json) provide the clean-EOF and client-disconnect comparisons. The numbers are loopback observations, not detection or recovery guarantees for a multi-host GPU deployment.

## What I would fix first

**Preserve retirement intent across gateway restarts.** This is the only tested path that sent new work to a worker the operator had explicitly taken out of rotation. Persist desired lifecycle state separately from observed liveness, and associate replacements with an explicit generation or resume decision. Keep the restart test: the surviving busy worker should recover, the retired worker should not receive a request, and lost client requests should still not be silently replayed.

**Distinguish a usable answer from a completed HTTP handler.** Validate the minimum JSON shape and track the SSE completion marker without delaying first-content forwarding. A change that fixes the success counter by buffering the whole stream would break the feature it was meant to measure. The existing gated-stream test, where the worker cannot finish until the client sees the first event, is the regression check I would keep beside the new cases.

**Expose why an assigned request failed.** Preserve bounded reason labels for upstream rejection, worker error, bad body, and deadline. Avoid inferring an unhealthy worker from one inference failure or automatically retrying ambiguous work. A change here should make the two indistinguishable `502` cases diagnosable before it changes routing policy.

The evidence is narrower than a production reliability claim. These trials did not measure GPU out-of-memory behavior, distributed registry consistency, or multi-host network partitions; the platform has a single in-memory control plane. What they *did* establish is where this implementation draws its boundaries: between waiting and assignment, readiness and correct inference, transport completion and a complete answer, and recovering capacity and preserving intent. Those are the boundaries I'd test again after any reliability change.

Previous: [Part 3 walks through worker selection](../inference-scheduler-capacity/). Next: [Part 5 examines throughput and tail latency](../inference-throughput-tail-latency/).
