# Performance and Observability Budgets

Production-grade agent workflows need predictable runtime behavior. EasyEDA MCP Pro exposes latency budgets, in-memory metrics, vendor timing, cache counters, and retention expectations through a diagnostics tool.

## Tool

```text
easyeda_observability_report
```

The tool is read-only and returns:

- latency budgets by category;
- runtime metrics snapshot;
- cache hit/miss/write/delete counters;
- vendor API timing summary;
- storage and artifact retention policy;
- default bridge timeout policy.

## Latency budgets

| Category        |    P50 |    P95 | Timeout | Scope                                                 |
| --------------- | -----: | -----: | ------: | ----------------------------------------------------- |
| `diagnostics`   |  50 ms | 250 ms |     1 s | Local diagnostics and metadata-only tools             |
| `bridge-read`   | 250 ms |  1.5 s |    15 s | Read-only EasyEDA bridge calls                        |
| `bridge-write`  | 500 ms |    3 s |    30 s | Confirmed bridge write/apply calls                    |
| `vendor-api`    | 800 ms |    5 s |    30 s | External vendor API requests including retry overhead |
| `cache`         |  10 ms |  50 ms |  250 ms | SQLite cache and metadata lookups                     |
| `export`        |    1 s |   10 s |    60 s | Manufacturing/export generation workflows             |
| `analysis`      | 100 ms |    1 s |     5 s | Local DRC/ERC, BOM, power-tree, PCB and QA analysis   |
| `documentation` |  50 ms | 500 ms |     2 s | Generated docs, summaries and manifests               |

Budget evaluation uses three states:

```text
ok   -> duration <= p95 budget
warn -> duration > p95 budget but <= timeout budget
fail -> duration > timeout budget
```

## Runtime metrics

The in-memory metrics collector records:

```typescript
{
  toolCalls: number;
  bridgeCalls: number;
  budgetWarnings: number;
  budgetFailures: number;
  byCategory: Record<
    string,
    {
      count: number;
      ok: number;
      errors: number;
      averageDurationMs: number;
      maxDurationMs: number;
    }
  >;
  cache: {
    hits: number;
    misses: number;
    writes: number;
    deletes: number;
    hitRate: number;
  }
  vendors: Record<
    string,
    {
      requestCount: number;
      errorCount: number;
      averageDurationMs: number;
      lastStatusCode?: number;
    }
  >;
}
```

The snapshot is intentionally memory-only. It is useful for local diagnostics, Inspector sessions, CI smoke checks, and support reports. It must not include secrets or raw vendor credentials.

## Measuring

The latency budgets above are targets, not measurements. To measure where bridge time actually goes,
enable the opt-in bridge trace and, optionally, run the live benchmark.

### Bridge trace (`BRIDGE_TRACE_FILE`)

Set `BRIDGE_TRACE_FILE` to an absolute file path (a relative path is rejected at startup). The
server then appends JSON Lines to that file; when it is unset (the default) nothing is recorded and
each bridge call costs one extra branch. The file is written synchronously, once per tool
invocation, so it survives an abrupt exit; it contains method and tool names, byte counts and
timings, never parameters or results.

One `bridge_call` line per bridge request:

| Field                          | Meaning                                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------------------------- |
| `method`, `tool`               | Bridge method, and the MCP tool whose invocation issued it (`null` outside any tool).           |
| `invocationId`                 | Joins the call to its `tool_invocation` line.                                                   |
| `requestBytes`/`responseBytes` | Serialized request size; received response frame size (payload size for chunked responses).     |
| `roundTripMs`                  | Server send to response handled, high-resolution clock.                                         |
| `nativeMs`                     | Time the extension spent executing the dispatched method inside EasyEDA.                        |
| `transportMs`                  | `roundTripMs - nativeMs`: socket, (de)serialization, chunking and event-loop queueing.          |
| `nativeSource`                 | `extension` (response `nativeMs`, sub-ms), `durationMs` (older extension, 1 ms) or `null`.      |
| `outcome`                      | `ok`, `error` (bridge error or disconnect) or `timeout`.                                        |
| `path`                         | `direct`, or `follower-relay` when another local MCP server owns the bridge (no native timing). |

