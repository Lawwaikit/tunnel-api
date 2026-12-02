import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { type AppContext } from "../types";

const HttpUrl = z.string().refine(
	(value) => {
		try {
			const url = new URL(value);
			return url.protocol === "http:" || url.protocol === "https:";
		} catch {
			return false;
		}
	},
	"tunnel_url 必须是合法的 http(s) URL",
);

const UpdateTunnelBody = z.object({
	tunnel_name: z
		.string()
		.trim()
		.min(1, "tunnel_name 不能为空")
		.max(255, "tunnel_name 最长 255 个字符")
		.describe("KV 中的 key，例如 JENKINS_TUNNEL"),
	tunnel_url: HttpUrl.describe("要保存的隧道 URL"),
});

export class UpdateTunnel extends OpenAPIRoute {
	schema = {
		tags: ["Tunnel"],
		summary: "更新隧道 URL（写入 TUNNEL KV）",
		request: {
			body: contentJson(UpdateTunnelBody),
		},
		responses: {
			"200": {
				description: "URL 已写入 KV",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							tunnel_name: z.string(),
							tunnel_url: z.string(),
							updated_at: z.string(),
						}),
					},
				},
			},
			"401": {
				description: "Bearer Token 无效（仅在配置 UPDATE_TUNNEL_TOKEN 时生效）",
			},
		},
	};

	async handle(c: AppContext) {
		// 可选鉴权：设置 UPDATE_TUNNEL_TOKEN secret 后，调用方必须带 Bearer Token
		const token = c.env.UPDATE_TUNNEL_TOKEN;
		if (token && c.req.header("Authorization") !== `Bearer ${token}`) {
			return c.json({ success: false, error: "Unauthorized" }, 401);
		}

		const data = await this.getValidatedData<typeof this.schema>();
		const { tunnel_name, tunnel_url } = data.body;
		const updatedAt = new Date().toISOString();

		// key = tunnel_name，value = tunnel_url
		await c.env.TUNNEL.put(tunnel_name, tunnel_url, {
			metadata: { updated_at: updatedAt },
		});

		return c.json({
			success: true,
			tunnel_name,
			tunnel_url,
			updated_at: updatedAt,
		});
	}
}
