# tunnel-api 项目指引

## 项目是什么

把 GitHub Webhook 经 Cloudflare Worker 按隧道名转发到内网服务的隧道服务。两条数据链路：

```text
cpolar 全部隧道 ──tunnel_sync.py──> POST /update-tunnels ──> KV (EXAMPLE_TUNNEL -> https://tunnel.example.com)
GitHub Webhook ──> POST /github-webhook/example_tunnel ──> Worker ──读 KV──> 对应域名
```

技术栈：Cloudflare Workers（Wrangler 4，compatibility_date 2026-11-27）、Hono 4 + chanfana 3 + zod 4（自动生成 OpenAPI 3.1 / Swagger UI）、KV 绑定 `TUNNEL`；配套 Python 同步脚本用 `requests` + `beautifulsoup4`。

用户说明和常见错误见 [README.md](README.md)；同步脚本的凭据、参数、systemd 部署与排障见 [tunnel_sync](https://github.com/Lawwaikit/tunnel_sync)。

## 硬性规则

1. **动 Workers / KV 代码前先查当前官方文档**——已有知识可能过时。Workers 文档：<https://developers.cloudflare.com/workers/>；KV 文档：<https://developers.cloudflare.com/kv/>；限额从 `/workers/platform/limits` 等页面取。MCP：`https://docs.mcp.cloudflare.com/mcp`。
2. **secret 不进代码库**：`UPDATE_TUNNEL_TOKEN`、`GITHUB_WEBHOOK_SECRET` 只能用 `wrangler secret put` 或本地 `.dev.vars`（已 gitignore）配置，**不要写进 `wrangler.jsonc` 的 `vars`**。文档和示例里用 `<your-worker>` / `<token>` 占位。
3. **隧道名规范化规则必须与同步脚本一致**：`src/tunnelName.ts` 的 `normalizeTunnelName` = 去首尾空白 → 空白折叠为 `_` → 全大写。改这里必须同步改 `tunnel_sync.py` 的 `normalize_tunnel_name`。
4. **KV 不设过期时间**：写入时不传 `expirationTtl`，走 KV 默认策略（永不过期），避免同步延迟导致 key 提前失效。同一 key 每秒最多写 1 次，批量写入前必须按 key 去重，否则 429。
5. **改了 `wrangler.jsonc` 的 binding 后必须重新生成类型**：`npm run cf-typegen`（等价于 `wrangler types`）。
6. **类型检查用 `npx -y -p typescript tsc --noEmit`**：项目未把 TypeScript 列为依赖，直接 `npx tsc` 会误装废弃的 `tsc@2.0.4` 并报错。
7. **不要恢复模板任务接口**：`/api/tasks` 那套 CRUD 是 chanfana 模板示例，已删除。
8. **日志用 `src/logger.ts` 的结构化 JSON**：所有新日志走 `log.info/warn/error(event, fields)`，必须带 `event` 和 `request_id`（用 `requestFields(c)`），不要散落 `console.log("字符串")`。Workers Logs 会按 JSON 字段索引；授权字段不要打印（token / secret / 请求体）。
9. **Worker 配置以 `wrangler.jsonc` 为准**：`observability` 现为嵌套结构（`logs.enabled`、`logs.invocation_logs`、`traces.enabled`），不是旧的单层 `observability.enabled`。`wrangler deploy` 会用本地配置覆盖 Dashboard 同名设置，改前先读当前文件。
10. **不要在本仓库放同步脚本**：`tunnel_sync.py` / `deploy.sh` / `.env.example` 属于独立的 [tunnel_sync](https://github.com/Lawwaikit/tunnel_sync) 仓库，本仓库只保留 Worker 代码与文档。

## 项目结构

```text
src/
  index.ts                     Hono 入口、Swagger、路由注册、请求日志中间件
  types.ts                     Env 绑定类型（含 AppEnv.Variables.requestId）
  auth.ts                      更新接口 Bearer 鉴权
  logger.ts                    结构化日志（JSON，event/level/request_id）
  tunnelName.ts                隧道名规范化 + KV key 合法性校验
  endpoints/
    updateTunnel.ts            POST /update-tunnel，写单条
    updateTunnels.ts           POST /update-tunnels，批量写全部隧道
    githubWebhook.ts           /github-webhook/<tunnel_name>，校验签名并转发
wrangler.jsonc                 Worker 配置：KV 绑定、observability（日志开关）
worker-configuration.d.ts      由 wrangler types 生成，不要手工维护
```

两个仓库的职责边界：

| 仓库 | 负责 |
|---|---|
| 本仓库 `tunnel-api` | Worker：OpenAPI 接口、KV 读写、webhook 校验与转发、结构化日志 |
| 独立仓库 `tunnel_sync` | Python 脚本：抓 cpolar 隧道、规范化、批量上报；systemd 部署脚本与 `.env` 模板 |

## 常用命令

```bash
npm install
npx wrangler dev                          # 本地开发，默认 http://localhost:8787
npx -y -p typescript tsc --noEmit         # 类型检查
npm run cf-typegen                        # 改 binding 后重新生成类型
npx wrangler secret put UPDATE_TUNNEL_TOKEN
npx wrangler secret put GITHUB_WEBHOOK_SECRET
npx wrangler deploy                       # 部署，会立即创建新版本
```

日志查看优先级（本机 `wrangler tail` 可能因 DNS 失败，见下方表格）：

1. Dashboard：Workers & Pages → tunnel-api → Observability → Logs（最稳，可按字段查询历史日志）。
2. `cf observability tail --worker tunnel-api`（新版 Cloudflare CLI，走 Workers Logs 的 HTTPS 接口）。
3. `npx wrangler tail tunnel-api`（直连 WebSocket 端点 `tail.developers.workers.dev`，需要该域名可解析且代理放行）。

本地调试需要鉴权分支时在根目录建 `.dev.vars`，保存后重启 `wrangler dev`：

```dotenv
UPDATE_TUNNEL_TOKEN="local-test-token"
GITHUB_WEBHOOK_SECRET="local-test-secret"
```

`wrangler deploy` 会以 `wrangler.jsonc` 为准覆盖 Dashboard 上的同名配置（`workers_dev`、`preview_urls`、`observability`），若曾在 Dashboard 改过这些设置，部署后要复查。

## 接口契约（改动时不得破坏）

### `POST /update-tunnels`

- 请求体 `{"tunnels":[{"tunnel_name":"...","tunnel_url":"..."}]}`。
- `tunnel_name` 统一规范化为全大写后作为 KV key；`tunnel_url` 只校验「有协议 + 有主机」，http/https/tcp 都能写入（TCP 不能作为 webhook 目标）。
- 必须按 key 去重后再写，避免 KV 同一 key 每秒 1 次的限制。**不设置过期时间**：不传 `expirationTtl`，走 KV 默认策略（永不过期）。旧调用方若仍带 `expiration_ttl` 字段，zod 会忽略它，不会报错也不会生效。
- 配置了 `UPDATE_TUNNEL_TOKEN` 时要求 `Authorization: Bearer <token>`，否则 401。
- 调用方是同步脚本，一次上报全部在线隧道。

### `POST /update-tunnel`

- 单条版，`{"tunnel_name":"...","tunnel_url":"..."}`；规则同上，保留用于手测和旧调用方。
- 返回 `success` / `tunnel_name`（规范化后的大写形式）/ `tunnel_url` / `updated_at`，不含过期时间字段。

### `/github-webhook/:tunnel_name`

- 只接受 POST，其他方法 405。GitHub Payload URL 用 `https://<worker>/github-webhook/example_tunnel`。
- 路径名按同一规则转大写后查 KV；大小写和结尾斜杠都兼容。
- 读取原始 body 后再校验 HMAC-SHA256，避免字节变化导致签名失败。
- 配置了 `GITHUB_WEBHOOK_SECRET` 时校验 `X-Hub-Signature-256`，失败返回 401；未配置则跳过校验。
- 转发时过滤逐跳头和 Cloudflare 内部头；上游状态和响应体原样回传。
- 上游超时 8 秒（`AbortSignal.timeout(8_000)`）——GitHub 投递上限约 10 秒，不能再调大。
- 自动补路径：KV 里的 URL 若没有路径或为 `/`，补成 `/github-webhook/`（Jenkins GitHub 插件的 `UnprotectedRootAction`，豁免 CSRF crumb）；已带路径则原样使用，以便转发到非 Jenkins 的 webhook。TCP 地址返回 500。
- 同名 http/https 双隧道由脚本额外写 `<NAME>_HTTP` / `<NAME>_HTTPS`；webhook 路径用对应 key 即可选协议。
- KV 最终一致：刚更新地址就 Ping 可能读到旧值。

### `/github-webhook`（旧路径）

- 兼容保留：先找 `JENKINS_TUNNEL` / `JENKINS_TUNNEl`，再遍历 KV 找任意含 `JENKINS` 且不以 `_HTTP`/`_HTTPS` 结尾的主 key。

## 本地调试

`wrangler dev` 启动时终端会打印 Local Explorer 地址。常用端点（相对 dev server URL）：

| 端点 | 用途 |
|---|---|
| `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces` | 列出 KV 命名空间 |
| `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces/<id>/keys` | 列出 key |
| `GET /cdn-cgi/local/explorer/api/storage/kv/namespaces/<id>/values/<key>` | 读取 value |
| `GET /cdn-cgi/local/explorer/api/local/workers` | 查看本地 Worker 与绑定 |
| `POST /cdn-cgi/local/explorer/api/local/observability/query` | 只读 SQL 查请求追踪与日志（`spans`、`logs`，用 `json(attributes)` 读属性） |

排查线上/本地不一致时，优先区分**本地 KV** 与**远端 KV**（`wrangler kv key get ... --remote`），两者状态互不相通。验真链路时用一个本地回显服务当上游替身，避免误触发构建；部署后让用户在 GitHub Webhook 页面点 Ping 确认（ping 不触发构建）。

## 遇到错误先读这张表

| 现象 | 处理 |
|---|---|
| `400 tunnel_url 必须是带协议和主机的合法 URL` | 请求体缺 scheme；Swagger 默认示例 `"string"` 也会触发 |
| `401 Unauthorized` | 更新接口的 Bearer token 缺失或错误 |
| `401 Invalid webhook signature` | GitHub Secret 与 Worker 的 `GITHUB_WEBHOOK_SECRET` 不一致 |
| `500 转发地址未配置：KV 中找不到 XXX` | 隧道名拼错或脚本还没上报；查 KV key |
| `500 KV 中的 XXX 不是合法的 http(s) URL` | key 存的是 TCP 地址，换 http/https 变体 key |
| `403 No valid crumb was included in the request` | POST 打到了根路径；检查 KV URL 和自动补路径逻辑 |
| `502 转发失败 ... timeout` | 上游 8 秒内未响应，查隧道和服务状态；不要调大超时 |
| `npx tsc` 报 "not the tsc command" | 用了废弃的 `tsc` 包，改用 `npx -y -p typescript tsc --noEmit` |
| `wrangler tail` 报 `getaddrinfo ENOTFOUND tail.developers.workers.dev` | 本地 DNS/代理解析不了 tail 的 WebSocket 域名，Worker 本身正常；改用 Dashboard → Observability → Logs，或换能用公共 DNS 的网络/代理 |
| `cf observability tail` 提示 `Unknown command: tail` | 本地 `cf` 版本过旧（如 0.15.0），升级到最新版或直接用 Dashboard |

## 通用错误与文档

- Workers 错误详解：<https://developers.cloudflare.com/workers/observability/errors/>；Error 1102（CPU/内存超限）查 `/workers/platform/limits`。
- Node.js 兼容性：<https://developers.cloudflare.com/workers/runtime-apis/nodejs/>
- 其他产品文档：`/kv/` · `/r2/` · `/d1/` · `/durable-objects/` · `/queues/` · `/vectorize/` · `/workers-ai/` · `/agents/`。本项目未使用 Durable Objects / Workflows / R2 / D1，不要无端引入。
