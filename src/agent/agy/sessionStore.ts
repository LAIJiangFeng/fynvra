import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asRecord } from '@shared/guards';

interface StoredMapping {
  agySessionId: string;
  cwd: string;
  updatedAt: number;
}

export interface AgySessionStore {
  get(fynvraSessionId: string, cwd: string): string | undefined;
  set(fynvraSessionId: string, cwd: string, agySessionId: string): void;
  delete(fynvraSessionId: string): void;
}

function normalizeCwd(cwd: string): string {
  const stripped = cwd.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped;
}

function readMappings(filePath: string): Record<string, StoredMapping> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')));
    if (!parsed) return {};
    const out: Record<string, StoredMapping> = {};
    for (const [key, raw] of Object.entries(parsed)) {
      const row = asRecord(raw);
      if (
        typeof row?.agySessionId === 'string' &&
        row.agySessionId &&
        typeof row.cwd === 'string' &&
        row.cwd
      ) {
        out[key] = {
          agySessionId: row.agySessionId,
          cwd: row.cwd,
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeMappings(filePath: string, data: Record<string, StoredMapping>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

/** Persist Fynvra sessionId -> `agy` sessionId per workspace directory cleanly. */
export function createAgySessionStore(agentDir: string): AgySessionStore {
  const filePath = join(agentDir, 'sessions', 'agy-sessions.json');
  return {
    get(fynvraSessionId, cwd) {
      const entry = readMappings(filePath)[fynvraSessionId];
      if (!entry) return undefined;
      return normalizeCwd(entry.cwd) === normalizeCwd(cwd) ? entry.agySessionId : undefined;
    },
    set(fynvraSessionId, cwd, agySessionId) {
      const current = readMappings(filePath);
      current[fynvraSessionId] = { agySessionId, cwd, updatedAt: Date.now() };
      writeMappings(filePath, current);
    },
    delete(fynvraSessionId) {
      const current = readMappings(filePath);
      if (!(fynvraSessionId in current)) return;
      delete current[fynvraSessionId];
      writeMappings(filePath, current);
    },
  };
}
