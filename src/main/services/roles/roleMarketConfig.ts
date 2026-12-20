/** 角色市场注册表的发布基址（`LAIJiangFeng/fynvra-roles` 的 dist 分支，契约 v1，以 `/` 结尾） */
export const ROLE_MARKET_BASE_URL =
  'https://raw.githubusercontent.com/LAIJiangFeng/fynvra-roles/dist/';

/**
 * 验 roles-index.json 签名用的 Ed25519 公钥（SPKI PEM），任意一把通过即可。
 * 对应私钥只存在注册表仓库的 GitHub secret `FYNVRA_ROLE_INDEX_SIGNING_KEY` 里。
 * 换密钥：先把新公钥加进列表并发布新版 Fynvra，再切换签名私钥，最后移除旧公钥。
 * 列表为空时角色市场显示「暂未开放」（configured: false），不发任何网络请求。
 */
export const ROLE_MARKET_PUBLIC_KEYS: string[] = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA4AmCDQ99dzRQxSPYGGW2uAem4wuG305tjTY4OrrOXSA=
-----END PUBLIC KEY-----
`,
];

/** 注册表仓库（`owner/name`），供「发布到市场」使用 */
export const ROLE_MARKET_REPOSITORY = 'LAIJiangFeng/fynvra-roles';
