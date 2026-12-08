import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FALLBACK_NAME,
  MAX_NAME_BYTES,
  SidecarSchema,
  UnsafePathError,
  baseTargetPath,
  existsAnyCase,
  exportBaseName,
  truncateUtf8,
  buildSidecar,
  contentFingerprint,
  errorScreenshotPath,
  findExistingExport,
  freeTargetPath,
  discardDuplicateExport,
  placeFile,
  reexportResult,
  resumeDecision,
  scanExistingExports,
  sha256File,
  sidecarPath,
  uidSafe,
  withSuffix,
  writeSidecar,
} from '../../src/docsExport/output.js';
import type { QueuedDocument } from '../../src/takeout/docsQueue.js';

const DOC: QueuedDocument = {
  uid: 'vol==~link==',
  volumeId: 'vol==',
  linkId: 'link==',
  sectionPath: 'my-files',
  relativePath: 'Notes/Meeting notes',
  originalName: 'Meeting notes',
  kind: 'doc',
};

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-output-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function exportFile(target: string, content: string, doc: QueuedDocument = DOC) {
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  await writeSidecar(
    target,
    buildSidecar({
      doc,
      kind: 'doc',
      format: 'docx',
      bytes: Buffer.byteLength(content),
      sha256: sha(content),
      exportedAt: new Date('2026-12-08T10:00:00.000Z'),
      editorUrl:
        'https://docs.proton.me/doc?type=doc&mode=open&volumeId=vol%3D%3D&linkId=link%3D%3D',
      toolVersion: '0.0.0-test',
    }),
  );
}

describe('target path', () => {
  it('is <out>/<section>/<relativePath>.<ext>', () => {
    expect(baseTargetPath('/out', DOC, 'docx')).toBe(
      path.join('/out', 'my-files', 'Notes', 'Meeting notes.docx'),
    );
    expect(
      baseTargetPath('/out', { sectionPath: 'devices', relativePath: 'Laptop/Plan' }, 'xlsx'),
    ).toBe(path.join('/out', 'devices', 'Laptop', 'Plan.xlsx'));
    // A name with a dot keeps it: the extension is appended, never replaced.
    expect(
      baseTargetPath('/out', { sectionPath: 'my-files', relativePath: 'v1.2 notes' }, 'md'),
    ).toBe(path.join('/out', 'my-files', 'v1.2 notes.md'));
  });

  it('refuses paths that could leave the output folder', () => {
    for (const relativePath of ['../escape', 'a/../../b', 'a/\u0000b', '', '/']) {
      expect(() =>
        baseTargetPath('/out', { sectionPath: 'my-files', relativePath }, 'docx'),
      ).toThrow(UnsafePathError);
    }
    expect(() => baseTargetPath('/out', { sectionPath: '..', relativePath: 'x' }, 'docx')).toThrow(
      UnsafePathError,
    );
  });

  it('adds -1, -2 before the extension', () => {
    expect(withSuffix('/o/a.docx', 0)).toBe('/o/a.docx');
    expect(withSuffix('/o/a.docx', 1)).toBe('/o/a-1.docx');
    expect(withSuffix('/o/v1.2 notes.md', 2)).toBe('/o/v1.2 notes-2.md');
  });

  it('picks the first name where neither the file nor its sidecar exists', async () => {
    const base = path.join(tmp, 'a.docx');
    expect(await freeTargetPath(base)).toBe(base);
    await writeFile(base, 'x');
    expect(await freeTargetPath(base)).toBe(path.join(tmp, 'a-1.docx'));
    await writeFile(sidecarPath(path.join(tmp, 'a-1.docx')), '{}');
    expect(await freeTargetPath(base)).toBe(path.join(tmp, 'a-2.docx'));
  });
});

