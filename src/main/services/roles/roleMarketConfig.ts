/**
 * 角色市场注册表的发布基址（GitHub 仓库 dist 分支的 raw 地址，以 `/` 结尾，契约 v1）。
 * 仓库建好前留空。
 */
export const ROLE_MARKET_BASE_URL = '';

/**
 * 验 roles-index.json 签名用的 Ed25519 公钥（SPKI PEM），任意一把通过即可。
 * 列表为空时角色市场显示「暂未开放」（configured: false），不发任何网络请求。
 */
export const ROLE_MARKET_PUBLIC_KEYS: string[] = [];

/** 注册表仓库（`owner/name`），供后续「发布到市场」使用；仓库建好前留空 */
export const ROLE_MARKET_REPOSITORY = '';
