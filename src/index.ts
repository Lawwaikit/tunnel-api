import { fromHono } from "chanfana";
import { Hono } from "hono";
import { githubWebhook } from "./endpoints/githubWebhook";
import { UpdateTunnel } from "./endpoints/updateTunnel";
import { type TunnelEnv } from "./types";

// Start a Hono app
const app = new Hono<{ Bindings: TunnelEnv }>();

// Setup OpenAPI registry
const openapi = fromHono(app, {
	docs_url: "/",
});

// 更新隧道 URL：接收 { tunnel_name, tunnel_url }，写入 TUNNEL KV
openapi.post("/update-tunnel", UpdateTunnel);

// GitHub Webhook 转发：原始请求体转发到 KV 中 JENKINS_TUNNEL 指向的地址
// 同时兼容带/不带结尾斜杠两种路径
app.all("/github-webhook/", githubWebhook);
app.all("/github-webhook", githubWebhook);

// Export the Hono app
export default app;