describe('file names (long, odd, reserved, case)', () => {
  const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
  /** The longest name written for a base: collision suffix -999 plus the sidecar suffix. */
  const longest = (base: string, ext: string) => `${base}-999.${ext}.manifest.json`;

  it('caps a 300-byte CJK name so the file and its sidecar fit in 255 bytes', () => {
    const name = '会議'.repeat(50); // 100 characters, 300 bytes of UTF-8
    expect(bytes(name)).toBe(300);
    const base = exportBaseName(name, 'docx');
    expect(base).toBe('会議'.repeat(38) + '会'); // 77 characters, 231 bytes
    expect(bytes(longest(base, 'docx'))).toBeLessThanOrEqual(MAX_NAME_BYTES);
    const target = baseTargetPath('/out', { sectionPath: 'my-files', relativePath: name }, 'docx');
    expect(bytes(`${path.basename(withSuffix(target, 999))}.manifest.json`)).toBeLessThanOrEqual(
      MAX_NAME_BYTES,
    );
  });

  it('cuts between graphemes: an emoji with a skin tone at the cut is dropped whole', () => {
    // 226 + 8 bytes > 232 (255 - "-999.docx.manifest.json"); cutting by code point would keep
    // the thumbs-up and drop only its skin-tone modifier.
    const name = `${'a'.repeat(226)}👍🏽 tail`;
    expect(exportBaseName(name, 'docx')).toBe('a'.repeat(226));
    expect(truncateUtf8('ab👨‍👩‍👧', 10)).toBe('ab');
    expect(truncateUtf8('short', 10)).toBe('short');
  });

  it('never produces an empty or dot-only name', () => {
    for (const name of ['...', ' . .. ', '   ', '.']) {
      expect(exportBaseName(name, 'docx')).toBe(FALLBACK_NAME);
    }
    expect(exportBaseName('  .hidden notes. ', 'docx')).toBe('hidden notes');
    // A cut that ends on spaces or dots is trimmed again.
    expect(exportBaseName(`${'a'.repeat(231)} .xyz`, 'docx')).toBe('a'.repeat(231));
  });

  it('prefixes Windows device names, with or without an extension', () => {
    expect(exportBaseName('CON', 'docx')).toBe('_CON');
    expect(exportBaseName('nul.txt', 'docx')).toBe('_nul.txt');
    expect(exportBaseName('com1', 'xlsx')).toBe('_com1');
    expect(exportBaseName('LPT9', 'md')).toBe('_LPT9');
    expect(exportBaseName('CONSOLE', 'docx')).toBe('CONSOLE');
    expect(exportBaseName('lpt0', 'docx')).toBe('lpt0');
  });

  it('applies the official CLI local-name rules: / and \\ become _, not folders', () => {
    expect(exportBaseName('a/b', 'docx')).toBe('a_b');
    expect(exportBaseName('a\\b: "c"?', 'docx')).toBe('a_b_ _c__');
    expect(
      baseTargetPath(
        '/out',
        { sectionPath: 'my-files', relativePath: 'Folder\\Sub/Name\\x' },
        'docx',
      ),
    ).toBe(path.join('/out', 'my-files', 'Folder_Sub', 'Name_x.docx'));
  });

  it('a name that already ends with the extension does not get it twice', () => {
    expect(exportBaseName('Report.docx', 'docx')).toBe('Report');
    expect(exportBaseName('Report.DOCX', 'docx')).toBe('Report');
    expect(exportBaseName('Report.docx', 'md')).toBe('Report.docx');
    expect(
      baseTargetPath('/out', { sectionPath: 'my-files', relativePath: 'A/Budget.xlsx' }, 'xlsx'),
    ).toBe(path.join('/out', 'my-files', 'A', 'Budget.xlsx'));
  });

  it('a name differing only by case counts as taken (case-insensitive file systems)', async () => {
    const folder = path.join(tmp, 'my-files', 'Notes');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'meeting NOTES.docx'), 'uploaded by takeout');
    const base = baseTargetPath(tmp, DOC, 'docx');
    expect(await existsAnyCase(base)).toBe(true);
    expect(await existsAnyCase(path.join(folder, 'other.docx'))).toBe(false);
    expect(await existsAnyCase(path.join(tmp, 'missing', 'x.docx'))).toBe(false);
    const free = await freeTargetPath(base);
    expect(free).toBe(path.join(folder, 'Meeting notes-1.docx'));
    // Resume looks past the case variant to the suffixed export.
    await exportFile(free, 'exported');
    expect((await findExistingExport(tmp, DOC, 'docx'))?.file).toBe(free);
  });
});

describe('placeFile', () => {
  it('moves the download into place with mode 0600 and never overwrites', async () => {
    const base = path.join(tmp, 'a.docx');
    await writeFile(base, 'existing');
    const temp = path.join(tmp, '.pde-1.part');
    await writeFile(temp, 'new', { mode: 0o644 });
    const placed = await placeFile(temp, base);
    expect(placed).toBe(path.join(tmp, 'a-1.docx'));
    expect(await readFile(base, 'utf8')).toBe('existing');
    expect(await readFile(placed, 'utf8')).toBe('new');
    expect(existsSync(temp)).toBe(false);
    expect((await stat(placed)).mode & 0o777).toBe(0o600);
  });
});

