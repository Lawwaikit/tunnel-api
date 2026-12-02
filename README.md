# cf-worker-tunnel

把 GitHub Webhook 通过 Cloudflare Worker 转发到内网 Jenkins 的轻量隧道服务。

cpolar 把本地 Jenkins 暴露成一个公网 URL，同步脚本定时把这个 URL 写进 Cloudflare KV；GitHub 发 webhook 时，Worker 从 KV 取出最新地址，校验签名后原样转发给 Jenkins。

```text
cpolar 隧道地址 ──jenkins_tunnel_sync.py──> POST /update-tunnel ──> KV (JENKINS_TUNNEL)
GitHub Webhook ──> POST /github-webhook/ ──> Worker ──读 KV──> Jenkins (/github-webhook/)
```

同步脚本的凭据、参数、后台运行与排障说明见 [jenkins_tunnel_sync](https://github.com/Lawwaikit/jenkins_tunnel_sync)

## 技术栈

- Cloudflare Workers（Wrangler 4，compat date 2026-11-27）
- Hono 4 + chanfana 3 + zod 4，自动生成 OpenAPI 3.1 schema 与 Swagger UI
- KV 绑定 `TUNNEL` 保存隧道地址
- Python 同步脚本：`requests` + `beautifulsoup4`

## 项目结构

```text
src/
  index.ts                     Hono 入口、Swagger、OpenAPI 路由注册
  types.ts                     Env 绑定类型
  endpoints/
    updateTunnel.ts            POST /update-tunnel，写入 KV
    githubWebhook.ts           /github-webhook，校验签名并转发
jenkins_tunnel_sync.py         定时抓取 cpolar 隧道并上报
jenkins_tunnel_sync.README.md  同步脚本说明
wrangler.jsonc                 Worker 配置（KV 绑定在这里）
```

## 本地开发

```bash
npm install
npx wrangler dev
```

打开 <http://localhost:8787/> 看 Swagger UI，`/openapi.json` 是机器可读的 schema。修改 `src/` 会自动重载 Worker。

类型检查（项目未把 TypeScript 列为依赖，用临时包执行）：

```bash
npx -y -p typescript tsc --noEmit
```

修改 binding 后重新生成类型：

```bash
npm run cf-typegen
```

本地调试如需开放鉴权分支，可在项目根目录建 `.dev.vars`（已在 `.gitignore` 中），保存后重启 `wrangler dev`：

```dotenv
UPDATE_TUNNEL_TOKEN="local-test-token"
GITHUB_WEBHOOK_SECRET="local-test-secret"
```

不要把 secret 写进 `wrangler.jsonc` 的 `vars`。

## 部署

1. 确认 `wrangler.jsonc` 里 `kv_namespaces[0].id` 是 Cloudflare 上 `TUNNEL` 命名空间的 ID：

   ```bash
   npx wrangler kv namespace list
   ```

2. 登录并部署：

   ```bash
   npx wrangler login
   npx wrangler deploy
   ```

   部署时会以 `wrangler.jsonc` 为准覆盖 Dashboard 上的同名配置（`workers_dev`、`preview_urls`、`observability` 等），如曾在 Dashboard 改过这些设置，部署后请复查。

部署完成后的 Worker 地址形如 `https://<worker-name>.<account>.workers.dev`，记下它供脚本和 GitHub Webhook 使用。

## 鉴权配置

生产环境强烈建议两个 secret 都配置；不配置则接口完全开放，任何人都能改 KV 地址并借 Worker 向任意 URL 发请求（SSRF 风险）。

```bash
npx wrangler secret put UPDATE_TUNNEL_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

- `UPDATE_TUNNEL_TOKEN`：设置后 `/update-tunnel` 必须带 `Authorization: Bearer <token>`。同步脚本在运行环境设置同名环境变量后会自动带上该头。
- `GITHUB_WEBHOOK_SECRET`：必须与 GitHub Webhook 页面填写的 Secret 完全一致。设置后 `/github-webhook/` 校验 `X-Hub-Signature-256`（HMAC-SHA256）；不设置则跳过校验。

`wrangler secret put` 会立即创建并部署新版本；也可以在 Dashboard → Worker → Settings → Variables and Secrets 添加后 Deploy。

## 接口

### `POST /update-tunnel`

由同步脚本调用，把 URL 写入 KV（key = `tunnel_name`，value = `tunnel_url`，metadata 记录 `updated_at`）。

```bash
curl -X POST https://<your-worker>/update-tunnel \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <token>' \
  -d '{"tunnel_name":"JENKINS_TUNNEL","tunnel_url":"https://jenkins.example.com"}'
```

成功返回：

```json
{"success":true,"tunnel_name":"JENKINS_TUNNEL","tunnel_url":"https://jenkins.example.com","updated_at":"..."}
```

`tunnel_url` 必须是合法的 http(s) URL，否则返回 400（校验错误会指出 `body.tunnel_url`）。`UPDATE_TUNNEL_TOKEN` 未设置时无需 `Authorization` 头。

### `/github-webhook/` 和 `/github-webhook`

GitHub Webhook 页面把 Payload URL 填为 `https://<your-worker>/github-webhook/`。只接受 POST，其他方法返回 405。

行为说明：

- 从 KV 读取 `JENKINS_TUNNEL`（也兼容笔误 `JENKINS_TUNNEl`），优先使用全大写那个。
- 读取原始 body 后再校验 HMAC，避免解析后字节变化导致签名失败。
- 转发时过滤逐跳头和 Cloudflare 内部头；上游的响应状态和响应体原样回传。
- 上游超时 8 秒——GitHub 对 webhook 投递的等待上限约 10 秒，超时更短可以避免 GitHub 先判超时并重试。
- KV 里通常写 cpolar 给出的隧道根地址（如 `http://abc.r36.cpolar.top`）。Worker 会自动补上 Jenkins GitHub 插件的 `/github-webhook/` 路径：该路径实现 `UnprotectedRootAction`，豁免 CSRF crumb 校验。如果直接 POST 到 Jenkins 根路径 `/`，会得到 `403 No valid crumb was included in the request`。KV 里已写完整路径时保持原样。
- KV 是最终一致的，更新地址后全球生效可能有短暂延迟；刚更新就 Ping 可能读到旧值。

## 常见错误

| 现象 | 原因 / 处理 |
|---|---|
| `400 tunnel_url 必须是合法的 http(s) URL` | 请求体缺少 `http://` 或 `https://`；Swagger 默认示例 `"string"` 也会触发 |
| `401 Unauthorized` | `/update-tunnel` 缺少或错误的 Bearer token |
| `401 Invalid webhook signature` | GitHub Webhook Secret 与 Worker 的 `GITHUB_WEBHOOK_SECRET` 不一致 |
| `403 No valid crumb was included in the request` | 请求打到了 Jenkins 根路径；Worker 已自动补 `/github-webhook/`，若自己直连 Jenkins 请确认路径 |
| `502 转发失败 ... timeout` | Jenkins 8 秒内未响应，检查隧道和 Jenkins 状态 |
| 刚更新 KV 后 Ping 失败 | KV 最终一致，等几十秒重试 |

部署后建议在 GitHub Webhook 页面点一次 **Ping** 做真实链路验证；`ping` 事件不会触发构建，但能确认签名和转发都正常。脚本上报失败（登录 cpolar、代理、systemd 服务）的问题见 [jenkins_tunnel_sync.README.md](jenkins_tunnel_sync.README.md)。
