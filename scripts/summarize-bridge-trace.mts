#!/usr/bin/env tsx
/**
 * Summarize a bridge latency trace captured with BRIDGE_TRACE_FILE=<absolute path>.
 *
 *   pnpm exec tsx scripts/summarize-bridge-trace.mts <trace.jsonl> [--tool <name>]
 *
 * Prints per-tool-invocation and per-bridge-method tables (bridge calls, total/native/transport
 * ms p50/p95). Reads the file only; never connects to EasyEDA.
 */
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  formatBridgeTraceReport,
  parseBridgeTrace,
  type ParsedBridgeTrace,
} from '../src/observability/bridge-trace-summary.ts';

const USAGE = 'Usage: tsx scripts/summarize-bridge-trace.mts <trace.jsonl> [--tool <name>]';

interface SummarizeOptions {
  file: string;
  tool?: string;
}

export function parseSummarizeArgs(argv: readonly string[]): SummarizeOptions {
  const positional: string[] = [];
  let tool: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--tool') {
      tool = argv[index + 1];
      if (!tool) throw new Error(`--tool requires a value. ${USAGE}`);
      index += 1;
    } else if (arg !== undefined && !arg.startsWith('--')) {
      positional.push(arg);
    } else {
      throw new Error(`Unknown argument ${String(arg)}. ${USAGE}`);
    }
  }
  if (positional.length !== 1 || positional[0] === undefined) throw new Error(USAGE);
  return { file: positional[0], tool };
}

function onlyTool(trace: ParsedBridgeTrace, tool: string): ParsedBridgeTrace {
  return {
    calls: trace.calls.filter((call) => call.tool === tool),
    invocations: trace.invocations.filter((record) => record.tool === tool),
    invalidLines: trace.invalidLines,
  };
}

export function summarizeBridgeTraceFile(options: SummarizeOptions): string {
  const trace = parseBridgeTrace(readFileSync(options.file, 'utf8'));
  return formatBridgeTraceReport(options.tool ? onlyTool(trace, options.tool) : trace);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(summarizeBridgeTraceFile(parseSummarizeArgs(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
