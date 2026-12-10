import type { PiUltraRpcSession } from './session';

interface RegistryEntry {
  cwd: string;
  binaryPath: string;
  session: PiUltraRpcSession;
}

const sessions = new Map<string, RegistryEntry>();

/** 获取或重建指定 Fynvra 会话对应的 `pi --mode rpc` 子进程客户端 */
export async function getOrOpenPiUltraSession(
  fynvraSessionId: string,
  cwd: string,
  binaryPath: string,
  factory: () => Promise<PiUltraRpcSession>
): Promise<PiUltraRpcSession> {
  const existing = sessions.get(fynvraSessionId);
  if (existing) {
    if (existing.cwd === cwd && existing.binaryPath === binaryPath && existing.session.isAlive()) {
      return existing.session;
    }
    sessions.delete(fynvraSessionId);
    await existing.session.close();
  }

  const session = await factory();
  sessions.set(fynvraSessionId, { cwd, binaryPath, session });
  return session;
}

/** 关闭并清理单个会话持有的 `pi --mode rpc` 子进程 */
export async function closePiUltraSession(fynvraSessionId: string): Promise<void> {
  const entry = sessions.get(fynvraSessionId);
  if (!entry) return;
  sessions.delete(fynvraSessionId);
  await entry.session.close();
}

/** 在 Worker 进程退出或统一停机时关闭全部活跃 `pi --mode rpc` 子进程 */
export async function closeAllPiUltraSessions(): Promise<void> {
  const entries = [...sessions.values()];
  sessions.clear();
  await Promise.allSettled(entries.map((entry) => entry.session.close()));
}
