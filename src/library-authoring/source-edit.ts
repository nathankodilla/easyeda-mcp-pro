import crypto from 'node:crypto';

/**
 * Pure helpers for library footprint/symbol document-source editing (LIB_Footprint /
 * LIB_Symbol getDocumentSource + updateDocumentSource, pro-api-types@0.4.33 6874/6893,
 * 8726/8775). No bridge or tool-runtime imports: the tool layer owns all I/O.
 */

export const SOURCE_KINDS = ['footprint', 'symbol'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const SOURCE_CLASS: Readonly<Record<SourceKind, string>> = {
  footprint: 'LIB_Footprint',
  symbol: 'LIB_Symbol',
};

/** 3.0 source formats: efoo for footprints, esym for symbols (d.ts 6893 / 8775). */
export const SOURCE_EXTENSION: Readonly<Record<SourceKind, string>> = {
  footprint: '.efoo',
  symbol: '.esym',
};

/** File extensions accepted for a source file read from the artifact folder. */
export const SOURCE_FILE_EXTENSIONS: readonly string[] = ['.efoo', '.esym', '.json', '.txt'];

export const INLINE_SOURCE_LIMIT_BYTES = 256 * 1024;
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Basic sanity problems for a replacement source; empty list when acceptable. */
export function validateSourceText(text: string): string[] {
  const problems: string[] = [];
  if (text.trim() === '') problems.push('Source is empty.');
  if (text.includes('\0')) problems.push('Source contains a NUL character.');
  if (utf8ByteLength(text) > MAX_SOURCE_BYTES)
    problems.push(`Source exceeds ${MAX_SOURCE_BYTES} bytes.`);
  return problems;
}

// ── Format detection and normalisation ───────────────────────────────────────

export type SourceFormat = 'json' | 'ndjson' | 'text';

function stripBom(text: string): string {
  return text.startsWith('﻿') ? text.slice(1) : text;
}

function lines(text: string): string[] {
  return stripBom(text).replace(/\r\n?/g, '\n').split('\n');
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Whole-document JSON, line-delimited JSON records, or plain text. */
export function detectSourceFormat(text: string): SourceFormat {
  if (tryParse(stripBom(text)).ok) return 'json';
  const records = lines(text).filter((line) => line.trim() !== '');
  if (records.length > 0 && records.every((line) => tryParse(line).ok)) return 'ndjson';
  return 'text';
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalValue(record[key])]),
    );
  }
  return value;
}

function canonicalJson(text: string): string {
  const parsed = tryParse(text);
  return parsed.ok ? JSON.stringify(canonicalValue(parsed.value)) : text.trim();
}

function trimTrailingBlank(values: string[]): string[] {
  let end = values.length;
  while (end > 0 && values[end - 1] === '') end -= 1;
  return values.slice(0, end);
}

/** Lines of a source after normalisation (key order, whitespace, line endings ignored). */
export function normalizedSourceLines(text: string): string[] {
  const format = detectSourceFormat(text);
  if (format === 'json') return [canonicalJson(stripBom(text))];
  if (format === 'ndjson') {
    return lines(text)
      .filter((line) => line.trim() !== '')
      .map(canonicalJson);
  }
  return trimTrailingBlank(lines(text).map((line) => line.trimEnd()));
}

export function normalizeSource(text: string): string {
  return normalizedSourceLines(text).join('\n');
}

// ── Comparison ───────────────────────────────────────────────────────────────

export interface SourceComparison {
  identical: boolean;
  normalizedEqual: boolean;
  expectedLines: number;
  actualLines: number;
  changedLines: number;
  firstDifferenceLine?: number;
  note: string;
}

function lineDifferences(a: readonly string[], b: readonly string[]) {
  let changed = 0;
  let first: number | undefined;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] === b[index]) continue;
    changed += 1;
    first ??= index + 1;
  }
  return { changed, first };
}

function comparisonNote(identical: boolean, normalizedEqual: boolean, changed: number): string {
  if (identical) return 'Sources are byte-identical.';
  if (normalizedEqual)
    return 'Sources differ only in formatting (key order, whitespace or line endings).';
  return `Sources differ in ${changed} normalised line(s) by position.`;
}

