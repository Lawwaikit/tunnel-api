import { fromHono } from "chanfana";
import { Hono } from "hono";
import { githubWebhook } from "./endpoints/githubWebhook";
import { UpdateTunnel } from "./endpoints/updateTunnel";
import { UpdateTunnels } from "./endpoints/updateTunnels";
import { log, newRequestId, requestFields } from "./logger";
import { type AppEnv } from "./types";

// Start a Hono app
const app = new Hono<AppEnv>();

/**
 * 请求日志中间件：每个请求都会打一条 request.complete，
 * 记录 method / path / status / 耗时 / request_id，异常都会被记下。
 */
app.use("*", async (c, next) => {
	const requestId = newRequestId();
	c.set("requestId", requestId);
	const start = Date.now();

	const fields = requestFields(c);
	log.info("request.start", {
		...fields,
		user_agent: c.req.header("User-Agent"),
		cf_ray: c.req.header("CF-Ray"),
	});

	try {
		await next();
		log.info("request.complete", {
			...fields,
			status: c.res.status,
			duration_ms: Date.now() - start,
		});
	} catch (error) {
		log.error("request.error", {
			...fields,
			status: 500,
			duration_ms: Date.now() - start,
			detail: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
});

// Setup OpenAPI registry
const openapi = fromHono(app, {
	docs_url: "/",
});

// 更新单条隧道：兼容手动调用 / 老脚本
openapi.post("/update-tunnel", UpdateTunnel);
// 更新全部隧道：同步脚本每次批量上报所有隧道，并统一带 KV 过期时间
openapi.post("/update-tunnels", UpdateTunnels);

// GitHub Webhook 转发：按隧道名查 KV，转发到不同地址。
// 例：POST /github-webhook/example_tunnel -> KV key EXAMPLE_TUNNEL
// 同时兼容大小写和结尾斜杠。
app.all("/github-webhook/:tunnel_name", githubWebhook);
app.all("/github-webhook/:tunnel_name/", githubWebhook);

// 旧路径兼容（不带隧道名）：回退到 JENKINS_TUNNEL 等含 JENKINS 的 key
app.all("/github-webhook/", githubWebhook);
app.all("/github-webhook", githubWebhook);

// 未匹配路由也要有日志，便于排查 404
app.notFound((c) => {
	log.warn("route.not_found", requestFields(c));
	return c.json({ error: "Not Found" }, 404);
});

// 兜底错误处理：返回 JSON，并已由中间件记录 request.error
app.onError((error, c) => {
	return c.json({ success: false, error: "Internal Server Error" }, 500);
});

// Export the Hono app
export default app;
