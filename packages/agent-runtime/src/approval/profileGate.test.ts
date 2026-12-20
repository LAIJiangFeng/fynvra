import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApprovalRequestFn, createApprovalGate } from './gate';
import { filterSensitiveResults } from './profilePolicy';

let root: string;
let cwd: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fynvra-profile-gate-'));
  cwd = path.join(root, 'repo');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src', 'a.ts'), '');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('approval gate: retired profiles', () => {
  it('旧的 triage / restricted 档位：任何工具调用都直接拒绝，不问人', async () => {
    for (const profile of ['triage', 'restricted'] as const) {
      const request = vi.fn<ApprovalRequestFn>(async () => 'allowSession');
      const gate = createApprovalGate({ mode: 'full', request, profile: () => profile, cwd });
      for (const [toolName, input] of [
        ['read', { path: 'src/a.ts' }],
        ['bash', { command: 'pnpm lint' }],
      ] as const) {
        const result = await gate.check({ toolCallId: 'c', toolName, input });
        expect(result?.reason, `${profile} ${toolName}`).toContain('retired');
      }
      expect(request).not.toHaveBeenCalled();
    }
  });

  it('fails closed when the profile cannot be read', async () => {
    const gate = createApprovalGate({
      mode: 'full',
      request: async () => 'allow',
      profile: () => {
        throw new Error('gone');
      },
      cwd,
    });
    const result = await gate.check({ toolCallId: 'c', toolName: 'read', input: { path: 'x' } });
    expect(result).toMatchObject({ block: true });
  });
});

describe('filterSensitiveResults', () => {
  const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: { x: 1 } });

  it('drops grep matches and context lines from sensitive files', () => {
    const result = filterSensitiveResults(
      'grep',
      text(
        [
          '.env:1: PASSWORD=hunter2',
          'config/.env.local-2- TOKEN=x',
          'keys/server.pem:3: -----BEGIN',
          'src/a.ts:4: const PASSWORD_FIELD = 1;',
          'docs/a-1- b.md:2: PASSWORD',
        ].join('\n')
      )
    );
    expect(result.content).toEqual([
      { type: 'text', text: 'src/a.ts:4: const PASSWORD_FIELD = 1;\ndocs/a-1- b.md:2: PASSWORD' },
    ]);
    expect(result.details).toBeUndefined();
  });

  it('drops sensitive entries from find and ls and keeps other tools as they are', () => {
    expect(filterSensitiveResults('find', text('src/a.ts\n.env\nid_rsa.pub')).content).toEqual([
      { type: 'text', text: 'src/a.ts' },
    ]);
    expect(filterSensitiveResults('ls', text('.env\n.npmrc')).content).toEqual([
      { type: 'text', text: 'No results (sensitive files are hidden)' },
    ]);
    const untouched = text('src/a.ts');
    expect(filterSensitiveResults('ls', untouched)).toBe(untouched);
    const read = text('.env:1: x');
    expect(filterSensitiveResults('read', read)).toBe(read);
  });
});
