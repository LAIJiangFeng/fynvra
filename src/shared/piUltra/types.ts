/** Google AI Ultra (Pi CLI) 的自定义 Api 标识类型 */
export type { PiUltraApiId } from './constants';

/** Pi CLI 可用到的思考档位（兼容 Fynvra 思考档位体系） */
export type PiUltraThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** 官方 pi CLI 中 Google AI Ultra 试点模型实际支持的思考档位 */
export type PiUltraSupportedThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** Pi CLI 可执行文件的定位来源 */
export type PiUltraBinarySource = 'custom' | 'path' | 'default' | 'none';

/** 本机官方 Pi CLI Google AI Ultra 登录与可用性状态 */
export type PiUltraAuthStatus =
  | 'signed-in'
  | 'signed-out'
  | 'too-old'
  | 'not-installed'
  | 'unknown';

/** 单个 Google AI Ultra (Pi CLI) 模型条目 */
export interface PiUltraModelEntry {
  id: string;
  name: string;
  thinkingLevels: readonly PiUltraSupportedThinkingLevel[];
  defaultThinking: PiUltraSupportedThinkingLevel;
}

/** 传给 Renderer 设置面板与 IPC 的 Pi Ultra 状态视图 */
export interface PiUltraStatusView {
  enabled: boolean;
  customBinaryPath?: string;
  resolvedBinaryPath?: string;
  binarySource: PiUltraBinarySource;
  version?: string;
  status: PiUltraAuthStatus;
  models: PiUltraModelEntry[];
  reason?: string;
  error?: string;
  checkedAt?: number;
  /** 后台 `pi auth login` 是否正在等待浏览器回调 */
  loginInProgress?: boolean;
  /** 最近一次浏览器授权流程失败时的错误信息 */
  loginError?: string;
}

/** `pi auth check --provider google-ai-ultra --json` 解析后的原始结构 */
export interface PiAuthCheckPayload {
  status: 'ready' | 'not_ready' | 'invalid';
  provider?: string;
  reason?: string;
}

/** `probePiUltraAuth` 返回的纯探测结果 */
export interface PiUltraProbeResult {
  resolvedBinaryPath?: string;
  binarySource: PiUltraBinarySource;
  version?: string;
  status: PiUltraAuthStatus;
  models: PiUltraModelEntry[];
  reason?: string;
  error?: string;
  checkedAt: number;
}