/** Compare an expected source with an actual one, exactly and after normalisation. */
export function compareSources(expected: string, actual: string): SourceComparison {
  const identical = expected === actual;
  const left = normalizedSourceLines(expected);
  const right = normalizedSourceLines(actual);
  const { changed, first } = lineDifferences(left, right);
  const normalizedEqual = changed === 0;
  return {
    identical,
    normalizedEqual,
    expectedLines: left.length,
    actualLines: right.length,
    changedLines: changed,
    ...(first !== undefined ? { firstDifferenceLine: first } : {}),
    note: comparisonNote(identical, normalizedEqual, changed),
  };
}

// ── Artifact naming ──────────────────────────────────────────────────────────

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^\w.-]/g, '_').slice(0, 64);
  return cleaned === '' ? 'item' : cleaned;
}

/** Collision-resistant, path-free artifact file name for a source snapshot. */
export function sourceArtifactName(
  kind: SourceKind,
  uuid: string,
  purpose: 'source' | 'backup',
  sha256: string,
  now: Date,
): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${kind}-${safeSegment(uuid)}-${purpose}-${stamp}-${sha256.slice(0, 12)}${SOURCE_EXTENSION[kind]}`;
}

// ── Update outcome classification ────────────────────────────────────────────

export interface SourceUpdateObservation {
  /** Native updateDocumentSource result (true/false/undefined/null). */
  native: unknown;
  baseSha256: string;
  desiredSource: string;
  /** Source read back after the write; undefined when the read-back failed. */
  afterSource?: string;
}

export interface SourceUpdateVerdict {
  writeOutcome: 'applied' | 'not_applied' | 'unknown';
  verified: boolean;
  status: 'applied' | 'unverified' | 'not_applied' | 'unknown';
  errorCode?: string;
  afterSha256?: string;
  comparison?: SourceComparison;
  notes: string[];
}

function acknowledgedVerdict(
  obs: SourceUpdateObservation,
  desiredSha: string,
  afterSha: string | undefined,
): SourceUpdateVerdict {
  if (afterSha === undefined || obs.afterSource === undefined) {
    return {
      writeOutcome: 'unknown',
      verified: false,
      status: 'unknown',
      errorCode: 'SOURCE_READBACK_FAILED',
      notes: ['Native update returned true but the source could not be read back.'],
    };
  }
  if (afterSha === desiredSha) {
    return {
      writeOutcome: 'applied',
      verified: true,
      status: 'applied',
      afterSha256: afterSha,
      notes: [],
    };
  }
  if (afterSha === obs.baseSha256) {
    return {
      writeOutcome: 'unknown',
      verified: false,
      status: 'unknown',
      errorCode: 'READBACK_UNCHANGED',
      afterSha256: afterSha,
      notes: ['Native update returned true but the read-back source still equals the base.'],
    };
  }
  const comparison = compareSources(obs.desiredSource, obs.afterSource);
  return {
    writeOutcome: 'applied',
    verified: false,
    status: 'unverified',
    errorCode: 'SOURCE_HASH_MISMATCH',
    afterSha256: afterSha,
    comparison,
    notes: [`The read-back hash differs from the submitted source. ${comparison.note}`],
  };
}

function unacknowledgedVerdict(
  obs: SourceUpdateObservation,
  afterSha: string | undefined,
): SourceUpdateVerdict {
  const label = obs.native === false ? 'false' : 'no result';
  if (afterSha !== undefined && afterSha === obs.baseSha256) {
    return {
      writeOutcome: 'not_applied',
      verified: false,
      status: 'not_applied',
      errorCode: 'NATIVE_UPDATE_FAILED',
      afterSha256: afterSha,
      notes: [`Native update returned ${label} and the read-back source equals the base.`],
    };
  }
  return {
    writeOutcome: 'unknown',
    verified: false,
    status: 'unknown',
    errorCode: afterSha === undefined ? 'SOURCE_READBACK_FAILED' : 'UPDATE_OUTCOME_UNKNOWN',
    ...(afterSha !== undefined ? { afterSha256: afterSha } : {}),
    notes: [
      afterSha === undefined
        ? `Native update returned ${label} and the source could not be read back.`
        : `Native update returned ${label} but the read-back source differs from the base.`,
    ],
  };
}

/** Honest outcome of one update: true plus a matching re-read is the only verified success. */
export function classifySourceUpdate(obs: SourceUpdateObservation): SourceUpdateVerdict {
  const desiredSha = sha256Hex(obs.desiredSource);
  const afterSha = obs.afterSource === undefined ? undefined : sha256Hex(obs.afterSource);
  return obs.native === true
    ? acknowledgedVerdict(obs, desiredSha, afterSha)
    : unacknowledgedVerdict(obs, afterSha);
}
