import { fromHono } from "chanfana";
import { Hono } from "hono";
import { githubWebhook } from "./endpoints/githubWebhook";
import { UpdateTunnel } from "./endpoints/updateTunnel";
import { UpdateTunnels } from "./endpoints/updateTunnels";
import { type TunnelEnv } from "./types";

// Start a Hono app
const app = new Hono<{ Bindings: TunnelEnv }>();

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

// Export the Hono app
export default app;
