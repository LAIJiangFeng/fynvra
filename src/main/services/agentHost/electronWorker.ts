import { utilityProcess } from 'electron';
// electron-vite 把 src/agent/index.ts 单独构建成 out/main 下的一个 chunk，这里拿到的是它的绝对路径
import agentWorkerPath from '../../../agent/index?modulePath';
import { prepareMagicContextHost } from './magicContextHost';
import type { WorkerProcess } from './workerClient';

/**
 * fork agent worker（Electron utilityProcess）。
 * PI_CODING_AGENT_DIR 指向 fynvra 的 agentDir：pi 在模块加载时读它，不设会落到用户的 ~/.pi/agent。
 * 模型 key 来自 providers.json，只经 spawn-session 交给 worker，不走环境变量。
 */
export function forkAgentWorker(
  agentDir: string,
  compactionThresholdTokens?: number
): WorkerProcess {
  // 在覆写 Fynvra 内部 PI_CODING_AGENT_DIR 前保留外部宿主变量，供官方 pi CLI 子进程还原用户认证目录
  const hostPiAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const child = utilityProcess.fork(agentWorkerPath, [], {
    serviceName: 'fynvra-agent-worker',
    env: {
      ...process.env,
      ...(hostPiAgentDir ? { FYNVRA_HOST_PI_AGENT_DIR: hostPiAgentDir } : {}),
      PI_CODING_AGENT_DIR: agentDir,
      ...prepareMagicContextHost(compactionThresholdTokens),
    },
  });
  let killOnSpawn = false;
  child.once('spawn', () => {
    if (killOnSpawn) child.kill();
  });
  let fatalError: 'V8 FatalError' | undefined;
  // 同一进程的致命错误只记类别，不读取或转发可能含环境变量的诊断报告。
  child.on('error', (type) => {
    if (type === 'FatalError') fatalError = 'V8 FatalError';
  });
  return {
    postMessage: (message) => child.postMessage(message),
    onMessage: (listener) => {
      child.on('message', listener);
    },
    onExit: (listener) => {
      child.once('exit', (code) => listener(code, fatalError));
    },
    kill: () => {
      // Electron 在 spawn 前没有 PID，此时直接 kill 会返回 false。
      if (child.pid === undefined) killOnSpawn = true;
      else child.kill();
    },
  };
}
