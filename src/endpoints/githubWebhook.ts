import type { Handler } from "hono";
import { type TunnelEnv } from "../types";

/**
 * 转发目标在 KV 中的 key。
 * 用户给出的 key 写作 JENKINS_TUNNEl（末尾为小写 l），通常是 JENKINS_TUNNEL 的笔误，
 * 因此两个都查，优先使用全大写的 JENKINS_TUNNEL。
 */
const TARGET_KEYS = ["JENKINS_TUNNEL", "JENKINS_TUNNEl"] as const;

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
 * cpolar 同步脚本写进 KV 的通常只是隧道根地址，直接 POST 到 Jenkins 的 "/" 会被
 * CSRF crumb 拦截（403 No valid crumb）。根地址自动补上 /github-webhook/；
 * KV 里已经写了完整路径时保持原样。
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

export const githubWebhook: Handler<{ Bindings: TunnelEnv }> = async (c) => {
	if (c.req.method !== "POST") {
		return c.json({ error: "Method Not Allowed" }, 405, { Allow: "POST" });
	}

	// 必须读取原始 body：签名校验和转发都依赖未经解析的字节
	const payload = await c.req.raw.arrayBuffer();

	const secret = c.env.GITHUB_WEBHOOK_SECRET;
	if (secret && !(await verifyGitHubSignature(secret, c.req.header("X-Hub-Signature-256"), payload))) {
		return c.json({ error: "Invalid webhook signature" }, 401);
	}

	let targetUrl: string | undefined;
	for (const key of TARGET_KEYS) {
		const value = await c.env.TUNNEL.get(key);
		if (value?.trim()) {
			targetUrl = value.trim();
			break;
		}
	}

	if (!targetUrl) {
		return c.json(
			{ error: "转发地址未配置：KV 中找不到 JENKINS_TUNNEL" },
			500,
		);
	}

	const target = resolveTargetUrl(targetUrl);
	if (!target) {
		return c.json(
			{ error: "KV 中的 JENKINS_TUNNEL 不是合法的 http(s) URL" },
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
		return c.json(
			{
				error: "转发失败",
				detail: error instanceof Error ? error.message : String(error),
			},
			502,
		);
	}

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
