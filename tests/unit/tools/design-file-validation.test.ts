import { describe, expect, it } from 'vitest';
import {
  decodeText,
  validateDesignFile,
  zipEntryNames,
  type DesignFileKind,
} from '../../../src/tools/design-file-validation.js';

const utf16le = (text: string) =>
  Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

/** Stored ZIP with one-byte entries; enough for central-directory checks. */
function zip(names: string[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.concat([local, n, Buffer.from('x')]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, n]));
    locals.push(entry);
    offset += entry.length;
  }
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

const IPC_D356 = 'C  netlist\nP  JOB   demo\n317GND     U1 -1 PA0300D0  PA X+001000Y+002000\n999\n';
const IPC_2581 = '<?xml version="1.0" encoding="UTF-8"?>\n<IPC-2581 revision="C">\n</IPC-2581>';

describe('validateDesignFile', () => {
  it.each<[DesignFileKind, Buffer, string, string]>([
    ['ipc2581', Buffer.from(IPC_2581), 'xml', 'application/xml'],
    ['ipc2581', Buffer.from('\uFEFF<IPC-2581 revision="C"></IPC-2581>'), 'xml', 'application/xml'],
    ['ipc_d356', Buffer.from(IPC_D356.replace(/\n/g, '\r\n')), 'ipc', 'text/plain'],
    ['pads_layout', Buffer.from('!PADS-POWERPCB-V9.0-MILS!\n*PART*\n'), 'asc', 'text/plain'],
    ['test_points', Buffer.from('Net,X,Y,Side\nGND,1,2,T\n'), 'csv', 'text/csv'],
    ['test_points', utf16le('Net\tX\tY\nGND\t1\t2\n'), 'csv', 'text/csv'],
    ['pcb_info', Buffer.from('Board size: 30 x 25 mm\nLayers: 2\n'), 'txt', 'text/plain'],
    [
      'schematic_svg',
      Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x"></svg>'),
      'svg',
      'image/svg+xml',
    ],
    ['schematic_svg', Buffer.from('<!-- page --><svg width="1"></svg>'), 'svg', 'image/svg+xml'],
    [
      'schematic_svg',
      Buffer.from('<?xml version="1.0"?>\n<!-- page -->\n<!DOCTYPE svg>\n<svg></svg>'),
      'svg',
      'image/svg+xml',
    ],
    [
      'schematic_svg',
      Buffer.from('<!-- page -->'.repeat(250) + '<svg></svg>'),
      'svg',
      'image/svg+xml',
    ],
    ['schematic_svg', zip(['P1.svg', 'pages/', 'pages/P2.SVG']), 'zip', 'application/zip'],
    [
      'pads_layout',
      // Entry layout of the native EasyEDA Pro 3.2.209 PADS export.
      zip([
        'R-Com dongle/',
        'R-Com dongle/Board1/',
        'R-Com dongle/Board1/Schematic1/',
        'R-Com dongle/Board1/Schematic1/Schematic1.txt',
        'R-Com dongle/Board1/PCB1.asc',
        'R-Com dongle/R-Com dongle.c',
        'R-Com dongle/R-Com dongle.d',
      ]),
      'zip',
      'application/zip',
    ],
  ])('accepts a well-formed %s payload', (kind, buffer, extension, mimeType) => {
    expect(validateDesignFile(kind, buffer)).toEqual({ ok: true, format: { extension, mimeType } });
  });

  it.each<[string, DesignFileKind, Buffer]>([
    ['2-byte empty file', 'ipc2581', Buffer.from('{}')],
    ['XML without IPC-2581 root', 'ipc2581', Buffer.from('<?xml version="1.0"?><Other/>')],
    ['IPC-2581 root not at markup start', 'ipc2581', Buffer.from('junk <IPC-2581 revision="C">')],
    ['binary data', 'ipc2581', Buffer.from([0x3c, 0x00, 0x49, 0x50, 0x43])],
    ['invalid UTF-8', 'pcb_info', Buffer.from([0xc3, 0x28, 0x41, 0x42])],
    ['IPC-D-356A without header', 'ipc_d356', Buffer.from('317GND U1\n999\n')],
    ['IPC-D-356A unknown record', 'ipc_d356', Buffer.from('C hdr\nX bad\n999\n')],
    ['IPC-D-356A missing 999', 'ipc_d356', Buffer.from('C hdr\nP JOB x\n317GND U1\n')],
    ['IPC-D-356A single record', 'ipc_d356', Buffer.from('999\n')],
    ['PADS without header', 'pads_layout', Buffer.from('*PART*\nU1 QFN\n')],
    ['test points without delimiter', 'test_points', Buffer.from('just one column\n')],
    ['whitespace-only PCB info', 'pcb_info', Buffer.from('   \n\n  ')],
    ['HTML as SVG', 'schematic_svg', Buffer.from('<html><svg></svg></html>')],
    ['unclosed SVG comment', 'schematic_svg', Buffer.from('<!-- page <svg></svg>')],
    ['incomplete XML declaration', 'schematic_svg', Buffer.from('<?xml version="1.0"><svg></svg>')],
    [
      'long preamble with non-SVG root',
      'schematic_svg',
      Buffer.from('<!-- page -->'.repeat(250) + '<other></other>'),
    ],
    ['ZIP with non-SVG entry', 'schematic_svg', zip(['P1.svg', 'readme.txt'])],
    ['ZIP with only directories', 'schematic_svg', zip(['pages/'])],
    ['truncated ZIP', 'schematic_svg', zip(['P1.svg']).subarray(0, -10)],
    ['PADS ZIP without .asc layout', 'pads_layout', zip(['proj/Schematic1.txt', 'proj/lib.c'])],
    ['PADS ZIP with foreign entry', 'pads_layout', zip(['proj/PCB1.asc', 'proj/run.exe'])],
    ['truncated PADS ZIP', 'pads_layout', zip(['proj/PCB1.asc']).subarray(0, -10)],
    ['ZIP for IPC-2581', 'ipc2581', zip(['a.xml'])],
  ])('rejects %s', (_label, kind, buffer) => {
    const result = validateDesignFile(kind, buffer);
    expect(result.ok).toBe(false);
  });
});

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 13]),
]);
const CFB = Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  Buffer.alloc(32),
]);
const DXF = '  0\nSECTION\n  2\nHEADER\n  0\nENDSEC\n  0\nEOF\n';

