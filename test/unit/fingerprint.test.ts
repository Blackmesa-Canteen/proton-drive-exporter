import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { contentFingerprint, fingerprintAlgorithm } from '../../src/docsExport/fingerprint.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-fingerprint-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

interface TestEntry {
  name: string;
  data: string | Buffer;
}

/**
 * A minimal zip writer: local headers, central directory and end record, every entry deflated
 * (method 8) unless `stored`, with the given DOS time and date on every entry.
 */
function zip(entries: readonly TestEntry[], dosTime: number, stored = false): Buffer {
  const dosDate = 0x5d88;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const packed = stored ? data : deflateRawSync(data);
    const method = stored ? 0 : 8;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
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

const PNG_A = Buffer.from('89504e470d0a1a0a-image-a', 'latin1');
const PNG_B = Buffer.from('89504e470d0a1a0a-image-b', 'latin1');

interface DocxOptions {
  linkId: string;
  imageId: string;
  imageName: string;
  exportedAt: string;
  word?: string;
  images?: { id: string; name: string; data: Buffer }[];
}

/** A docx shaped like Proton's export: random rIds and media names, export time in core.xml. */
function docx(options: DocxOptions): TestEntry[] {
  const images = options.images ?? [{ id: options.imageId, name: options.imageName, data: PNG_A }];
  const word = options.word ?? 'Hello';
  return [
    { name: '[Content_Types].xml', data: '<Types><Default Extension="png"/></Types>' },
    {
      name: '_rels/.rels',
      data: '<Relationships><Relationship Id="rId1" Type="http://officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'docProps/core.xml',
      data: `<cp:coreProperties><dc:creator>Un-named</dc:creator><dcterms:created>${options.exportedAt}</dcterms:created><dcterms:modified>${options.exportedAt}</dcterms:modified></cp:coreProperties>`,
    },
    {
      name: 'word/_rels/document.xml.rels',
      data:
        '<?xml version="1.0"?><Relationships>' +
        `<Relationship Id="${options.linkId}" Type="http://hyperlink" Target="https://proton.me/" TargetMode="External"/>` +
        images
          .map(
            (image) =>
              `<Relationship Id="${image.id}" Type="http://image" Target="media/${image.name}"/>`,
          )
          .join('') +
        '</Relationships>',
    },
    {
      name: 'word/document.xml',
      data:
        `<w:document><w:p><w:hyperlink r:id="${options.linkId}"><w:t>${word}</w:t></w:hyperlink></w:p>` +
        images.map((image) => `<a:blip r:embed="${image.id}"/>`).join('') +
        '</w:document>',
    },
    ...images.map((image) => ({ name: `word/media/${image.name}`, data: image.data })),
  ];
}

async function fingerprintOf(name: string, entries: TestEntry[], dosTime: number) {
  const file = path.join(tmp, name);
  await writeFile(file, zip(entries, dosTime));
  return contentFingerprint(file);
}

const FIRST: DocxOptions = {
  linkId: 'rIdpwxm3mohqtgkucb_g8gcs',
  imageId: 'rIdaaa1',
  imageName: 'k3j4h5.png',
  exportedAt: '2026-12-08T01:59:39Z',
};
const SECOND: DocxOptions = {
  linkId: 'rIdqtk_tq4ppsbf0atyg1j3w',
  imageId: 'rIdbbb2',
  imageName: 'zz91qq.png',
  exportedAt: '2026-12-08T05:29:24Z',
};

describe('contentFingerprint', () => {
  it('two exports of the same Doc: other rIds, media names, times and core.xml, same fingerprint', async () => {
    const a = await fingerprintOf('a.docx', docx(FIRST), 0x0800);
    const b = await fingerprintOf('b.docx', docx(SECOND), 0x2b4c);
    expect(a).toMatch(/^ooxml1:[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('a changed word, another image or an added image is a different fingerprint', async () => {
    const base = await fingerprintOf('a.docx', docx(FIRST), 0x0800);
    expect(await fingerprintOf('word.docx', docx({ ...SECOND, word: 'Hellp' }), 0x0800)).not.toBe(
      base,
    );
    const otherImage = docx({
      ...SECOND,
      images: [{ id: 'rIdbbb2', name: 'zz91qq.png', data: PNG_B }],
    });
    expect(await fingerprintOf('image.docx', otherImage, 0x0800)).not.toBe(base);
    const added = docx({
      ...SECOND,
      images: [
        { id: 'rIdbbb2', name: 'zz91qq.png', data: PNG_A },
        { id: 'rIdccc3', name: 'p0p0p0.png', data: PNG_B },
      ],
    });
    expect(await fingerprintOf('added.docx', added, 0x0800)).not.toBe(base);
    const otherLink = docx(SECOND).map((entry) =>
      entry.name === 'word/_rels/document.xml.rels'
        ? {
            ...entry,
            data: String(entry.data).replace('https://proton.me/', 'https://example.org/'),
          }
        : entry,
    );
    expect(await fingerprintOf('link.docx', otherLink, 0x0800)).not.toBe(base);
  });

  it('a Sheet export differing only in core.xml and entry times is the same', async () => {
    const sheet = (exportedAt: string): TestEntry[] => [
      {
        name: 'xl/workbook.xml',
        data: '<workbook><sheets><sheet r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<Relationships><Relationship Id="rId1" Type="http://worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', data: '<sheetData><c><v>42</v></c></sheetData>' },
      {
        name: 'docProps/core.xml',
        data: `<dc:creator>Rows n Columns</dc:creator><dcterms:created>${exportedAt}</dcterms:created>`,
      },
    ];
    const a = await fingerprintOf('a.xlsx', sheet('2026-12-08T02:00:00Z'), 0x0800);
    expect(await fingerprintOf('b.xlsx', sheet('2026-12-08T06:00:00Z'), 0x3000)).toBe(a);
  });

  it('detects a zip by its magic; stored entries work; other files are their SHA-256', async () => {
    const disguised = path.join(tmp, 'export.bin');
    await writeFile(disguised, zip(docx(FIRST), 0, true));
    expect(await contentFingerprint(disguised)).toBe(
      await fingerprintOf('a.docx', docx(FIRST), 0x0800),
    );

    const text = path.join(tmp, 'notes.md');
    await writeFile(text, '# Notes\n');
    const sha = createHash('sha256').update('# Notes\n').digest('hex');
    expect(await contentFingerprint(text)).toBe(`sha256:${sha}`);

    // The zip magic without a readable central directory: bytes.
    const broken = path.join(tmp, 'broken.docx');
    await writeFile(broken, Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(40)]));
    expect(await contentFingerprint(broken)).toMatch(/^sha256:/);
  });

  it('a directory that names an entry it cannot unpack falls back to the CRC fingerprint', async () => {
    const good = zip([{ name: 'word/document.xml', data: '<w:t>Hi</w:t>' }], 0);
    // Compression method 99 in the central directory and the local header.
    const bad = Buffer.from(good);
    bad.writeUInt16LE(99, 8);
    const central = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bad.writeUInt16LE(99, central + 10);
    const file = path.join(tmp, 'odd.docx');
    await writeFile(file, bad);
    const fingerprint = await contentFingerprint(file);
    expect(fingerprint).toMatch(/^zipcrc1:/);
    expect(fingerprintAlgorithm(fingerprint)).toBe('zipcrc1');
    expect(fingerprintAlgorithm('ooxml1:abc')).toBe('ooxml1');
  });
});