describe('sidecar', () => {
  it('has the documented shape', () => {
    const sidecar = buildSidecar({
      doc: DOC,
      kind: 'doc',
      format: 'docx',
      bytes: 12,
      sha256: 'a'.repeat(64),
      exportedAt: new Date('2026-12-08T10:00:00.000Z'),
      editorUrl: 'https://docs.proton.me/doc?type=doc&mode=open&volumeId=v&linkId=l',
      toolVersion: '1.2.3',
    });
    expect(sidecar).toEqual({
      exporterSidecarVersion: 1,
      uid: 'vol==~link==',
      volumeId: 'vol==',
      linkId: 'link==',
      kind: 'doc',
      format: 'docx',
      sectionPath: 'my-files',
      relativePath: 'Notes/Meeting notes',
      bytes: 12,
      sha256: 'a'.repeat(64),
      exportedAt: '2026-12-08T10:00:00.000Z',
      editorUrl: 'https://docs.proton.me/doc?type=doc&mode=open&volumeId=v&linkId=l',
      toolVersion: '1.2.3',
    });
    expect(SidecarSchema.parse(sidecar)).toEqual(sidecar);
  });

  it('is written next to the file as <file>.manifest.json, mode 0600', async () => {
    const target = path.join(tmp, 'my-files', 'Notes', 'Meeting notes.docx');
    await exportFile(target, 'hello');
    const file = sidecarPath(target);
    expect(file).toBe(`${target}.manifest.json`);
    expect(SidecarSchema.parse(JSON.parse(await readFile(file, 'utf8'))).sha256).toBe(sha('hello'));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await sha256File(target)).toBe(sha('hello'));
  });
});

describe('resume', () => {
  it('finds an export whose sidecar and sha256 match', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await exportFile(target, 'hello');
    expect((await findExistingExport(tmp, DOC, 'docx'))?.file).toBe(target);
    expect(await findExistingExport(tmp, DOC, 'md')).toBeNull();
  });

  it('looks past a colliding file to the suffixed export', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, 'a takeout file with the same name');
    await exportFile(withSuffix(target, 1), 'hello');
    expect((await findExistingExport(tmp, DOC, 'docx'))?.file).toBe(withSuffix(target, 1));
  });

  it('ignores a changed file, another uid, or a broken sidecar', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await exportFile(target, 'hello');
    await writeFile(target, 'HELLO');
    expect(await findExistingExport(tmp, DOC, 'docx')).toBeNull();

    await exportFile(target, 'hello', { ...DOC, uid: 'other~uid' });
    expect(await findExistingExport(tmp, DOC, 'docx')).toBeNull();

    await writeFile(sidecarPath(target), '{not json');
    expect(await findExistingExport(tmp, DOC, 'docx')).toBeNull();
  });
});

describe('resume after a change in Proton', () => {
  const T1 = '2026-12-01T10:00:00.000Z';
  const T2 = '2026-12-05T10:00:00.000Z';

  it.each([
    ['no time in the queue', T1, undefined, 'skip'],
    ['no time in the queue and none recorded', undefined, undefined, 'skip'],
    ['an unreadable queue time', T1, 'yesterday', 'skip'],
    ['the same time', T1, T1, 'skip'],
    ['the same instant written differently', '2026-12-01T10:00:00Z', T1, 'skip'],
    ['a recorded time newer than the queue', T2, T1, 'skip'],
    ['a newer time in Proton', T1, T2, 'changed'],
    ['no recorded time (older sidecar)', undefined, T1, 'changed'],
    ['an unreadable recorded time', 'garbage', T1, 'changed'],
  ] as const)('%s: %s', (_label, recorded, queued, expected) => {
    expect(resumeDecision(recorded, queued)).toBe(expected);
  });

  it('records the queued modification time in the sidecar', () => {
    const sidecar = buildSidecar({
      doc: { ...DOC, modifiedAt: T1 },
      kind: 'doc',
      format: 'docx',
      bytes: 1,
      sha256: 'a'.repeat(64),
      exportedAt: new Date(T2),
      editorUrl: 'https://docs.proton.me/doc',
      toolVersion: '1.2.3',
    });
    expect(sidecar.sourceModifiedAt).toBe(T1);
    expect(SidecarSchema.parse(sidecar)).toEqual(sidecar);
  });

  it('an outdated export is not resumed; a newer one beside it is', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await exportFile(target, 'old', { ...DOC, modifiedAt: T1 });
    const changed = { ...DOC, modifiedAt: T2 };
    const before = await scanExistingExports(tmp, changed, 'docx');
    expect(before.current).toBeNull();
    expect(before.outdated?.file).toBe(target);
    expect(await findExistingExport(tmp, { ...DOC, modifiedAt: T1 }, 'docx')).not.toBeNull();
    expect(await findExistingExport(tmp, DOC, 'docx')).not.toBeNull();

    await exportFile(withSuffix(target, 1), 'new', changed);
    const scan = await scanExistingExports(tmp, changed, 'docx');
    expect(scan.current?.file).toBe(withSuffix(target, 1));
    expect(scan.outdated?.file).toBe(target);
  });

  it('a re-export is a duplicate only with the same content fingerprint', () => {
    expect(reexportResult('zip-entries:abc', 'zip-entries:abc')).toBe('duplicate');
    expect(reexportResult('zip-entries:abc', 'zip-entries:abd')).toBe('changed');
  });

  it('a duplicate is removed; the earlier sidecar takes the newer time and is current again', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await exportFile(target, 'same', { ...DOC, modifiedAt: T1 });
    const changed = { ...DOC, modifiedAt: T2 };
    const previous = (await scanExistingExports(tmp, changed, 'docx')).outdated;
    if (previous === null) throw new Error('expected an outdated export');
    const duplicate = withSuffix(target, 1);
    await writeFile(duplicate, 'same');

    await discardDuplicateExport(duplicate, previous, T2, new Date('2026-12-08T03:00:00.000Z'));
    expect(existsSync(duplicate)).toBe(false);
    expect(await readFile(target, 'utf8')).toBe('same');
    const sidecar = SidecarSchema.parse(JSON.parse(await readFile(sidecarPath(target), 'utf8')));
    expect(sidecar).toMatchObject({
      sha256: sha('same'),
      sourceModifiedAt: T2,
      confirmedUnchangedAt: '2026-12-08T03:00:00.000Z',
    });
    expect((await findExistingExport(tmp, changed, 'docx'))?.file).toBe(target);
  });

  it('never removes the earlier export itself', async () => {
    const target = baseTargetPath(tmp, DOC, 'docx');
    await exportFile(target, 'same', { ...DOC, modifiedAt: T1 });
    const previous = (await scanExistingExports(tmp, { ...DOC, modifiedAt: T2 }, 'docx')).outdated;
    if (previous === null) throw new Error('expected an outdated export');
    await expect(discardDuplicateExport(target, previous, T2, new Date())).rejects.toThrow(
      UnsafePathError,
    );
    expect(await readFile(target, 'utf8')).toBe('same');
  });
});