function binaryStl(triangles: number): Buffer {
  const buffer = Buffer.alloc(84 + triangles * 50);
  buffer.writeUInt32LE(triangles, 80);
  return buffer;
}

describe('validateDesignFile (round-2 kinds)', () => {
  it.each<[DesignFileKind, Buffer, string, string]>([
    ['dxf', Buffer.from(DXF), 'dxf', 'image/vnd.dxf'],
    ['dxf', Buffer.from(DXF.replace(/\n/g, '\r\n')), 'dxf', 'image/vnd.dxf'],
    [
      'dxf',
      Buffer.concat([Buffer.from('AutoCAD Binary DXF\r\n\x1a\x00', 'latin1'), Buffer.alloc(8)]),
      'dxf',
      'image/vnd.dxf',
    ],
    ['dxf', zip(['Top.dxf', 'BoardOutline.DXF']), 'zip', 'application/zip'],
    ['pcb_png', PNG, 'png', 'image/png'],
    ['schematic_png', PNG, 'png', 'image/png'],
    ['schematic_png', zip(['P1.png', 'P2.PNG']), 'zip', 'application/zip'],
    ['altium', zip(['Board.PcbDoc', 'Sheet.SchDoc']), 'zip', 'application/zip'],
    ['altium', CFB, 'PcbDoc', 'application/octet-stream'],
    ['flying_probe', zip(['probe.txt']), 'zip', 'application/zip'],
    ['flying_probe', Buffer.from('Net,X,Y\nGND,1,2\n'), 'txt', 'text/plain'],
    ['idx', Buffer.from('<?xml version="1.0"?><EDMDDataSet/>'), 'idx', 'application/xml'],
    [
      'idx',
      Buffer.from('<?xml version="1.0"?>\n<foundation:EDMDDataSet xmlns:foundation="x">'),
      'idx',
      'application/xml',
    ],
    ['idx', zip(['board.idx']), 'zip', 'application/zip'],
    ['shell_3d', Buffer.from('ISO-10303-21;\nHEADER;\n'), 'step', 'model/step'],
    ['shell_3d', Buffer.from('solid shell\n facet normal 0 0 1\nendsolid\n'), 'stl', 'model/stl'],
    ['shell_3d', binaryStl(2), 'stl', 'model/stl'],
    ['shell_3d', Buffer.from('# shell\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'), 'obj', 'model/obj'],
    ['shell_3d', zip(['shell.step']), 'zip', 'application/zip'],
    ['autoroute_json', Buffer.from('{"nets":[]}'), 'json', 'application/json'],
    ['autolayout_json', Buffer.from('\uFEFF[{"designator":"U1"}]'), 'json', 'application/json'],
  ])('accepts a well-formed %s payload', (kind, buffer, extension, mimeType) => {
    expect(validateDesignFile(kind, buffer)).toEqual({ ok: true, format: { extension, mimeType } });
  });

  it.each<[string, DesignFileKind, Buffer]>([
    ['DXF without EOF', 'dxf', Buffer.from('  0\nSECTION\n  2\nHEADER\n')],
    ['DXF ZIP with foreign entry', 'dxf', zip(['Top.dxf', 'notes.txt'])],
    ['text as PCB PNG', 'pcb_png', Buffer.from('not an image')],
    ['ZIP as PCB PNG', 'pcb_png', zip(['a.png'])],
    ['schematic PNG ZIP with SVG', 'schematic_png', zip(['P1.png', 'P2.svg'])],
    ['plain text as Altium', 'altium', Buffer.from('|RECORD=Board')],
    ['binary as flying probe', 'flying_probe', Buffer.from([0x00, 0x01, 0x02, 0x03])],
    ['JSON as IDX', 'idx', Buffer.from('{"a":1}')],
    ['HTML page as IDX', 'idx', Buffer.from('<!DOCTYPE html><html><body>Error</body></html>')],
    ['bare html as IDX', 'idx', Buffer.from('<html><body>EDMDDataSet</body></html>')],
    ['foreign XML as IDX', 'idx', Buffer.from('<?xml version="1.0"?><error>failed</error>')],
    ['error text as flying probe', 'flying_probe', Buffer.from('Export failed, please retry')],
    ['HTML as flying probe', 'flying_probe', Buffer.from('<html><body>1 2 3</body></html>')],
    ['JSON as flying probe', 'flying_probe', Buffer.from('{"x": 1, "y": 2}')],
    ['one stray v line as 3D shell', 'shell_3d', Buffer.from('v 1 2 3\nnot a model\n')],
    ['binary STL with wrong length', 'shell_3d', binaryStl(2).subarray(0, -1)],
    ['plain text as 3D shell', 'shell_3d', Buffer.from('hello world')],
    ['invalid JSON', 'autoroute_json', Buffer.from('{"nets":')],
    ['JSON scalar', 'autolayout_json', Buffer.from('42')],
  ])('rejects %s', (_label, kind, buffer) => {
    expect(validateDesignFile(kind, buffer).ok).toBe(false);
  });
});

