import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { StreamedJsonParseError, parseStreamedJsonArray } from '../../src/protonCli/spawn.js';

const fixture = readFileSync(
  new URL('../fixtures/filesystem-list.stdout.txt', import.meta.url),
  'utf8',
);

describe('parseStreamedJsonArray', () => {
  it('parses the streamed array format of the official CLI', () => {
    const items = parseStreamedJsonArray(fixture);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ mediaType: 'application/vnd.proton.doc' });
  });

  it('parses an empty array', () => {
    expect(parseStreamedJsonArray('[\n]\n')).toEqual([]);
    expect(parseStreamedJsonArray('[]')).toEqual([]);
  });

  it('skips stray lines before the array', () => {
    expect(parseStreamedJsonArray('warning: something\n[\n{"a":1},\n{"a":2}\n]\n')).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });

  it('reports truncated output with the items read so far', () => {
    const truncated = '[\n{"a":1},\n{"a":2},\n';
    try {
      parseStreamedJsonArray(truncated);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(StreamedJsonParseError);
      expect((error as StreamedJsonParseError).truncated).toBe(true);
      expect((error as StreamedJsonParseError).partial).toEqual([{ a: 1 }, { a: 2 }]);
    }
  });

  it.each([
    ['empty output', ''],
    ['a JSON object', '{"a":1}'],
    ['no array at all', 'not json'],
    ['a broken element', '[\n{"a":1},\n{"a":\n]\n'],
  ])('throws on %s', (_label, input) => {
    expect(() => parseStreamedJsonArray(input)).toThrow(StreamedJsonParseError);
  });
});
