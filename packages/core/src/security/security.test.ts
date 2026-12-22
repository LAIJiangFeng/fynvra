import { describe, expect, it } from 'vitest';
import { isSensitivePath, normalizeRepoPath } from './paths';

describe('normalizeRepoPath', () => {
  it.each([
    ['a\\b\\c.ts', 'a/b/c.ts'],
    ['./a/./b', 'a/b'],
    ['a/../b', 'b'],
    ['.github/x.yml', '.github/x.yml'],
    ['../x', null],
    ['a/../../x', null],
    ['/etc/passwd', null],
    ['C:\\x', null],
    ['\\\\server\\share', null],
    ['~/x', null],
    ['', null],
    ['.', null],
    ['a\u0000b', null],
    ['package.json::$DATA', null],
    ['package.json.', null],
    ['package.json ', null],
    ['src/*.json', null],
  ])('%j → %j', (raw, expected) => {
    expect(normalizeRepoPath(raw)).toBe(expected);
  });
});

describe('isSensitivePath', () => {
  it.each([
    '.env',
    '.env.local',
    'config/.env.production',
    'key.pem',
    'id_rsa',
    'id_ed25519.pub',
    'a/.netrc',
    'certs\\Server.KEY',
    'ENV~1',
    '.env ',
    '.env.',
    '.env::$DATA',
    'config/.env:x',
    '.ſsh/id_rſa',
    'certs/server.\u212Aey',
    'config/.ENV.ıocal',
  ])('命中 %s', (path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it.each(['id_utils.ts', 'environment.ts', 'src/env.ts', 'ſrc/env.ts'])('不命中 %s', (path) => {
    expect(isSensitivePath(path)).toBe(false);
  });
});