interface TestEntry {
  name: string;
  data: string;
}

/**
 * A minimal zip writer (stored entries, no compression): local headers, central directory and
 * end record, with the given DOS time and date on every entry.
 */
function zip(entries: readonly TestEntry[], dosTime: number, dosDate: number): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function docx(document: string, exportedAt: string): TestEntry[] {
  return [
    { name: '[Content_Types].xml', data: '<Types/>' },
    {
      name: 'docProps/core.xml',
      data: `<cp:coreProperties><dc:creator>Un-named</dc:creator><dcterms:created>${exportedAt}</dcterms:created><dcterms:modified>${exportedAt}</dcterms:modified></cp:coreProperties>`,
    },
    {
      name: 'docProps/app.xml',
      data: `<Properties><TotalTime>${exportedAt.length}</TotalTime></Properties>`,
    },
    { name: 'word/document.xml', data: document },
  ];
}

describe('content fingerprint', () => {
  it('ignores entry timestamps and the export dates in docProps', async () => {
    const first = path.join(tmp, 'a.docx');
    const second = path.join(tmp, 'b.docx');
    const edited = path.join(tmp, 'c.docx');
    await writeFile(first, zip(docx('<w:t>Hello</w:t>', '2026-12-08T01:00:00Z'), 0x0800, 0x5d88));
    await writeFile(second, zip(docx('<w:t>Hello</w:t>', '2026-12-08T05:29:24Z'), 0x2b4c, 0x5d88));
    await writeFile(edited, zip(docx('<w:t>Hellp</w:t>', '2026-12-08T01:00:00Z'), 0x0800, 0x5d88));

    expect(await sha256File(first)).not.toBe(await sha256File(second));
    const a = await contentFingerprint(first);
    expect(a).toMatch(/^zip-entries:[0-9a-f]{64}$/);
    expect(await contentFingerprint(second)).toBe(a);
    expect(await contentFingerprint(edited)).not.toBe(a);
  });

  it('detects a zip by its magic, not its extension; anything else is its SHA-256', async () => {
    const disguised = path.join(tmp, 'sheet.bin');
    await writeFile(disguised, zip([{ name: 'xl/workbook.xml', data: '<workbook/>' }], 0, 0x5d88));
    expect(await contentFingerprint(disguised)).toMatch(/^zip-entries:/);

    const text = path.join(tmp, 'notes.md');
    await writeFile(text, '# Notes\n');
    expect(await contentFingerprint(text)).toBe(`sha256:${sha('# Notes\n')}`);

    // Starts like a zip but has no readable central directory: bytes.
    const broken = path.join(tmp, 'broken.docx');
    await writeFile(broken, Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(40)]));
    expect(await contentFingerprint(broken)).toMatch(/^sha256:/);
  });
});

describe('error screenshots', () => {
  it('are named after a file-safe uid under _errors/', () => {
    expect(uidSafe('vol==~link==')).toBe('vol___link__');
    expect(uidSafe('a/../b')).toBe('a____b');
    expect(errorScreenshotPath('/out', 'vol==~link==')).toBe(
      path.join('/out', '_errors', 'vol___link__.png'),
    );
  });
});
