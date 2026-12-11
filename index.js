/**
 * index.js — 视频工厂 host 入口(cordis 插件)。
 *
 * 职责:
 *   - 一个 VideoService(唯一写入口,§11);
 *   - 15 个 video_* 智能体工具;
 *   - 同源 HTTP 面 /video-factory/api/*(给 Web 面板用);
 *   - 每个项目一个 git repo,只在「一次决策」时提交(§8.6)。
 *
 * 所有注册都走 ctx.effect,卸载时干净释放。
 */
import { PREFIX, createHandler } from "./lib/api.mjs";
import { VideoService } from "./lib/service.mjs";
import { registerTools } from "./lib/tools.mjs";

const name = "video-factory";

/**
 * webServer 与 tools 是硬依赖;llm / agentDefaultModel 用 ctx.get 惰性取,
 * 没有它们时插件照样工作,只是模型相关的按钮会禁用并降级到规则切分。
 */
const inject = ["webServer", "tools"];

export function normalizeConfig(raw = {}) {
	const value = raw !== null && typeof raw === "object" ? raw : {};
	const root = typeof value.root === "string" && value.root.trim() !== "" ? value.root.trim() : "~/.dsh/video-factory";
	const comfyUrl =
		typeof value.comfyUrl === "string" && value.comfyUrl.trim() !== "" ? value.comfyUrl.trim() : "http://127.0.0.1:8188";
	return {
		root,
		comfyUrl,
		git: value.git !== false,
		llmMaxTokens: Number(value.llmMaxTokens) || 16384,
	};
}

export function apply(ctx, rawConfig) {
	const config = normalizeConfig(rawConfig);
	const service = new VideoService({
		root: config.root,
		comfyUrl: config.comfyUrl,
		git: config.git,
		logger: ctx?.logger ?? console,
		llm: () => ctx.get?.("llm") ?? null,
		defaultModel: () => ctx.get?.("agentDefaultModel")?.currentSelection?.() ?? null,
		llmMaxTokens: config.llmMaxTokens,
	});
	// 第二阶段要拿宿主服务:会话控制器、preset 注册表
	service.ctx = ctx;
	// 小窗 preset 里的极简工具插件靠这个名字拿服务
	try {
		ctx.provide?.("videoFactory", service);
	} catch (error) {
		ctx?.logger?.warn?.("[video-factory] provide videoFactory 失败", error);
	}
	// 注册「分镜小窗」preset:persona + 只含 video_shot_patch 的插件 + 上下文压缩
	ctx.inject?.(["agentPresets"], (scope) => {
		scope.effect(() => {
			let disposed = null;
			let cancelled = false;
			scope.agentPresets
				.register({
					id: "video-panel",
					name: "分镜小窗",
					description: "只带 video_shot_patch 的分镜助手",
					order: 90,
					plugins: [
						{
							id: "persona",
							name: "@deepseek-ai/dsh-persona",
							config: {
								prefix:
									"你是这本儿童动画的分镜助手。用中文回答,先看再改:要看某一镜就调用 video_shot_patch(只传 project 和 shot),要改就传字段。改完用一两句话说明改了什么。只在用户要求的范围内改动,不要顺手美化其他分镜。",
								complete: true,
								includeRuntimeContext: false,
							},
						},
						{ id: "panel-tool", name: "dsh-video-factory/panel-tool" },
					],
				})
				.then((dispose) => {
					if (cancelled) dispose?.();
					else disposed = dispose;
				})
				.catch((error) => scope?.logger?.warn?.("[video-factory] 注册分镜小窗 preset 失败", error));
			return () => {
				cancelled = true;
				disposed?.();
			};
		}, "video-factory: panel preset");
	});

	// 启动时对账:内存状态丢了不要紧,磁盘记录 + ComfyUI 队列才是真源
	(async () => {
		try {
			for (const project of service.listProjects()) {
				await service.reconcile(project.id).catch(() => {});
				await service.migrateShotLocks(project.id).catch(() => {});
				await service.syncRefsForProject(project.id).catch(() => {});
				await service.healStuckShots(project.id).catch(() => {});
			}
		} catch (error) {
			ctx?.logger?.warn?.("[video-factory] 启动对账失败", error);
		}
	})();

	ctx.effect(() => registerTools(ctx, service), "video-factory: agent tools");

	ctx.effect(() => {
		const off = ctx.webServer.register({ kind: "prefix", path: PREFIX, handler: createHandler(service) });
		return () => off?.();
	}, "video-factory: api");

	const model = service.modelStatus();
	ctx.logger?.info?.(
		`[video-factory] root=${service.store.root} comfy=${service.comfy.baseUrl} model=${model.available ? `${model.provider}/${model.model}` : "none"}`,
	);
}

export { PREFIX, name, inject };
