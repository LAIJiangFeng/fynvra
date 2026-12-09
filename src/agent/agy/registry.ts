import type { AgySession } from './session';

interface RegistryEntry {
  cwd: string;
  session: AgySession;
}

const sessions = new Map<string, RegistryEntry>();
const pendingOpens = new Map<string, Promise<AgySession>>();

function normalizeCwd(cwd: string): string {
  const cleaned = cwd.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

export async function getOrOpenAgySession(
  fynvraSessionId: string,
  cwd: string,
  opener: () => Promise<AgySession>
): Promise<AgySession> {
  const existing = sessions.get(fynvraSessionId);
  if (existing) {
    if (existing.session.isAlive() && normalizeCwd(existing.cwd) === normalizeCwd(cwd)) {
      return existing.session;
    }
    sessions.delete(fynvraSessionId);
    await existing.session.close().catch(() => undefined);
  }

  const inflight = pendingOpens.get(fynvraSessionId);
  if (inflight) return inflight;

  const openPromise = opener()
    .then((session) => {
      sessions.set(fynvraSessionId, { cwd, session });
      return session;
    })
    .finally(() => {
      if (pendingOpens.get(fynvraSessionId) === openPromise) {
        pendingOpens.delete(fynvraSessionId);
      }
    });

  pendingOpens.set(fynvraSessionId, openPromise);
  return openPromise;
}

export function peekAgySession(fynvraSessionId: string): AgySession | undefined {
  return sessions.get(fynvraSessionId)?.session;
}

export async function closeAgySession(fynvraSessionId: string): Promise<void> {
  const inflight = pendingOpens.get(fynvraSessionId);
  if (inflight) {
    await inflight.then((session) => session.close()).catch(() => undefined);
  }
  const existing = sessions.get(fynvraSessionId);
  if (!existing) return;
  sessions.delete(fynvraSessionId);
  await existing.session.close().catch(() => undefined);
}

export async function closeAllAgySessions(): Promise<void> {
  const ids = [...new Set([...sessions.keys(), ...pendingOpens.keys()])];
  await Promise.all(ids.map((id) => closeAgySession(id)));
}
