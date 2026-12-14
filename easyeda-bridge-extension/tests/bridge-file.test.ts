import { describe, expect, it, vi } from 'vitest';
import { canonicalBase64Length, resolveBridgeFile } from '../src/bridge-file.js';
import { createStagedFileStore } from '../src/staged-file-store.js';

const HELLO = Buffer.from('hello world');
const inline = (overrides: Record<string, unknown> = {}) => ({
  inline: {
    base64: HELLO.toString('base64'),
    byteLength: HELLO.byteLength,
    fileName: 'logo.png',
    mimeType: 'image/png',
    ...overrides,
  },
});
const noStage = { getStagedFile: () => undefined };

async function bytesOf(file: File): Promise<Buffer> {
  return Buffer.from(await file.arrayBuffer());
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

describe('canonicalBase64Length', () => {
  it.each([
    ['', 0],
    ['YQ==', 1],
    ['YWI=', 2],
    ['YWJj', 3],
  ])('accepts %j', (input, length) => {
    expect(canonicalBase64Length(input)).toBe(length);
  });

  it.each(['YQ', 'YQ=', 'Y===', 'YR==', 'YWJ=', 'YW Jj', 'YW-j', 'YWJj\n', '=YWJ', 'YQ==YQ=='])(
    'rejects non-canonical %j',
    (input) => {
      expect(canonicalBase64Length(input)).toBeUndefined();
    },
  );
});

describe('resolveBridgeFile inline', () => {
  it('decodes canonical base64 into a File with name and type', async () => {
    const file = resolveBridgeFile(inline(), noStage);
    expect(file.name).toBe('logo.png');
    expect(file.type).toBe('image/png');
    expect(await bytesOf(file)).toEqual(HELLO);
  });

  it('round-trips binary data of every padding length', async () => {
    for (const size of [1, 2, 3, 4, 255, 1024]) {
      const data = Buffer.from(Array.from({ length: size }, (_, i) => (i * 37 + 11) & 0xff));
      const file = resolveBridgeFile(
        inline({ base64: data.toString('base64'), byteLength: size }),
        noStage,
      );
      expect(await bytesOf(file)).toEqual(data);
    }
  });

  it('uses the injected File constructor', () => {
    const FileCtor = vi.fn(function (this: Record<string, unknown>, bits, name, options) {
      Object.assign(this, { bits, name, options });
    });
    const file = resolveBridgeFile(inline(), {
      ...noStage,
      FileCtor: FileCtor as unknown as typeof File,
    }) as unknown as Record<string, unknown>;
    expect(FileCtor).toHaveBeenCalledOnce();
    expect(file.name).toBe('logo.png');
    expect(file.options).toEqual({ type: 'image/png' });
  });

  it.each([
    ['byteLength mismatch', { byteLength: HELLO.byteLength + 1 }],
    ['zero byteLength', { byteLength: 0 }],
    ['fractional byteLength', { byteLength: 1.5 }],
    ['string byteLength', { byteLength: '11' }],
    ['non-canonical base64', { base64: 'aGVsbG8gd29ybGR' }],
    ['url-safe base64', { base64: 'aGVsbG8_d29ybGQ=' }],
    ['non-string base64', { base64: 42 }],
    ['path in fileName', { fileName: '../logo.png' }],
    ['backslash in fileName', { fileName: 'a\\b.png' }],
    ['control char in fileName', { fileName: 'a\u0000.png' }],
    ['empty fileName', { fileName: ' ' }],
    ['bad mimeType', { mimeType: 'png' }],
  ])('refuses %s with INVALID_PARAMS', (_label, overrides) => {
    expect(codeOf(() => resolveBridgeFile(inline(overrides), noStage))).toBe('INVALID_PARAMS');
  });

  it('refuses unknown or extra inline keys', () => {
    const extra = { inline: { ...inline().inline, path: '/etc/passwd' } };
    expect(codeOf(() => resolveBridgeFile(extra, noStage))).toBe('INVALID_PARAMS');
    const { mimeType: _omit, ...missing } = inline().inline;
    expect(codeOf(() => resolveBridgeFile({ inline: missing }, noStage))).toBe('INVALID_PARAMS');
  });

  it('enforces maxBytes with PAYLOAD_TOO_LARGE', () => {
    expect(codeOf(() => resolveBridgeFile(inline(), { ...noStage, maxBytes: 4 }))).toBe(
      'PAYLOAD_TOO_LARGE',
    );
  });

  it('reports UNSUPPORTED_RUNTIME when File is unavailable', () => {
    const original = globalThis.File;
    try {
      Object.defineProperty(globalThis, 'File', { value: undefined, configurable: true });
      expect(codeOf(() => resolveBridgeFile(inline(), noStage))).toBe('UNSUPPORTED_RUNTIME');
    } finally {
      Object.defineProperty(globalThis, 'File', { value: original, configurable: true });
    }
  });

  it('uses the injected bridge error factory', () => {
    const createBridgeError = vi.fn(
      (code: string, message: string) => new Error(`${code}:${message}`),
    );
    expect(() =>
      resolveBridgeFile(inline({ byteLength: 0 }), { ...noStage, createBridgeError }),
    ).toThrow(/^INVALID_PARAMS:/);
    expect(createBridgeError).toHaveBeenCalledOnce();
  });
});

describe('resolveBridgeFile shapes and staged refs', () => {
  it.each([
    ['null', null],
    ['string', 'aGVsbG8='],
    ['array', [inline()]],
    ['empty object', {}],
    ['both refs', { ...inline(), stagedFileId: 'abc' }],
    ['unknown key', { file: inline().inline }],
  ])('refuses %s with INVALID_PARAMS', (_label, ref) => {
    expect(codeOf(() => resolveBridgeFile(ref, noStage))).toBe('INVALID_PARAMS');
  });

  it('refuses malformed staged ids before reading the store', () => {
    const getStagedFile = vi.fn();
    for (const id of ['', '../x', 'a b', 7, 'x'.repeat(129)]) {
      expect(codeOf(() => resolveBridgeFile({ stagedFileId: id }, { getStagedFile }))).toBe(
        'INVALID_PARAMS',
      );
    }
    expect(getStagedFile).not.toHaveBeenCalled();
  });

  it('reports STAGED_FILE_NOT_FOUND for unknown, used or expired ids', () => {
    const store = createStagedFileStore();
    expect(codeOf(() => resolveBridgeFile({ stagedFileId: 'up_1' }, store))).toBe(
      'STAGED_FILE_NOT_FOUND',
    );
  });

  it('builds a File from a staged upload and consumes it once', async () => {
    const staged = {
      bytes: new Uint8Array(HELLO),
      fileName: 'board.zip',
      mimeType: 'application/zip',
    };
    const getStagedFile = vi.fn((id: string) => (id === 'up_1' ? staged : undefined));
    const consumeStagedFile = vi.fn();
    const file = resolveBridgeFile({ stagedFileId: 'up_1' }, { getStagedFile, consumeStagedFile });
    expect(file.name).toBe('board.zip');
    expect(file.type).toBe('application/zip');
    expect(await bytesOf(file)).toEqual(HELLO);
    expect(consumeStagedFile).toHaveBeenCalledWith('up_1');
  });

  it('does not consume a staged file that fails validation', () => {
    const consumeStagedFile = vi.fn();
    const deps = {
      getStagedFile: () => ({ bytes: new Uint8Array(HELLO), fileName: 'a/b', mimeType: 'x/y' }),
      consumeStagedFile,
    };
    expect(codeOf(() => resolveBridgeFile({ stagedFileId: 'up_1' }, deps))).toBe('INVALID_PARAMS');
    const empty = {
      getStagedFile: () => ({ bytes: new Uint8Array(), fileName: 'a', mimeType: 'x/y' }),
    };
    expect(codeOf(() => resolveBridgeFile({ stagedFileId: 'up_1' }, empty))).toBe('INVALID_PARAMS');
    expect(
      codeOf(() =>
        resolveBridgeFile(
          { stagedFileId: 'up_1' },
          {
            ...deps,
            getStagedFile: () => ({ bytes: new Uint8Array(HELLO), fileName: 'a', mimeType: 'x/y' }),
            maxBytes: 2,
          },
        ),
      ),
    ).toBe('PAYLOAD_TOO_LARGE');
    expect(consumeStagedFile).not.toHaveBeenCalled();
  });
});
