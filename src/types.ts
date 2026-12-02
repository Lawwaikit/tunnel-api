import type { Context } from "hono";

/**
 * Env 由 `wrangler types` 生成；此处在类型层补充 KV 绑定和可选密钥。
 * 修改 wrangler 配置后记得重新运行 `npm run cf-typegen`。
 */
export type TunnelEnv = Env & {
	TUNNEL: KVNamespace;
	/** 可选：GitHub Webhook Secret，设置后校验 X-Hub-Signature-256 */
	GITHUB_WEBHOOK_SECRET?: string;
	/** 可选：更新隧道接口的 Bearer Token，设置后强制鉴权 */
	UPDATE_TUNNEL_TOKEN?: string;
};

export type AppContext = Context<{ Bindings: TunnelEnv }>;
