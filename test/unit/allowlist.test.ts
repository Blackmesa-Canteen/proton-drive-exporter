import { describe, expect, it } from 'vitest';

import {
  ALLOWED_COMMAND_PREFIXES,
  DisallowedCommandError,
  assertAllowed,
} from '../../src/protonCli/allowlist.js';

describe('ALLOWED_COMMAND_PREFIXES', () => {
  it('is exactly the read-only set from docs/facts.md', () => {
    expect(ALLOWED_COMMAND_PREFIXES).toEqual([
      ['version'],
      ['filesystem', 'list'],
      ['filesystem', 'info'],
      ['filesystem', 'download'],
      ['photo', 'download'],
      ['takeout', 'run'],
      ['auth', 'logout'],
    ]);
  });
});

describe('assertAllowed', () => {
  it.each(ALLOWED_COMMAND_PREFIXES.map((prefix) => [prefix.join(' '), prefix]))(
    'allows %s',
    (_label, prefix) => {
      expect(() => assertAllowed([...prefix])).not.toThrow();
    },
  );

  it.each([
    [['filesystem', 'list', '/my-files', '--type', 'folder']],
    [['filesystem', 'download', '/my-files/a', '/tmp/out', '--recursive']],
    [['takeout', 'run', '/tmp/out', '--include', 'my-files', '--include', 'photos']],
    [['filesystem', 'list', '/my-files/notes; final.txt']],
  ])('allows arguments after an allowlisted prefix: %j', (argv) => {
    expect(() => assertAllowed(argv)).not.toThrow();
  });

  const writeCommands = [
    'filesystem upload',
    'filesystem move',
    'filesystem rename',
    'filesystem copy',
    'filesystem create-folder',
    'filesystem trash',
    'filesystem delete',
    'filesystem restore',
    'filesystem empty-trash',
    'sharing invite',
    'sharing share',
    'album create',
    'photo upload',
    'auth login',
  ];

  it.each(writeCommands)('refuses %s', (command) => {
    expect(() => assertAllowed([...command.split(' '), '/my-files/x'])).toThrow(
      DisallowedCommandError,
    );
  });

  it.each([
    ['empty argv', []],
    ['command group without subcommand', ['filesystem']],
    ['unknown command', ['help']],
    ['leading global flag', ['--verbose', 'filesystem', 'trash', '/my-files/x']],
    ['case variation', ['Filesystem', 'list']],
    ['semicolon glued to the subcommand', ['takeout', 'run;', 'filesystem', 'trash', '/my-files']],
    ['semicolon glued to the command', ['takeout;', 'run', '/tmp/out']],
    [
      'standalone semicolon after takeout run',
      ['takeout', 'run', '/tmp/out', ';', 'filesystem', 'trash', '/my-files'],
    ],
    ['standalone && after version', ['version', '&&', 'filesystem', 'delete', '/my-files']],
    ['newline in an argument', ['takeout', 'run', '/tmp/out\nfilesystem trash /my-files']],
    ['NUL in an argument', ['filesystem', 'list', '/my-files\u0000']],
  ])('refuses %s', (_label, argv) => {
    expect(() => assertAllowed(argv)).toThrow(DisallowedCommandError);
  });

  it('does not put arguments beyond the command into the error message', () => {
    try {
      assertAllowed(['filesystem', 'trash', '/my-files/Private diary']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DisallowedCommandError);
      expect((error as Error).message).not.toContain('Private diary');
      expect((error as Error).message).toContain('filesystem trash');
    }
  });
});
