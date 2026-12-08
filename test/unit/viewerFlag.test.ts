import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  lowerViewerFlag,
  raiseViewerFlag,
  viewerFlagFile,
  withViewerFlag,
} from '../../src/tui/viewerFlag.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'pde-flag-'));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('viewer flag', () => {
  it('is read from PDE_VIEWER_FLAG_FILE', () => {
    expect(viewerFlagFile({})).toBeUndefined();
    expect(viewerFlagFile({ PDE_VIEWER_FLAG_FILE: ' ' })).toBeUndefined();
    expect(viewerFlagFile({ PDE_VIEWER_FLAG_FILE: '/tmp/pde.x/web/open.flag' })).toBe(
      '/tmp/pde.x/web/open.flag',
    );
  });

  it('holds only a timestamp and can be removed twice', async () => {
    const file = path.join(tmp, 'open.flag');
    await raiseViewerFlag(file, new Date('2026-12-08T10:00:00.000Z'));
    expect(await readFile(file, 'utf8')).toBe('2026-12-08T10:00:00.000Z\n');
    await lowerViewerFlag(file);
    expect(existsSync(file)).toBe(false);
    await lowerViewerFlag(file);
  });

  it('exists exactly while the login prompt waits, for every login request', async () => {
    const file = path.join(tmp, 'open.flag');
    const env = { PDE_VIEWER_FLAG_FILE: file };
    const seen: boolean[] = [];
    for (const answer of [true, false]) {
      const result = await withViewerFlag(
        () => {
          seen.push(existsSync(file));
          return Promise.resolve(answer);
        },
        { env },
      );
      expect(result).toBe(answer);
      expect(existsSync(file)).toBe(false);
    }
    expect(seen).toEqual([true, true]);
  });

  it('is removed when the prompt throws', async () => {
    const file = path.join(tmp, 'open.flag');
    await expect(
      withViewerFlag(() => Promise.reject(new Error('cancelled')), {
        env: { PDE_VIEWER_FLAG_FILE: file },
      }),
    ).rejects.toThrow('cancelled');
    expect(existsSync(file)).toBe(false);
  });

  it('never stops the prompt: without the variable, or when the flag cannot be written', async () => {
    expect(await withViewerFlag(() => Promise.resolve('ok'), { env: {} })).toBe('ok');
    const errors: unknown[] = [];
    const file = path.join(tmp, 'missing-dir', 'open.flag');
    const result = await withViewerFlag(() => Promise.resolve('ok'), {
      env: { PDE_VIEWER_FLAG_FILE: file },
      onError: (error) => errors.push(error),
    });
    expect(result).toBe('ok');
    expect(errors).toHaveLength(1);
  });
});