One `tool_invocation` line per MCP tool call, after its calls: `bridgeCalls`, `wallMs`, and the sums
of `roundTripMs`, `nativeMs` and `transportMs`, plus `callsWithoutNative` (timeouts, relayed calls).
A tool invoked from inside another tool is attributed to the outermost tool.

The extension adds the optional `nativeMs` field to its response envelope. Extensions that predate it
still send `durationMs` (the same span at 1 ms resolution), which the server uses as a fallback; a
response with neither is recorded with `nativeMs`/`transportMs` = `null`. The field lives in the
extension loader, so it appears only after the `.eext` is re-imported and EasyEDA restarted.

Summarize a trace captured during normal use:

```bash
pnpm exec tsx scripts/summarize-bridge-trace.mts /abs/path/trace.jsonl [--tool easyeda_pcb_place_batch]
```

### Live benchmark (`pnpm bench:live-bridge`)

`scripts/live-bridge-bench.mts` starts the real MCP server stack in-process, waits for a running
EasyEDA Pro extension to connect, runs each scenario `--runs` times (default 5) and prints, per
scenario, bridge calls and total/native/transport ms (p50/p95), followed by a per-method table.
It refuses to run when `CI` is set and is not part of any test suite. Close other EasyEDA MCP
servers first: if another process owns the bridge, calls are relayed and carry no native timing.

```bash
pnpm bench:live-bridge -- --runs 10
pnpm bench:live-bridge -- --scenarios pcb-components,pcb-tracks --runs 20
pnpm bench:live-bridge -- --allow-writes --project-name "Exact Disposable Project" --runs 3
```

Read scenarios (default): project list, PCB components, PCB tracks, schematic components, schematic
nets, and one page of the last DRC result. PCB scenarios need the PCB focused and schematic ones the
schematic, so a scenario whose document is not focused reports an error rather than a timing.

Write scenarios run only with `--allow-writes` and a `--project-name` that exactly matches the open
project's name (re-checked before each write scenario): `pcb-place-batch` moves up to
`--components` unlocked PCB components 50 mil with `easyeda_pcb_place_batch` and moves them back;
`schematic-text` creates `--texts` texts with `easyeda_schematic_batch_write` and deletes them.
Both verify the cleanup by read-back, retry it once, and list anything they could not restore
(exit code 1). Use a disposable project.

## Timeout behavior

Bridge calls use the configured bridge timeout unless a tool supplies a narrower timeout. Long-running live diagnostics and raw API execution accept explicit `timeoutMs` inputs with schema bounds.

Timeouts are surfaced as structured failures and recorded as failed budget events. The bridge manager also has a stale request sweep as a defensive cleanup path.

## Cache and artifact retention

Default retention policy:

| Field               | Default |
| ------------------- | ------: |
| cache default TTL   |    24 h |
| vendor cache TTL    |     7 d |
| artifact retention  |    30 d |
| telemetry retention |    14 d |
| cleanup cadence     |  manual |
| max artifact bytes  | 512 MiB |

Cache entries with explicit TTL expire automatically on read. Artifact cleanup is conservative and should be invoked explicitly before deleting handoff files. GitHub Actions workflow artifacts rely on their declared retention windows so the repository does not need a scheduled workflow with a write-capable Actions token. Immutable GitHub Release assets and provenance are outside this retention path.

## Regression guard

Representative unit tests cover:

- budget status evaluation;
- diagnostics output schema;
- registry-level tool duration instrumentation;
- cache hit/miss/write/delete counters;
- vendor request timing on success/failure;
- bounded retention defaults.

These tests prevent accidental removal of observability fields or unbounded retention defaults.
