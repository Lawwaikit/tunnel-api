import type { Handler } from "hono";
import { log, requestFields } from "../logger";
import { normalizeTunnelName } from "../tunnelName";
import { type AppEnv } from "../types";

/** 不应透传的请求头（逐跳头、CF 内部头、由 fetch 自行计算的头） */
const SKIP_REQUEST_HEADERS = new Set([
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"keep-alive",
	"upgrade",
	"te",
	"trailer",
	"proxy-authenticate",
	"proxy-authorization",
	"accept-encoding",
	"cf-connecting-ip",
	"cf-ipcountry",
	"cf-ray",
	"cf-visitor",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
]);

/** 回传响应时不透传的头 */
const SKIP_RESPONSE_HEADERS = new Set([
	"connection",
	"content-encoding",
	"content-length",
	"transfer-encoding",
	"keep-alive",
	"upgrade",
	"te",
	"trailer",
]);

function parseHttpUrl(value: string): URL | null {
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

/** Jenkins GitHub 插件的 webhook 入口；该路径豁免 CSRF crumb 校验。 */
const JENKINS_WEBHOOK_PATH = "/github-webhook/";

/**
 * KV 里通常只存隧道根域名，直接 POST 到 "/" 会被 Jenkins 的 CSRF crumb 拦截
 * （403 No valid crumb）。根地址自动补 /github-webhook/；已写完整路径则原样使用，
 * 这样同一个 Worker 也能转发到非 Jenkins 的 webhook 地址。
 */
function resolveTargetUrl(value: string): URL | null {
	const url = parseHttpUrl(value);
	if (!url) return null;
	if (url.pathname === "/" || url.pathname === "") {
		url.pathname = JENKINS_WEBHOOK_PATH;
	}
	return url;
}

function hexToBytes(hex: string): Uint8Array | null {
	if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
		return null;
	}
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i += 1) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

/** GitHub 官方校验方式：HMAC-SHA256 + X-Hub-Signature-256 */
async function verifyGitHubSignature(
	secret: string,
	signatureHeader: string | undefined,
	payload: ArrayBuffer,
): Promise<boolean> {
	if (!signatureHeader?.startsWith("sha256=")) {
		return false;
	}

	const signature = hexToBytes(signatureHeader.slice("sha256=".length));
	if (!signature) {
		return false;
	}

	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["verify"],
	);
	return crypto.subtle.verify("HMAC", key, signature, payload);
}

/**
 * 旧的无名称路径兼容逻辑：先找历史 key JENKINS_TUNNEL / JENKINS_TUNNEl，
 * 再在 KV 里找任意含 JENKINS 的隧道主 key（跳过 _HTTP / _HTTPS 变体）。
 */
async function findLegacyTarget(kv: KVNamespace): Promise<string | undefined> {
	for (const key of ["JENKINS_TUNNEL", "JENKINS_TUNNEl"]) {
		const value = await kv.get(key);
		if (value?.trim()) return value.trim();
	}

	let cursor: string | undefined;
	do {
		const page = await kv.list({ cursor });
		for (const item of page.keys) {
			const name = item.name;
			if (
				name.toUpperCase().includes("JENKINS") &&
				!/_HTTPS?$/.test(name.toUpperCase())
			) {
				const value = await kv.get(name);
				if (value?.trim()) return value.trim();
			}
		}
		cursor = page.list_complete ? undefined : page.cursor;
	} while (cursor);

	return undefined;
}

export const githubWebhook: Handler<AppEnv> = async (c) => {
	if (c.req.method !== "POST") {
		log.warn("webhook.method_not_allowed", {
			...requestFields(c),
			actual_method: c.req.method,
		});
		return c.json({ error: "Method Not Allowed" }, 405, { Allow: "POST" });
	}

	// 必须读取原始 body：签名校验和转发都依赖未经解析的字节
	const payload = await c.req.raw.arrayBuffer();

	const secret = c.env.GITHUB_WEBHOOK_SECRET;
	if (
		secret &&
		!(await verifyGitHubSignature(
			secret,
			c.req.header("X-Hub-Signature-256"),
			payload,
		))
	) {
		log.warn("webhook.invalid_signature", requestFields(c));
		return c.json({ error: "Invalid webhook signature" }, 401);
	}

	const rawName = c.req.param("tunnel_name");
	const tunnelName = rawName ? normalizeTunnelName(rawName) : undefined;

	let targetUrl: string | undefined;
	if (tunnelName) {
		targetUrl = (await c.env.TUNNEL.get(tunnelName))?.trim() || undefined;
	} else {
		targetUrl = await findLegacyTarget(c.env.TUNNEL);
	}

	if (!targetUrl) {
		log.warn("webhook.target_missing", {
			...requestFields(c),
			tunnel_name: tunnelName ?? null,
		});
		return c.json(
			{
				error: tunnelName
					? `转发地址未配置：KV 中找不到 ${tunnelName}`
					: "转发地址未配置：KV 中找不到 JENKINS_TUNNEL 或任何含 JENKINS 的隧道",
			},
			500,
		);
	}

	const target = resolveTargetUrl(targetUrl);
	if (!target) {
		log.warn("webhook.invalid_target_url", {
			...requestFields(c),
			tunnel_name: tunnelName ?? null,
			target_url: targetUrl,
		});
		return c.json(
			{
				error: tunnelName
					? `KV 中的 ${tunnelName} 不是合法的 http(s) URL`
					: "KV 中的转发地址不是合法的 http(s) URL",
			},
			500,
		);
	}

	const headers = new Headers();
	c.req.raw.headers.forEach((value, name) => {
		if (!SKIP_REQUEST_HEADERS.has(name.toLowerCase())) {
			headers.set(name, value);
		}
	});

	let upstream: Response;
	const forwardStart = Date.now();
	try {
		upstream = await fetch(target.toString(), {
			method: "POST",
			headers,
			body: payload,
			// GitHub 对 webhook 投递的等待上限约 10 秒，超时必须更短，
			// 否则上游慢时 GitHub 会先判超时并重试。
			signal: AbortSignal.timeout(8_000),
		});
	} catch (error) {
		log.error("webhook.forward_failed", {
			...requestFields(c),
			tunnel_name: tunnelName ?? null,
			target_url: target.toString(),
			duration_ms: Date.now() - forwardStart,
			detail: error instanceof Error ? error.message : String(error),
		});
		return c.json(
			{
				error: "转发失败",
				detail: error instanceof Error ? error.message : String(error),
			},
			502,
		);
	}

	log.info("webhook.forwarded", {
		...requestFields(c),
		tunnel_name: tunnelName ?? null,
		target_url: target.toString(),
		upstream_status: upstream.status,
		duration_ms: Date.now() - forwardStart,
		payload_bytes: payload.byteLength,
	});

	const responseHeaders = new Headers();
	upstream.headers.forEach((value, name) => {
		if (!SKIP_RESPONSE_HEADERS.has(name.toLowerCase())) {
			responseHeaders.set(name, value);
		}
	});

	return new Response(upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: responseHeaders,
	});
};