describe('decodeText', () => {
  it('decodes UTF-8 (with BOM) and UTF-16 with BOMs', () => {
    expect(decodeText(Buffer.from('\uFEFFabc'))).toBe('abc');
    expect(decodeText(utf16le('a,b'))).toBe('a,b');
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('a,b', 'utf16le').swap16()]);
    expect(decodeText(be)).toBe('a,b');
  });

  it('returns undefined for invalid UTF-8 or embedded NUL bytes', () => {
    expect(decodeText(Buffer.from([0xff, 0x41]))).toBeUndefined();
    expect(decodeText(Buffer.from('a\u0000b'))).toBeUndefined();
  });
});

describe('zipEntryNames', () => {
  it('lists central-directory names of a consistent archive', () => {
    expect(zipEntryNames(zip(['a.svg', 'b.svg']))).toEqual(['a.svg', 'b.svg']);
  });

  it.each([
    ['not a ZIP', Buffer.from('plain text that is long enough to look like a header')],
    ['empty central directory', zip([])],
    ['truncated archive', zip(['a.svg']).subarray(0, -5)],
  ])('returns undefined for %s', (_label, buffer) => {
    expect(zipEntryNames(buffer)).toBeUndefined();
  });

  it('returns undefined when a central entry overruns the directory', () => {
    const archive = zip(['a.svg']);
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt16LE(500, central + 28);
    expect(zipEntryNames(archive)).toBeUndefined();
  });
});
