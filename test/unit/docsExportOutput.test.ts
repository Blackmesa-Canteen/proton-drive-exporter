import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SidecarSchema,
  UnsafePathError,
  baseTargetPath,
  buildSidecar,
  errorScreenshotPath,
  findExistingExport,
  freeTargetPath,
  placeFile,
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

describe('error screenshots', () => {
  it('are named after a file-safe uid under _errors/', () => {
    expect(uidSafe('vol==~link==')).toBe('vol___link__');
    expect(uidSafe('a/../b')).toBe('a____b');
    expect(errorScreenshotPath('/out', 'vol==~link==')).toBe(
      path.join('/out', '_errors', 'vol___link__.png'),
    );
  });
});
