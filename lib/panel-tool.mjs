/**
 * lib/panel-tool.mjs — 只给「分镜小窗」这个 preset 用的极简插件。
 *
 * 整个插件挂进去会连带注册 40 个工具和 Web 路由;这里只注册一个
 * video_shot_patch,并通过注入拿主插件提供的 service。
 */
import { paramSpecToJsonSchema } from "./tools.mjs";

export const name = "video-factory-panel-tool";
export const inject = ["videoFactory", "tools"];

export function apply(ctx) {
	const service = ctx.videoFactory;
	if (!service) throw new Error("video-factory-panel-tool: 拿不到 videoFactory 服务");

	ctx.effect(() => {
		const dispose = ctx.tools.register({
			name: "video_shot_patch",
			description:
				"分镜的唯一入口工具:只传 project + shot 就是读取这一镜(草稿/最终稿/参考槽/时长);再传 positive、finalEn、label、duration、refs 就只改这些字段,返回改前改后的 diff。refs 收实体 id 或 @标签。build=true 时顺手生成最终提示词。",
			parameters: paramSpecToJsonSchema({
				project: { type: "string", required: true, description: "项目 id" },
				shot: { type: "string", required: true, description: "分镜 id,例如 s0005" },
				positive: { type: "string", description: "我的提示词(中文草稿),不改就别传" },
				finalEn: { type: "string", description: "最终提示词(英文,提交给模型的那份)" },
				final: { type: "string", description: "最终提示词的中文回译" },
				label: { type: "string", description: "镜头名称" },
				duration: { type: "number", description: "时长(秒)" },
				refs: { type: "array", items: { type: "string" }, description: "参考图,按顺序:实体 id 或 @名字" },
				build: { type: "boolean", description: "改完后重新生成最终提示词(英文+中文)" },
			}),
			output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => JSON.stringify(value, null, 2).slice(0, 24000) },
			execute: async (args = {}) => {
				try {
					const result = await service.patchShot(args.project, args);
					// 给小窗留一条动作记录:面板据此显示"改了什么"
					try {
						const changed = (result.changed ?? []).map((item) => item.field).join("/");
						service.notePanelTool?.(args.project, {
							role: "tool",
							text: `video_shot_patch ${args.shot} ${changed ? `改了 ${changed}` : "读取"}`,
						});
					} catch {}
					// 宿主渲染工具结果时对对象形态有要求;这里直接给文本,最稳
					return JSON.stringify(result);
				} catch (error) {
					try {
						service.notePanelTool?.(args.project, { role: "tool", text: `video_shot_patch ${args.shot} 失败:${error.message}` });
					} catch {}
					throw new Error(`[${error.code ?? "error"}] ${error.message ?? String(error)}`);
				}
			},
		});
		return () => dispose?.();
	}, "video-factory: panel tool");
}
