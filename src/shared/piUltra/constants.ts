/**
 * Google AI Ultra (Pi CLI) 集成共享常量定义。
 * 注意：`src/shared` 严禁引入 Node 或 Electron 模块。
 */

/** Fynvra 设置与模型目录中使用的外部 Provider 标识 */
export const PI_ULTRA_PROVIDER_ID = 'pi-google-ai-ultra';

/** Agent 运行时注册到 ModelRegistry 的内部 Provider 标识 */
export const PI_ULTRA_RUNTIME_PROVIDER_ID = 'fynvra-pi-google-ai-ultra';

/** 自定义 pi-ai Api 协议标识 */
export const PI_ULTRA_API_ID = 'pi-ultra-rpc' as const;

/** 自定义 pi-ai Api 协议标识类型 */
export type PiUltraApiId = typeof PI_ULTRA_API_ID;

/** 界面展示的 Provider 名称 */
export const PI_ULTRA_PROVIDER_NAME = 'Google AI Ultra (Pi CLI)';

/** 本机官方 pi CLI 最低版本要求 */
export const PI_ULTRA_MIN_VERSION = '1.9.0';

/** 注册到运行时模型仓库的占位凭据（真实鉴权完全由本机 pi CLI 进程完成） */
export const PI_ULTRA_PLACEHOLDER_API_KEY = 'pi-ultra-cli';

/** 模型上下文窗口上限（与 pi-ai@1.9.0 google-ai-ultra.json 对齐：1M） */
export const PI_ULTRA_CONTEXT_WINDOW = 1_048_576;

/** 模型单次最大输出 Token 数（与 pi-ai@1.9.0 google-ai-ultra.json 对齐：64K） */
export const PI_ULTRA_MAX_OUTPUT = 65_536;

/** 执行版本探测与登录状态检查的超时时间（毫秒） */
export const PI_ULTRA_PROBE_TIMEOUT_MS = 12_000;

/** 引导用户在终端登录的官方命令 */
export const PI_ULTRA_LOGIN_COMMAND = 'pi auth login google-ai-ultra';

/** 官方 pi CLI 内的 Provider ID */
export const PI_ULTRA_CLI_PROVIDER_ID = 'google-ai-ultra';

/** 官方 pi CLI 默认思考档位 */
export const PI_ULTRA_DEFAULT_THINKING = 'medium' as const;

/** 支持思考档位的模型能力有序序列，用于就近匹配 */
export const PI_ULTRA_THINKING_ORDER = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
] as const;
