---
title: "Part 4: The four seconds after an inference worker dies"
date: 2026-12-19
description: "Killing one of two busy workers exposes the difference between eventual recovery and uninterrupted service."
tags: [Failure testing, Distributed systems, Reliability]
draft: false
---

The most informative number in my failover experiment wasn't the number of requests that succeeded after recovery. It was **87**: the number of `502` responses during the loaded interval that included the detection window.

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

With a four-second timeout, the polling client observed `UNHEALTHY` after 3.993 seconds. The loaded interval contained 88 successes as well as the 87 failures; the measurements don't identify the two interrupted requests individually. After exclusion I sent eight more chats. The survivor's dispatch count went from 88 to 96; the victim's remained at 87. A replacement registered under the same ID at a new address, passed readiness, and the next four calls split evenly.

## Don't confuse failure with overload

To repeat the kill rather than take the chart on trust, run these commands from the platform repository on Linux with Go and Python 3:

```sh
go test -race ./...
python3 benchmarks/experiments.py > experiments-local.json
```

The first command checks routing, lifecycle and admission behavior under Go's race detector. The second launches isolated gateway and worker processes, waits for both workers to have active assignments, then kills one. Check `B.before_kill` for those assignments, `B.during_load_statuses` for client-visible failures, and the dispatch counts before and after the eight post-exclusion probes. That last comparison matters: seeing `UNHEALTHY` in a registry is weaker evidence than showing the victim's count stopped growing while the survivor's grew by eight.

In a separate 24-client burst against a healthy one-slot worker, 22 clients received `429`, not `502`. Twenty could not enter the three-place queue; two entered but waited too long. Those errors call for different operator responses. A shorter heartbeat timeout wouldn't have made that worker any faster.

[Reproduce both experiments](https://github.com/harrisong/distributed-inference-platform/blob/537355d/benchmarks/experiments.py) · [Inspect the counters and status samples](https://github.com/harrisong/distributed-inference-platform/blob/537355d/benchmarks/results/experiments.json).

Previous: [Part 3 walks through worker selection](../inference-scheduler-capacity/). Next: [Part 5 looks at what throughput and tail latency tell us](../inference-throughput-tail-latency/).
