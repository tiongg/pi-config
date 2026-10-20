# Performance axis

**Question:** does the diff make something slower, heavier or less scalable at realistic data sizes and load, in a way that matters?

Finding prefix: `PRF`. Kinds: `regression` (traced or measured cost increase on a real path), `scalability` (fine today, degrades as data or load grows), `concern` (suspicion not yet confirmed). If nothing on the diff's paths can be costly (docs, copy, simple config), say so and stop.

## What to review

- **Data access:** N+1 queries, queries inside loops, new query shapes without a usable index, fetching whole tables or collections without limits or pagination, selecting far more columns or rows than used.
- **Algorithms and data structures:** quadratic or worse work over collections that can grow, repeated linear lookups where a map or set would do, redundant recomputation, sorting or serialising more than needed.
- **I/O:** blocking calls on request paths or the event loop, sequential awaits that could run in parallel, missing timeouts, chatty network calls, unbounded fan-out or queues.
- **Memory:** large files or result sets loaded fully into memory, unbounded caches or buffers, listeners, timers or subscriptions that are never released.
- **Caching:** missing caching on hot, repeatable work; cache keys that never hit; invalidation that thrashes.
- **Migrations and schema:** operations that lock or rewrite large tables, backfills in a single transaction, new foreign keys or filters without the indexes their queries need.
- **Frontend:** unnecessary re-renders, expensive work in render paths, large new dependencies or assets in the bundle, unvirtualised long lists.

Adapt the checks to the actual changes rather than mechanically applying every category. Judge cost against realistic sizes: a quadratic loop over a fixed list of five items is not a finding.

## Method

1. **Find the hot paths.** Work out which changed code runs per request, per item, per render or in a loop, and how large its inputs can get. Use the intent, callers, schema, fixtures, pagination limits and docs. If sizes are unknown, say what you assumed.
2. **Compare with siblings.** Check how comparable existing code handles the same concern (batching, pagination, eager loading, memoisation) and flag where the diff does less without a clear reason.
3. **Trace the cost.** Count queries, network calls and passes over data along the changed path, and state the complexity in terms of the inputs that grow.
4. **Measure (execute mode).** For plausible high-impact regressions, spawn children (at most 3 in total) to measure in the working area: a micro-benchmark comparing `BASE` with HEAD, a query count or `EXPLAIN` against a local test database, or a profile of the changed flow. Run each measurement several times and report the spread, not a single number.
5. **Static-only.** Trace and estimate, and label the result `likely` or `unverified`.

## Rules

- No speculative micro-optimisation. Report only costs that are plausible at realistic scale and noticeable to a user, an operator or the bill.
- Resource exhaustion an attacker can trigger on purpose belongs to Security; mention it in one line instead of filing it here.
- Use only local or test data and services that already exist. Never create or download a database, queue or other service to measure with, and never generate load against shared or remote systems. If a measurement needs something that isn't there, fall back to static analysis and say so.
- Clean up benchmarks and scratch files afterwards.

## Reporting

For each finding include:

- the affected **location** and the path it sits on (per request, per item, per render, migration),
- the **cost** in terms of what grows (queries per item, complexity, memory) and the realistic size at which it bites,
- the **evidence**: the trace or measurement, with numbers and how they were obtained,
- the **verification** results, and
- a suggested **fix**.

Performance findings are rarely critical. Reserve **critical** for changes that would take down or time out a core flow at current data sizes (for example a migration that locks a hot table for minutes), and **high** for clear regressions on hot paths.
