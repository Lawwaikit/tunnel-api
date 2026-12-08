# tunnel-api

把 GitHub Webhook 通过 Cloudflare Worker 转发到内网服务的轻量隧道服务。

cpolar 把本地服务暴露成公网域名，[tunnel_sync](https://github.com/Lawwaikit/tunnel_sync) 定时把**全部隧道**以「隧道名大写 → 域名」写进 Cloudflare KV；GitHub 发 webhook 时，Worker 按路径里的隧道名查 KV，校验签名后原样转发到对应地址。

```text
cpolar 全部隧道 ──tunnel_sync.py──> POST /update-tunnels ──> KV (EXAMPLE_TUNNEL -> https://tunnel.example.com)
GitHub Webhook ──> POST /github-webhook/example_tunnel ──> Worker ──读 KV──> 对应域名
```

同步脚本的凭据、参数、systemd 部署与排障说明见 [tunnel_sync](https://github.com/Lawwaikit/tunnel_sync)。

## 技术栈

- Cloudflare Workers（Wrangler 4，compat date 2026-11-27）
- Hono 4 + chanfana 3 + zod 4，自动生成 OpenAPI 3.1 schema 与 Swagger UI
- KV 绑定 `TUNNEL` 保存隧道域名，按默认策略持久化（不设过期时间，避免同步延迟导致 key 失效）
- Python 同步脚本：`requests` + `beautifulsoup4`

## 项目结构

```text
src/
  index.ts                     Hono 入口、Swagger、路由注册、请求日志中间件
  types.ts                     Env 绑定类型
  auth.ts                      更新接口 Bearer 鉴权
  logger.ts                    结构化日志（JSON，按 event/level 可查询）
  tunnelName.ts                隧道名规范化（与同步脚本共用同一规则）
  endpoints/
    updateTunnel.ts            POST /update-tunnel，写单条
    updateTunnels.ts           POST /update-tunnels，批量写全部隧道
    githubWebhook.ts           /github-webhook/<tunnel_name>，校验签名并转发
wrangler.jsonc                 Worker 配置：KV 绑定、observability 日志开关
worker-configuration.d.ts       由 wrangler types 生成，不要手工维护
```

同步脚本 `tunnel_sync.py` 与 systemd 部署脚本 `deploy.sh` 在独立仓库 [tunnel_sync](https://github.com/Lawwaikit/tunnel_sync)，不在本仓库内。本仓库只负责 Worker 侧。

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

- `UPDATE_TUNNEL_TOKEN`：设置后 `/update-tunnel` 和 `/update-tunnels` 必须带 `Authorization: Bearer <token>`。同步脚本在运行环境设置同名环境变量后会自动带上该头。
- `GITHUB_WEBHOOK_SECRET`：必须与 GitHub Webhook 页面填写的 Secret 完全一致。设置后 webhook 校验 `X-Hub-Signature-256`（HMAC-SHA256）；不设置则跳过校验。

`wrangler secret put` 会立即创建并部署新版本；也可以在 Dashboard → Worker → Settings → Variables and Secrets 添加后 Deploy。

## 接口

### `POST /update-tunnels`（同步脚本使用）

批量写入全部隧道。请求体：

```json
{
  "tunnels": [
    { "tunnel_name": "example_tunnel", "tunnel_url": "https://tunnel.example.com" },
    { "tunnel_name": "nas", "tunnel_url": "tcp://<tunnel-host>:1234" }
  ]
}
```

- `tunnel_name` 写入前统一转成全大写（空白折叠为 `_`）：`example_tunnel` → `EXAMPLE_TUNNEL`。KV 里 K = 隧道名，V = 域名。
- `tunnel_url` 必须带协议和主机；http/https/tcp 等都能写入 KV（TCP 地址不能作为 webhook 目标）。
- **不设置过期时间**：写入时不传 `expirationTtl`，走 KV 默认策略（永不过期）。旧调用方多传的 `expiration_ttl` 会被忽略，不影响写入、也不会过期。
- 同一 key 会被去重（KV 对同一 key 每秒只能写一次，重复写会 429）。

成功返回：

```json
{"success":true,"count":2,"tunnels":[{"tunnel_name":"EXAMPLE_TUNNEL","tunnel_url":"https://tunnel.example.com"}],"updated_at":"..."}
```

### `POST /update-tunnel`（单条，兼容手测）

```bash
curl -X POST https://<your-worker>/update-tunnel \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <token>' \
  -d '{"tunnel_name":"example_tunnel","tunnel_url":"https://tunnel.example.com"}'
```

成功返回 `success / tunnel_name（大写）/ tunnel_url / updated_at`，不含过期时间字段。

两个更新接口都要求 Bearer token（配置了 `UPDATE_TUNNEL_TOKEN` 时），否则 401。

### `/github-webhook/<tunnel_name>`

GitHub Webhook 页面把 Payload URL 填为 `https://<your-worker>/github-webhook/example_tunnel`。路径里的名字会按同一规则转大写后查 KV，因此 `example_tunnel`、`EXAMPLE_TUNNEL`、`Example_Tunnel` 等价。只接受 POST，其他方法返回 405。

行为说明：

- 从 KV 读取 `<TUNNEL_NAME>` 作为转发目标；读不到返回 500。
- **同名 http/https 双隧道**：同步脚本会额外写 `<NAME>_HTTP` / `<NAME>_HTTPS`，把 Payload URL 换成对应 key 即可按协议精确转发，例如 `/github-webhook/example_tunnel_https`。
- 读取原始 body 后再校验 HMAC，避免解析后字节变化导致签名失败。
- 转发时过滤逐跳头和 Cloudflare 内部头；上游的响应状态和响应体原样回传。
- 上游超时 8 秒——GitHub 对 webhook 投递的等待上限约 10 秒，超时更短可以避免 GitHub 先判超时并重试。
- KV 里通常写 cpolar 给出的根域名（如 `http://tunnel.example.com`）。Worker 会自动补 Jenkins GitHub 插件的 `/github-webhook/` 路径：该路径实现 `UnprotectedRootAction`，豁免 CSRF crumb 校验。如果 KV 里写的是带完整路径的 URL，则原样转发（可用于非 Jenkins 的 webhook 地址）。
- KV 是最终一致的，更新地址后全球生效可能有短暂延迟；刚更新就 Ping 可能读到旧值。

### `/github-webhook`（旧路径，兼容保留）

不带隧道名时先找历史 key `JENKINS_TUNNEL` / `JENKINS_TUNNEl`，再在 KV 里找任意含 `JENKINS` 的隧道主 key。新的 GitHub Webhook 建议改用带隧道名的路径。

## 日志

Worker 已开启 Workers Logs。`wrangler.jsonc` 中的配置是嵌套结构：

```jsonc
"observability": {
  "logs": { "enabled": true, "invocation_logs": true },
  "traces": { "enabled": false }
}
```

接口按结构化 JSON 输出日志，每条都带 `level` / `event` / `ts` / `request_id`，同一请求可用 `request_id` 串起来。

主要事件：

| event | 时机 |
|---|---|
| `request.start` / `request.complete` | 每个请求的开始与结束（含 `method`、`path`、`status`、`duration_ms`） |
| `request.error` | 未捕获异常（含 `detail`） |
| `route.not_found` | 404 |
| `update_tunnel.unauthorized` / `update_tunnels.unauthorized` | 更新接口鉴权失败 |
| `update_tunnel.invalid_name` / `update_tunnels.invalid_name` | 隧道名规范化后不是合法 KV key |
| `update_tunnel.written` / `update_tunnels.written` | 写入 KV 成功（含隧道名、URL、去重数） |
| `update_tunnel.kv_put_failed` / `update_tunnels.kv_put_failed` | KV 写入失败 |
| `webhook.invalid_signature` / `webhook.method_not_allowed` | 签名错误 / 非 POST |
| `webhook.target_missing` / `webhook.invalid_target_url` | KV 里找不到目标或目标 URL 非法 |
| `webhook.forwarded` / `webhook.forward_failed` | 转发成功（含上游状态码、耗时）或失败 |

查看方式（按可靠性排序）：

1. **Dashboard（最稳）**：**Workers & Pages → tunnel-api → Observability → Logs**，可按 `event`、`level`、`request_id`、`path`、`status` 等字段过滤和聚合，还能查最近 7 天的历史日志。例如排查某次同步按 `event = update_tunnels.written` 过滤；看 webhook 转发按 `event = webhook.forwarded` 或 `webhook.forward_failed` 过滤。
2. **新版 Cloudflare CLI**：`cf observability tail --worker tunnel-api`（需先 `npm i -g cf` 并 `cf auth login`；`cf` 的凭据独立于 Wrangler 登录）。
3. **`wrangler tail`**：`npx wrangler tail tunnel-api`。它直连 WebSocket 端点 `tail.developers.workers.dev`，若本地 DNS 解析不了该域名（报 `getaddrinfo ENOTFOUND tail.developers.workers.dev`）或代理不放行 CONNECT，就换用上面两种方式——Worker 和日志采集本身不受影响。
4. **本地开发**：`npx wrangler dev` 的终端会直接打印日志。

Dashboard 还支持 Query Builder 做结构化查询、聚合，以及配置 Issues / Monitors 对错误日志告警。

日志不打印请求体、Bearer token 或 webhook secret，但会记录转发的目标 URL 和隧道名——这些是排障所需，配置 `GITHUB_WEBHOOK_SECRET` 时不要在 Secret 里放敏感数据以外的信息。

## 常见错误

| 现象 | 原因 / 处理 |
|---|---|
| `400 tunnel_url 必须是带协议和主机的合法 URL` | URL 缺少 `http://` / `tcp://` 等 scheme |
| `401 Unauthorized` | 更新接口缺少或错误的 Bearer token |
| `401 Invalid webhook signature` | GitHub Webhook Secret 与 Worker 的 `GITHUB_WEBHOOK_SECRET` 不一致 |
| `500 转发地址未配置：KV 中找不到 XXX` | 隧道名拼错，或脚本还没上报；查 `tunnels.json` 和 KV key |
| `500 KV 中的 XXX 不是合法的 http(s) URL` | 该 key 存的是 TCP 地址，不能作为 webhook 目标；换成 http/https 变体 key |
| `403 No valid crumb was included in the request` | 请求打到了 Jenkins 根路径；检查 KV URL 和自动补路径逻辑 |
| `502 转发失败 ... timeout` | 上游 8 秒内未响应，检查隧道和服务状态 |
| 刚更新 KV 后 Ping 失败 | KV 最终一致，等几十秒重试 |
| `wrangler tail` 报 `getaddrinfo ENOTFOUND tail.developers.workers.dev` | 本地 DNS/代理问题，不是 Worker 故障；改用 Dashboard → Observability → Logs |
| `cf observability tail` 提示 `Unknown command: tail` | `cf` 版本过旧，升级到最新版或改用 Dashboard |

部署后建议在 GitHub Webhook 页面点一次 **Ping** 做真实链路验证；`ping` 事件不会触发构建，但能确认签名和转发都正常。脚本上报失败（登录 cpolar、代理、systemd 服务）的问题见 [tunnel_sync](https://github.com/Lawwaikit/tunnel_sync)。
