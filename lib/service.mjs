/**
 * lib/service.mjs — 唯一的写入口(设计文档 §11「单写者」)。
 *
 * UI 的 HTTP 调用与 Agent 的工具调用都落在这里,不允许绕过去直接写文件。
 * 这样才谈得上串行、可追溯、可测。
 */
import { createHash, randomUUID } from "node:crypto";

let deriveEventMessage = null;
try {
	({ deriveEventMessage } = await import("@deepseek-ai/dsh-session/surface"));
} catch {
	/* 宿主没暴露就算了,chatRead 会退回只用动作流水 */
}
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ComfyClient, applyRecipe, collectOutputs, renderFingerprint } from "./comfy.mjs";
import { concatSegments, probe, run } from "./ffmpeg.mjs";
import { commit, ensureRepo, recent } from "./git.mjs";
import { SeriesStore } from "./series.mjs";
import { cameraTag, extractCameraTag, hoistCameraTag } from "./camera.mjs";
import { buildRecipeFromGraph } from "./recipe-import.mjs";
import {
	LlmError,
	buildTranslatePrompt,
	buildFinalPromptEn,
	buildFinalPromptZh,
	cleanTranslated,
	ensurePicturePrefix,
	buildOutlinePrompt,
	buildRevisePrompt,
	complete,
	extractJsonSafe,
	normalizeShots,
	verifyTranslation,
} from "./llm.mjs";
import { VideoStore, StoreError, sha256File, splitScript } from "./store.mjs";

export class ServiceError extends Error {
	constructor(code, message, detail) {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

const MAX_SHOTS = 500;

export class VideoService {
	/**
	 * @param {object} options
	 * @param {string} options.root 工作台根目录
	 * @param {string} [options.comfyUrl]
	 * @param {ComfyClient} [options.comfy] 测试注入
	 * @param {boolean} [options.git=true]
	 * @param {object} [options.logger]
	 */
	constructor({ root, comfyUrl = "http://127.0.0.1:8188", comfy, git = true, logger, pollIntervalMs = 1500, llm, defaultModel, llmMaxTokens, llmTimeoutMs, batchTimeoutMs, renderTimeoutMs } = {}) {
		this.store = new VideoStore({ root });
		this.seriesStore = new SeriesStore(root);
		this.comfy = comfy ?? new ComfyClient({ baseUrl: comfyUrl });
		this.gitEnabled = git !== false;
		this.logger = logger ?? console;
		this.pollIntervalMs = pollIntervalMs;
		this.llm = llm ?? null;
		this.renderTimeoutMs = Number(renderTimeoutMs) || 4 * 60 * 60 * 1000;
		this.batchTimeoutMs = Number(batchTimeoutMs) || 4 * 60 * 60 * 1000;
		this.llmMaxTokens = Number(llmMaxTokens) || 16384;
		this.llmTimeoutMs = Number(llmTimeoutMs) || 240000;
		this.defaultModel = typeof defaultModel === "function" ? defaultModel : null;
		this.jobs = new Map();
		this.batchJobs = new Map();
	}

	/* ───────────────────────────── 项目 ───────────────────────────── */

	listProjects() {
		return this.store.listProjects();
	}

	async createProject(args) {
		const project = this.store.createProject(args);
		if (this.gitEnabled) await ensureRepo(project.dir);
		return this.store.decorate({ ...project, dir: undefined, stats: undefined });
	}

	async getProject(id) {
		// 读之前先对账:磁盘 + 队列说了算,界面拿到的永远是真实状态
		await this.reconcile(id).catch(() => {});
		const project = this.store.resolveProject(id);
		const shots = this.store.listShots(project);
		const entities = this.store.listEntities(project);
		const manifest = this.store.readManifest(project);
		const defaults = project.recipes?.default ?? {};
		const recipeById = new Map(this.store.resolveRecipes(project).map((recipe) => [recipe.id, recipe]));
		// 分镜没写 cast 时,按文本里出现的角色名自动挂上(注册过一次就不必逐镜选)
		const matchCast = (shot) => {
			const stored = Array.isArray(shot.cast) ? shot.cast.filter(Boolean) : [];
			const text = [
				shot.label,
				shot.beat,
				shot.prompt?.positive,
				shot.prompt?.negative,
				...(Array.isArray(shot.dialogue) ? shot.dialogue.map((item) => item?.speaker ?? "") : []),
			]
				.filter(Boolean)
				.join(" ")
				.replace(/[＠﹫]/g, "@");
			// 按角色在文本里第一次出现的顺序排,和提示词里的叙述顺序一致
			const matched = entities
				.filter((entity) => entity.label && entity.label.trim().length > 0 && text.includes(entity.label))
				.sort((a, b) => text.indexOf(a.label) - text.indexOf(b.label))
				.map((entity) => entity.id);
			// 存下来的 cast 可能是旧的:新登记或台词里出现的角色要补进来
			const union = [...stored];
			for (const id of matched) if (!union.includes(id)) union.push(id);
			return union;
		};
		// 参考图槽位:显式 refs 优先,其次按 matching 到的角色的 canonical 依次填
		const resolveRefs = (shot) => {
			const explicit = Array.isArray(shot.refs) ? shot.refs.filter(Boolean) : [];
			if (explicit.length > 0) return explicit;
			const ordered = [...(Array.isArray(shot.refMap) ? shot.refMap : [])];
			// 只补角色,而且只认「我的提示词」正文(剧情摘要里残留的旧角色不再拽回来);
			// 场景/道具完全由 refMap 决定
			for (const entityId of this.syncRefsFromText(shot, entities)) {
				if (ordered.includes(entityId)) continue;
				const entity = entities.find((item) => item.id === entityId);
				if (!entity || entity.kind !== "cast") continue;
				ordered.push(entityId);
			}
			return ordered
				.map((entityId) => entities.find((item) => item.id === entityId))
				.filter((entity) => entity?.canonical && manifest[entity.canonical])
				.map((entity) => entity.canonical);
		};
		const hasRef = (shot, index) => Boolean(resolveRefs(shot)[index] && manifest[resolveRefs(shot)[index]]);
		const hasFirstFrame = (shot) => {
			if (shot.frames?.first && manifest[shot.frames.first]) return true;
			return [shot.loc, ...(shot.cast ?? [])]
				.filter(Boolean)
				.some((entityId) => {
					const entity = entities.find((item) => item.id === entityId);
					return Boolean(entity?.canonical && manifest[entity.canonical]);
				});
		};
		// 分镜没写 recipe 时回落到项目默认;顺带算出"为什么不能出片",别让前端各猜一套
		// 这一镜引用了哪些素材:图片按 <Picture N> 编号,音色按 <Audio N> 编号,
		// 顺序和渲染完全一致,界面上要能看出 "<Subject 1> = 哪个角色"
		const slotsFor = (shot) => {
			const pictures = resolveRefs(shot).map((assetId, index) => {
				const owner = entities.find((entity) => entity.canonical === assetId || (entity.candidates ?? []).includes(assetId));
				return {
					index: index + 1,
					assetId,
					entityId: owner?.id ?? null,
					label: owner?.label || `参考图${index + 1}`,
					kind: owner?.kind ?? "",
					path: manifest[assetId]?.path ?? null,
					mime: manifest[assetId]?.mime ?? null,
				};
			});
			const audios = this.#voiceEntities(project, shot, this.#bindingsFor(project, shot)).map((entity, index) => ({
				index: index + 1,
				entityId: entity.id,
				label: entity.voiceLabel || entity.label,
				ownerLabel: entity.label,
				path: entity.voice ?? null,
			}));
			return { pictures, audios };
		};
		const decorateShot = (shot) => {
			const effectiveRecipe = shot.recipe || defaults.r2v || defaults.i2v || defaults.t2v || defaults.t2i || "";
			const recipe = recipeById.get(effectiveRecipe);
			const blockedReason = !shot.prompt?.positive
				? "needRefine"
				: !effectiveRecipe
					? "noRecipe"
					: recipe?.needs?.includes("firstFrame") && !hasFirstFrame(shot)
						? "needFirstFrame"
						: "";
			return {
				...shot,
				cast: matchCast(shot),
				effectiveRecipe,
				effectiveRefs: resolveRefs(shot),
				slots: slotsFor(shot),
				refSlots: countRefSlots(recipe),
				recipeSource: shot.recipe ? "shot" : effectiveRecipe ? "project" : "none",
				blockedReason,
			};
		};
		const edit = this.store.getEdit(project);
		const byId = new Map(shots.map((shot) => [shot.id, shot]));
		const timeline = edit.items.map((item, index) => {
			const shot = byId.get(item.shot) ?? { id: item.shot, missing: true };
			const renders = shot.missing ? [] : this.store.listRenders(project, shot.id);
			// 只能拿"能播的"那一条:最新的一条可能是失败/超时记录(没有文件),
			// 用它会把卡片预览置空,用户看到的就是"刚生成的片子不见了"
			const record = pickPlayableRender(renders, item.render, shot.active_render);
			return {
				order: index + 1,
				...item,
				shot: decorateShot(shot),
				// 英文定稿是否还对得上现在的中文:卡片上要能直接看出"已过期"
				// 结构化景别/运镜会变成这个镜头标签,编辑器里要能直接看到
				cameraTag: shot.missing ? "" : cameraTag(shot.shot?.size, shot.shot?.move),
				translation: String(shot.prompt?.positiveEn ?? "").trim() === ""
					? { has: false, stale: false, translatedAt: null }
					: this.#translationState(shot, this.#finalPrompt(project, shot).text),
				// 预览直接用这个:扩展名可能是 mp4 也可能是 webm,以磁盘上的记录为准
				renderFile: record?.file ?? null,
				// 这一镜的历史版本(能播的),给卡片上的"历史版本"用
				versions: this.store
					.listRenders(project, shot.id)
					.filter((item) => item.file)
					.sort((a, b) => String(b.completedAt ?? b.at ?? "").localeCompare(String(a.completedAt ?? a.at ?? "")))
					.slice(0, 30)
					.map((item) => ({
						renderId: item.render_id,
						file: item.file,
						grade: item.params?.grade ?? null,
						at: item.completedAt ?? item.at ?? null,
						duration: item.duration ?? null,
						width: item.width ?? null,
						height: item.height ?? null,
						seed: item.seed ?? null,
					})),
				duration: record?.duration ?? null,
				renderGrade: record?.params?.grade ?? null,
				renderAt: record?.completedAt ?? record?.at ?? null,
				resolution: record?.width && record.height ? `${record.width}x${record.height}` : null,
			};
		});
		const shotsDecorated = shots.map(decorateShot);
		const scripts = this.store.listScripts(project);
		const latest = scripts.filter((file) => file !== "draft.md").sort().pop() ?? null;
		const current = latest ? latest.replace(/\.md$/, "") : null;
		let scriptText = "";
		if (current) {
			try {
				scriptText = this.store.readScript(project.id, current);
			} catch {
				scriptText = "";
			}
		}
		return {
			...project,
			script: { versions: scripts.map((file) => file.replace(/\.md$/, "")), current, text: scriptText },
			assets: Object.entries(this.store.readManifest(project)).map(([id, meta]) => ({
				id,
				path: meta.path,
				mime: meta.mime,
				bytes: meta.bytes,
			})),
			shots: shotsDecorated,
			timeline,
			edit: { id: edit.id, name: edit.name, items: edit.items },
			entities,
			recipes: this.store.resolveRecipes(project).map((recipe) => ({
				id: recipe.id,
				name: recipe.name ?? recipe.id,
				kind: recipe.kind,
				revision: recipe.revision ?? 1,
				file: recipe.file ?? "",
				refs: Number(recipe.refs) || 0,
				grades: Object.keys(recipe.grades ?? {}),
			})),
			scripts,
			// 已经导出的成片:重进项目/刷新页面后靠它把成片找回来,而不是只在"刚导完"那一刻可见
			exports: this.listExports(project),
			history: this.gitEnabled ? await recent(project.dir, 10) : [],
		};
	}

	async updateProject(id, patch) {
		const next = this.store.updateProject(id, patch);
		if (patch?.status) await this.#commit(id, `project: 状态 → ${patch.status}`, "user");
		return next;
	}

	async setStatus(id, status) {
		const next = this.store.updateProject(id, { status });
		await this.#commit(id, `project: 状态 → ${status}`, "user");
		return next;
	}

	readScript(id, version) {
		const project = this.store.resolveProject(id);
		const scripts = this.store.listScripts(project);
		const target = version ?? scripts.filter((f) => f !== "draft.md").sort().pop()?.replace(/\.md$/, "");
		if (!target) return { version: null, text: "" };
		return { version: target, text: this.store.readScript(id, target) };
	}

	/** 参考图槽位对应的角色(用于 <Picture N> 绑定)。 */
	#refBindings(project, shot, recipe) {
		const slots = countRefSlots(recipe);
		if (slots === 0) return [];
		const entities = this.store.listEntities(project);
		const resolved = this.#resolveRefsForRender(project, shot);
		const out = [];
		for (let index = 0; index < slots; index += 1) {
			const assetId = resolved[index];
			if (!assetId) break;
			const owner = entities.find((entity) => entity.canonical === assetId || (entity.candidates ?? []).includes(assetId));
			out.push({ index: index + 1, label: owner?.label || owner?.id || `参考图${index + 1}`, assetId });
		}
		return out;
	}

	/** 这一镜实际涉及的角色:显式 cast 优先,否则按文本里出现的角色名匹配。 */
	/**
	 * 分镜参考槽位绑定,顺序与渲染完全一致(refMap/显式 refs 决定,再补文本里提到的角色)。
	 * 审查和翻译必须按真正的槽位来数 <Picture N>,否则检查器和渲染说的不是一回事。
	 */
	/**
	 * 按提示词正文重新算参考图:文本里提到的实体(角色/场景/道具)按首次出现排序。
	 * 生成提示词前调用——条子上的 S1..Sn 必须和正文里写的一致。
	 * 长名优先匹配(否则「书桌房间」会顺带命中「房间」)。
	 */
	syncRefsFromText(shot, entities) {
		// 只认 @ 出来的引用:@希希、@书桌房间、@希希-说。
		// 正文里单纯出现的名字不算——否则"房间里"会命中"房间"、
		// beat 里残留的旧角色也会被捞回来。
		const text = String(shot.prompt?.positive ?? "").replace(/[＠﹫]/g, "@");
		const hits = new Map();
		for (const match of text.matchAll(/@([^\s@,，。;；:：!！?？、"'“”「」()（）\[\]]+)/g)) {
			const token = match[1];
			// @希希-说 / @希希说 → 取最长能对上的实体名
			const owner = entities
				.filter((entity) => entity.label && token.startsWith(entity.label.trim()))
				.sort((a, b) => b.label.length - a.label.length)[0];
			if (!owner) continue;
			if (!hits.has(owner.id)) hits.set(owner.id, match.index);
		}
		return [...hits.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id).slice(0, 9);
	}

	#bindingsFor(project, shot) {
		const entities = this.store.listEntities(project);
		return this.#resolveRefsForRender(project, shot)
			.map((assetId, index) => {
				const owner = entities.find((entity) => entity.canonical === assetId || (entity.candidates ?? []).includes(assetId));
				return owner?.label ? { index: index + 1, label: owner.label } : null;
			})
			.filter(Boolean);
	}

	/**
	 * 这一镜谁在说话。
	 * 台词现在内联在提示词里(@名-说: 或 <Picture N> … 说:<d>),dialogue 数组多为空,
	 * 只看 dialogue 会漏掉全部说话人——音色就再也绑不上。
	 */
	#speakers(project, shot, bindings) {
		const entities = this.store.listEntities(project);
		const expanded = expandHumanDialogue(String(shot.prompt?.positive ?? ""), entities, bindings);
		const labels = new Set((shot.dialogue ?? []).map((line) => line?.speaker).filter(Boolean));
		for (const line of expanded.split("\n")) {
			if (!line.includes("<d>")) continue;
			const pic = /<Picture (\d+)>/.exec(line);
			if (pic) {
				const binding = bindings.find((item) => item.index === Number(pic[1]));
				if (binding) labels.add(binding.label);
			}
			for (const entity of entities) if (entity.label && line.includes(entity.label)) labels.add(entity.label);
		}
		return labels;
	}

	/**
	 * 本镜要挂音色的角色(最多 3 个):说话的人里挑上传过音色样本的。
	 * cast 里点过的排前面,<Audio N> 的编号就稳定了;审查文本和真正提交共用这一份顺序。
	 */
	#voiceEntities(project, shot, bindings) {
		// 手动排的音色槽优先:界面上加了/减了音色,就以那一份为准
		const manual = Array.isArray(shot.audioRefs) ? shot.audioRefs.filter(Boolean) : [];
		if (manual.length > 0) {
			const entities = this.store.listEntities(project);
			return manual
				.map((entityId) => entities.find((entity) => entity.id === entityId))
				.filter((entity) => entity && entity.voice)
				.slice(0, 3);
		}
		const labels = this.#speakers(project, shot, bindings);
		const castIds = Array.isArray(shot.cast) ? shot.cast : [];
		const rank = (entity) => {
			const at = castIds.indexOf(entity.id);
			return at < 0 ? Number.MAX_SAFE_INTEGER : at;
		};
		return this.store
			.listEntities(project)
			.filter((entity) => entity.label && labels.has(entity.label))
			.map((entity, order) => ({ entity, order }))
			.sort((a, b) => rank(a.entity) - rank(b.entity) || a.order - b.order)
			.map((item) => item.entity)
			.filter((entity) => entity.voice)
			.slice(0, 3);
	}

	#effectiveCast(project, shot) {
		const stored = Array.isArray(shot.cast) ? shot.cast.filter(Boolean) : [];
		// 台词里说话的角色也算出场——否则他拿不到参考图,模型只好把台词塞给画面里唯一的人
		const text = [
			shot.label,
			shot.beat,
			shot.prompt?.positive,
			shot.prompt?.negative,
			...(Array.isArray(shot.dialogue) ? shot.dialogue.map((item) => item?.speaker ?? "") : []),
		]
			.filter(Boolean)
			.join(" ")
			.replace(/[＠﹫]/g, "@");
		const matched = this.store
			.listEntities(project)
			.filter((entity) => entity.label && text.includes(entity.label))
			.sort((a, b) => text.indexOf(a.label) - text.indexOf(b.label))
			.map((entity) => entity.id);
		// 后登记的角色也要能补进来:已存的 + 文本里新提到的
		const union = [...stored];
		for (const id of matched) if (!union.includes(id)) union.push(id);
		return union;
	}

	/** 渲染用的参考图解析:显式 refs 优先,其次按角色 canonical。 */
	#resolveRefsForRender(project, shot) {
		const manifest = this.store.readManifest(project);
		const entities = this.store.listEntities(project);
		const explicit = Array.isArray(shot.refs) ? shot.refs.filter(Boolean) : [];
		if (explicit.length > 0) return explicit;
		// refMap 是"第几号槽位是哪个角色"的落盘记录,优先于任何重算
		if (Array.isArray(shot.refMap) && shot.refMap.length > 0) {
			// refMap 决定顺序,但它是当时登记的快照:
			// 之后新提到的**角色**要补进槽位;场景/道具不补——那是分镜作者决定的,
			// 而且中文里"书桌房间"会顺带命中"房间",补进来就是两张互相打架的房间图
			const ordered = [...shot.refMap];
			// 和界面同一套规则:只按正文补角色,beat 里残留的不算
			for (const entityId of this.syncRefsFromText(shot, entities)) {
				if (ordered.includes(entityId)) continue;
				const entity = entities.find((item) => item.id === entityId);
				if (!entity || entity.kind !== "cast") continue;
				ordered.push(entityId);
			}
			return ordered
				.map((entityId) => entities.find((entity) => entity.id === entityId))
				.filter((entity) => entity?.canonical && manifest[entity.canonical])
				.map((entity) => entity.canonical);
		}
		const cast = this.#effectiveCast(project, shot);
		return cast
			.map((entityId) => entities.find((item) => item.id === entityId))
			.filter((entity) => entity?.canonical && manifest[entity.canonical])
			.map((entity) => entity.canonical);
	}

	async setEntityVoice(projectId, { entityId, sourcePath }) {
		const project = this.store.resolveProject(projectId);
		if (!sourcePath) throw new ServiceError("bad-voice", "缺少音频文件路径");
		const entity = this.store.setEntityVoice(project, { entityId, sourcePath });
		await this.#commit(projectId, `assets: ${entity.id} 音色样本`, "user");
		return entity;
	}

	async clearEntityVoice(projectId, { entityId }) {
		const project = this.store.resolveProject(projectId);
		const entity = this.store.clearEntityVoice(project, { entityId });
		await this.#commit(projectId, `assets: ${entity.id} 清除音色`, "user");
		return entity;
	}

	/* ───────── 系列 / 剧集 ───────── */

	listSeries() {
		const series = this.seriesStore.list();
		return series.map((item) => {
			const episodes = item.episodes
				.map((id) => {
					try {
						const project = this.store.resolveProject(id);
						return { id: project.id, name: project.name, status: project.status, shots: this.store.listShots(project).length };
					} catch {
						return { id, name: "(项目已不存在)", status: "missing", shots: 0 };
					}
				});
			return { ...item, episodes };
		});
	}

	createSeries({ name, description = "" } = {}) {
		return this.seriesStore.create({ name, description });
	}

	updateSeries(seriesId, patch = {}) {
		return this.seriesStore.update(seriesId, patch);
	}

	/** 把现有项目提升成系列:项目素材搬进系列库,项目记为第 1 集。 */
	async promoteProjectToSeries(projectId, { name } = {}) {
		const project = this.store.resolveProject(projectId);
		const series = this.seriesStore.create({ name: name || project.name, description: project.brief ?? "" });
		let copied = 0;
		for (const kind of ["cast", "locs", "props", "style"]) {
			const dir = path.join(project.dir, "assets", kind);
			if (!fs.existsSync(dir)) continue;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				this.seriesStore.importEntityFromProject(series.id, kind, path.join(dir, entry.name));
				copied += 1;
			}
		}
		this.store.updateProject(projectId, { series: series.id, episode: 1 });
		this.seriesStore.addEpisode(series.id, projectId);
		return { series: this.seriesStore.get(series.id), copied, episodes: 1 };
	}

	/** 把一个已有项目挂到现成系列下:项目素材入库,项目成为该系列的一集。 */
	async attachProjectToSeries(seriesId, projectId, { name } = {}) {
		const series = this.seriesStore.get(seriesId);
		if (!series) throw new ServiceError("no-series", `系列不存在: ${seriesId}`);
		const project = this.store.resolveProject(projectId);
		let imported = 0;
		for (const kind of ["cast", "locs", "props", "style"]) {
			const dir = path.join(project.dir, "assets", kind);
			if (!fs.existsSync(dir)) continue;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				this.seriesStore.importEntityFromProject(seriesId, kind, path.join(dir, entry.name));
				imported += 1;
			}
		}
		const episode = series.episodes.includes(projectId) ? project.episode ?? series.episodes.length : series.episodes.length + 1;
		this.store.updateProject(projectId, { series: seriesId, episode });
		this.seriesStore.addEpisode(seriesId, projectId);
		if (Object.keys(project.recipes?.default ?? {}).length === 0 && series.defaults?.recipe) {
			this.store.updateProject(projectId, { recipes: { default: { r2v: series.defaults.recipe } } });
		}
		return { series: this.seriesStore.get(seriesId), project: this.store.resolveProject(projectId), imported, episode };
	}

	/** 在系列下新建一集:建项目 + 从系列库复制素材过来。 */
	async createEpisode(seriesId, { name, aspect, resolution, targetDuration, inherit = "link" } = {}) {
		const series = this.seriesStore.get(seriesId);
		if (!series) throw new ServiceError("no-series", `系列不存在: ${seriesId}`);
		const index = series.episodes.length + 1;
		const project = await this.createProject({
			name: name || `第 ${index} 集`,
			aspect: aspect ?? series.defaults?.aspect ?? "16:9",
			resolution,
			targetDuration: targetDuration ?? series.defaults?.targetDuration,
			brief: series.description ?? "",
		});
		// 系列项目不维护自己的素材:只建项目,素材一律从系列库读(没有复制,也没有软链)
		this.store.updateProject(project.id, { series: seriesId, episode: index });
		this.seriesStore.addEpisode(seriesId, project.id);
		return { project: this.store.resolveProject(project.id), copied: 0 };
	}
	/** 把整个系列(含素材库)打包备份。 */
	async exportSeriesPack(seriesId) {
		const series = this.seriesStore.get(seriesId);
		if (!series) throw new ServiceError("no-series", `系列不存在: ${seriesId}`);
		const outDir = path.join(this.store.root, "exports");
		fs.mkdirSync(outDir, { recursive: true });
		const stamp = new Date().toISOString().slice(0, 10);
		const out = path.join(outDir, `series-${seriesId}-${stamp}.zip`);
		await run("zip", ["-rq", out, "."], { cwd: this.seriesStore.dir(seriesId) });
		return { file: path.relative(this.store.root, out), bytes: fs.statSync(out).size };
	}

	/** 把系列库的最新素材同步进某一集(覆盖同名实体)。 */
	async syncEpisodeFromSeries(projectId) {
		const project = this.store.resolveProject(projectId);
		const seriesId = project.series;
		if (!seriesId) throw new ServiceError("no-series", "这个项目不属于任何系列");
		const copied = this.seriesStore.copyLibraryToProject(seriesId, project.dir);
		return { copied };
	}

	/** 按官方规范检查一个分镜最终会提交的提示词。 */
	/**
	 * 这一镜最终会提交的中文提示词(六段结构)。
	 * 审查、翻译、人工查看都走这一份,避免"看到的"和"渲染的"不是同一个东西。
	 */
	#finalPrompt(project, shot) {
		const entities = this.store.listEntities(project);
		// 槽位顺序必须和渲染一致(refMap 里登记过的角色都要有 <Picture N>),
		// 否则检查器会漏掉第二张参考图,<Audio N> 也指不到对应的人
		const bindings = this.#bindingsFor(project, shot);
		const voices = this.#voiceEntities(project, shot, bindings).map((entity, index) => ({
			index: index + 1,
			label: entity.label,
			// 这个角色在本镜有参考槽位吗:<Audio N> 要和 <Subject N> 对上
			subject: bindings.find((binding) => binding.label === entity.label)?.index ?? null,
		}));
		// 音色只在 retention_analysis 里定义一次(<Audio N>: reference - …);
		// 以前这里还会前置一行「<Audio N> 是 X 的声音。」,正文里就成了两份说明
		// 有「最终提示词」就用它:那是 AI 按六段结构写好的成品,不再二次包装
		// 提交用英文定稿(按官方 skill 生成);没有英文时退回中文,再退回自动包装
		const finalText = String(shot.prompt?.finalEn ?? "").trim() || String(shot.prompt?.final ?? "").trim();
		if (finalText !== "") return { text: finalText, bindings, voices };
		let text = appendSceneClauses(shot.prompt?.positive ?? shot.beat ?? "", shot, entities, bindings);
		text = wrapOfficialSections(expandMentions(text, bindings), bindings, voices, [], { style: project.style?.prompt ?? "" });
		text = ensurePicturePrefix(text, bindings);
		// 镜头标签提到 detailed_description 第一行:音色定义不该抢在运镜前面
		text = hoistCameraTag(text);
		return { text, bindings, voices };
	}

	/** 英文定稿是否还能代表当前的中文提示词。 */
	#translationState(shot, finalText) {
		const positiveEn = String(shot.prompt?.positiveEn ?? "").trim();
		if (positiveEn === "") return { has: false, stale: false, translatedAt: null };
		const hash = promptHash(finalText);
		return { has: true, stale: String(shot.prompt?.translatedHash ?? "") !== hash, translatedAt: shot.prompt?.translatedAt ?? null };
	}

	checkShot(projectId, shotId) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		const { text } = this.#finalPrompt(project, shot);
		const issues = checkPrompt(text);
		// 老的 positiveEn(翻译成英文那套)已经在渲染里退役,不再据它报警;
		// 状态仍算出来给 translateShot 的老用例和潜在调用方保留
		const translation = this.#translationState(shot, text);
		// 存盘格式:台词行怎么写、有没有该有的台词。这是"人写的"那一版,先查它
		for (const issue of checkDialogueSource(shot.prompt?.positive ?? "")) issues.push(issue);
		return { shotId, issues, ok: issues.filter((item) => item.level === "error").length === 0, text, translation, positiveEn: "" };
	}

	/**
	 * 用模型把「我的提示词」(人话)改写成 H3 六段结构的最终提示词,落盘到 prompt.final。
	 * 校验不过会带着问题重试一次;仍不过就报错,不写半成品。
	 */
	async buildShotPrompt(projectId, shotId, { model, maxTokens, timeoutMs, force = false, positive } = {}) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		if (shot.locked && !force) throw new ServiceError("locked", "分镜已锁定,先解锁再改写");
		// 草稿可以直接从界面带过来(没保存也能生成);同时把它当作新正文落盘
		const incoming = typeof positive === "string" ? positive.trim() : "";
		if (incoming && incoming !== String(shot.prompt?.positive ?? "")) {
			this.store.upsertShot(project, { id: shot.id, prompt: { ...(shot.prompt ?? {}), positive: incoming } });
		}
		const current = this.store.getShot(project, shot.id);
		const draft = String(current.prompt?.positive ?? current.beat ?? "").trim();
		if (!draft) throw new ServiceError("empty-prompt", "这一镜还没有「我的提示词」,先写草稿");
		// 生成前按正文更新参考图:条子上的 S1..Sn 就是正文里出现的实体
		const synced = this.syncRefsFromText(current, this.store.listEntities(project));
		this.store.setShotRefMap(project, { shotId: current.id, refMap: synced });
		const shotAfter = this.store.getShot(project, current.id);
		const bindings = this.#bindingsFor(project, shotAfter);
		const voices = this.#voiceEntities(project, shotAfter, bindings).map((entity, index) => ({
			index: index + 1,
			label: entity.voiceLabel || entity.label,
			subject: bindings.find((binding) => binding.label === entity.label)?.index ?? null,
		}));
		// 角色/场景的设定要一起交给模型,否则它会按参考图瞎猜(把男孩写成女孩)
		const allEntities = this.store.listEntities(project);
		const pictures = bindings.map((binding) => {
			const entity = allEntities.find((item) => item.label === binding.label) ?? null;
			return {
				index: binding.index,
				label: binding.label,
				kind: entity?.kind ?? "",
				role: entity?.role ?? "",
				description: entity?.description ?? "",
				relation: entity?.relation ?? "",
				notes: entity?.notes ?? "",
				heightMeters: entity?.heightMeters ?? null,
			};
		});
		const selection = { provider: model?.provider, model: model?.model, reasoningEffort: model?.reasoningEffort };
		// 默认 4096 会被推理过程吃掉,中文回译会被截成三段 —— 必须给足
		const budget = Number(maxTokens) || this.llmMaxTokens;
		const system = "You are a MiniMax H3 prompt engineer. Follow the supplied reference guide exactly. Output only the requested prompt text.";
		const facts = { draft, pictures, audios: voices, shot: { size: shot.shot?.size, move: shot.shot?.move, duration: shot.shot?.duration }, style: project.style?.prompt ?? "" };
		let english = "";
		let issues = [];
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const raw = await this.#ask({}, { selection, system, user: buildFinalPromptEn({ ...facts, guide: this.#guide(), issues: attempt === 0 ? [] : issues }), maxTokens: budget, timeoutMs });
			english = stripFence(raw);
			issues = checkPrompt(english);
			if (issues.filter((item) => item.level === "error").length === 0) break;
		}
		if (!english) throw new ServiceError("empty-result", "模型没有返回内容");
		// 再翻一份中文供核对:提交用英文,人看中文。
		// 回译失败不能连累英文——英文已经拿到了,中文失败要把原因带回去,别静默吞掉
		let chinese = "";
		let zhError = "";
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const raw = await this.#ask({}, { selection, system: "You translate H3 prompts into Chinese, keeping all markers intact.", user: buildFinalPromptZh({ english }), maxTokens: budget, timeoutMs: timeoutMs ?? this.llmTimeoutMs });
				chinese = stripFence(raw);
				zhError = "";
				// 截断的中文只剩前几段:六段不齐就当失败,再要一次
				const missing = checkPrompt(chinese).filter((item) => item.code === "sections");
				if (missing.length === 0) break;
				zhError = missing[0].message;
				this.logger?.warn?.(`中文回译不完整(第 ${attempt + 1} 次): ${zhError}`);
			} catch (error) {
				zhError = String(error?.message ?? error);
				this.logger?.warn?.(`中文回译失败(第 ${attempt + 1} 次): ${zhError}`);
			}
		}
		this.store.upsertShot(project, { id: shot.id, prompt: { ...(shot.prompt ?? {}), finalEn: english, final: chinese } });
		await this.#commit(projectId, `shot: ${shot.id} 生成最终提示词(英${chinese ? " + 中" : ",中文失败"})`, "user");
		return { shotId: shot.id, en: english, zh: chinese, zhError, issues, ok: issues.filter((item) => item.level === "error").length === 0 };
	}

	/**
	 * 把这一镜的中文提示词译成英文并落盘(positiveEn)。
	 * 译文校验不过会带着报错重试一次;仍不过就报错,不写入半成品。
	 */
	async translateShot(projectId, shotId, { model, maxTokens, timeoutMs, force = false } = {}) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		if (shot.locked && !force) throw new ServiceError("locked", "分镜已锁定,先解锁再翻译");
		const built = this.#finalPrompt(project, shot);
		const source = built.text;
		if (!String(source).trim()) throw new ServiceError("empty-prompt", "这一镜还没有提示词,先写提示词再翻译");
		// 音色 → 说话人:翻译时要把 <Audio N> 绑到对应那句台词上(官方示例的写法)
		const speakerIds = new Map();
		for (const match of source.matchAll(/<(?:Subject|Picture) (\d+)>[^\n]*?\((S\d+)\)/g)) {
			if (!speakerIds.has(Number(match[1]))) speakerIds.set(Number(match[1]), match[2]);
		}
		const voiceMap = (built.voices ?? [])
			.filter((voice) => voice.subject)
			.map((voice) => ({ audio: voice.index, subject: voice.subject, sid: speakerIds.get(voice.subject) ?? "", label: voice.label }));
		let strict = [];
		let last = null;
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const prompt = buildTranslatePrompt({ prompt: source, strict, voiceMap });
			const raw = await this.#ask({}, { selection: model, system: prompt.system, user: prompt.user, maxTokens: maxTokens || Math.max(this.llmMaxTokens ?? 0, 8192), timeoutMs });
			const out = cleanTranslated(raw);
			// 镜头标签由词表生成,翻译只负责原样搬运
			const mustKeep = [extractCameraTag(source)].filter(Boolean);
			const verdict = verifyTranslation(source, out, { mustKeep });
			last = { out, verdict, attempt };
			if (verdict.ok) break;
			strict = verdict.issues.filter((item) => item.level === "error").map((item) => item.message);
		}
		if (!last.verdict.ok) {
			throw new ServiceError("translate-invalid", `翻译没过校验:${last.verdict.issues.filter((item) => item.level === "error").map((item) => item.message).join(";")}`, last.verdict.issues);
		}
		const prompt = {
			...(shot.prompt ?? {}),
			positiveEn: last.out,
			translatedAt: new Date().toISOString(),
			translatedHash: promptHash(source),
		};
		this.store.upsertShot(project, { id: shotId, prompt });
		await this.#commit(projectId, `shot: ${shotId} 英文定稿(${last.out.split(/\s+/).length} 词)`, "user");
		return { shotId, positiveEn: last.out, source, issues: last.verdict.issues, attempts: last.attempt + 1, warnings: last.verdict.issues.filter((item) => item.level === "warn") };
	}

	async setEntityMeta(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const entity = this.store.setEntityMeta(project, args);
		await this.#commit(projectId, `assets: ${entity.id} 元数据更新`, "user");
		return entity;
	}

	/** 当前可用的模型路由;没有就返回 null(UI 据此降级到规则切分)。 */
	/** 官方 Ref2VA 指南(skill 里的 ref-en.txt),读一次缓存;读不到就退回内置规则。 */
	#guide() {
		if (this.__guide !== undefined) return this.__guide;
		try {
			const file = path.join(os.homedir(), ".dsh", "skills", "h3-prompt-writing", "references", "ref-en.txt");
			this.__guide = fs.readFileSync(file, "utf8");
		} catch {
			this.__guide = "";
		}
		return this.__guide;
	}

	/** 惰性解析 LLM 服务:构造时它可能还没挂上。 */
	#llm() {
		const value = typeof this.llm === "function" ? this.llm() : this.llm;
		return value && typeof value.stream === "function" ? value : null;
	}

	modelStatus() {
		const llm = this.#llm();
		if (!llm) return { available: false, reason: "no-llm-service" };
		try {
			const selection = this.defaultModel?.();
			if (!selection?.provider || !selection?.model) return { available: false, reason: "no-default-model" };
			return { available: true, provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort };
		} catch (error) {
			return { available: false, reason: String(error?.message ?? error) };
		}
	}

	#selection(explicit) {
		if (explicit?.provider && explicit?.model) return explicit;
		const selection = this.defaultModel?.();
		if (selection?.provider && selection?.model) return selection;
		throw new ServiceError("no-model", "没有可用的模型(未配置默认模型,或当前 profile 没挂 LLM 服务)");
	}

	async #ask(args, { selection, system, user, maxTokens, timeoutMs }) {
		const route = this.#selection(selection);
		try {
			const llm = this.#llm();
			if (!llm) throw new ServiceError("no-llm-service", "当前 profile 没有可用的 LLM 服务");
			return await complete({
				stream: (options) => llm.stream(options),
				provider: route.provider,
				model: route.model,
				reasoningEffort: route.reasoningEffort,
				system,
				user,
				maxTokens,
				timeoutMs,
			});
		} catch (error) {
			if (error instanceof LlmError) throw new ServiceError(error.code, `模型调用失败: ${error.message}`, error.detail);
			throw new ServiceError("llm-failed", `模型调用失败: ${String(error?.message ?? error)}`);
		}
	}

	/**
	 * 用模型把剧本拆成分镜(设计上优先于规则切分)。
	 * 模型输出解析失败时抛 parse 错误,调用方可降级到 splitStoryboard。
	 */
	async planStoryboard(projectId, { version, replace = true, model, maxTokens, timeoutMs } = {}) {
		const project = this.store.resolveProject(projectId);
		const { version: used, text } = this.readScript(projectId, version);
		if (!text.trim()) throw new ServiceError("empty-script", "剧本为空,先写剧本再生成分镜");
		const entities = this.store.listEntities(project).map((entity) => ({ id: entity.id, kind: entity.kind, label: entity.label }));
		const prompt = buildOutlinePrompt({
			script: text,
			aspect: project.aspect,
			resolution: project.resolution?.label ?? "",
			targetDuration: project.targetDuration,
			style: project.style?.prompt ?? "",
			entities,
		});
		const budget = Number(maxTokens) || this.llmMaxTokens;
		const wait = Number(timeoutMs) || this.llmTimeoutMs;
		const raw = await this.#ask({}, { selection: model, system: prompt.system, user: prompt.user, maxTokens: budget, timeoutMs: wait });
		let shots;
		let truncated = false;
		try {
			const parsed = extractJsonSafe(raw);
			truncated = parsed.truncated;
			shots = normalizeShots(parsed.value);
		} catch (error) {
			// 一次重试:要求更短、更严格——长提示词很容易把输出额度吃光
			const retryUser = [
				prompt.user,
				"",
				"上次的输出被截断或不是合法 JSON。这次请:",
				"- 分镜数量不超过 10 个;",
				"- 每镜 prompt.positive 不超过 60 个汉字;",
				"- 只输出 JSON,不要任何解释。",
			].join("\n");
			const retry = await this.#ask({}, { selection: model, system: prompt.system, user: retryUser, maxTokens: budget, timeoutMs: wait });
			const parsed = extractJsonSafe(retry);
			truncated = parsed.truncated;
			shots = normalizeShots(parsed.value);
		}
		const recipeId = project.recipes?.default?.i2v ?? project.recipes?.default?.t2v ?? "";
		// 只出结构:提示词留空,detail=outline,等人工在编辑页写
		const withMeta = shots.map((shot) => ({
			...shot,
			prompt: shot.prompt?.positive ? shot.prompt : { positive: "", negative: "" },
			detail: shot.prompt?.positive ? "refined" : "outline",
			recipe: recipeId,
			base_script: used ?? "",
		}));
		const created = replace ? this.store.replaceShots(project, withMeta) : withMeta.map((shot) => this.store.upsertShot(project, shot));
		if (project.status === "draft") this.store.updateProject(projectId, { status: "making" });
		const route = this.#selection(model);
		await this.#commit(projectId, `storyboard: ${route.model} 从 ${used ?? "剧本"} 拆出 ${created.length} 镜`, "agent");
		const pending = created.filter((shot) => shot.detail !== "refined").length;
		return { created: created.length, version: used, model: route.model, shots: created.length, truncated, pending };
	}

	/**
	 * 保存一张卡上的方案(人工修改后写盘)。
	 */
	/**
	 * 小窗用的分镜工具:不传任何字段就是「读这一镜」,传了就「只改这几个字段」。
	 * 返回值始终带 diff,以及改完之后的完整状态,agent 不用再调一次读。
	 */
	/**
	 * 小窗问答:先只有模型,没有工具。开局把这一镜的现状塞进上下文,
	 * 让它能回答「这镜该怎么改」。工具接进来以后,这里换成会话驱动。
	 */
	/**
	 * 第二阶段探针:确认宿主能不能开会话、能不能列 preset。
	 * 先把事实拿回来,再决定会话怎么建,避免对着猜的 API 写代码。
	 */
	/** 每个项目一个小窗会话;先复用,拿不到就新建。 */
	async chatOpen(projectId) {
		const controller = this.ctx?.get?.("sessionController");
		if (!controller || typeof controller.create !== "function") throw new ServiceError("no-session", "宿主没有会话服务");
		this.panelSessions ??= new Map();
		const cached = this.panelSessions.get(projectId);
		if (cached) {
			const live = await controller.resolveAgent(cached).catch(() => null);
			if (live?.agent) return { sessionId: cached, reused: true };
		}
		const created = await controller.create({ agentPreset: "video-panel" });
		this.panelSessions.set(projectId, created.sessionId);
		return { sessionId: created.sessionId, reused: false, preset: created.preset ?? null };
	}

	/** 往小窗会话里发一条用户消息(绕开 remote 命令层,直接进 agent 收件箱)。 */
	async chatSend(projectId, { text } = {}) {
		const body = String(text ?? "").trim();
		if (!body) throw new ServiceError("empty-message", "消息不能为空");
		const controller = this.ctx?.get?.("sessionController");
		const { sessionId } = await this.chatOpen(projectId);
		const resolved = await controller.resolveAgent(sessionId);
		const agent = resolved?.agent;
		if (!agent || typeof agent.followup !== "function") {
			throw new ServiceError("no-agent", resolved?.error ? JSON.stringify(resolved.error) : "拿不到 agent");
		}
		agent.followup({ id: randomUUID(), role: "user", content: [{ type: "text", text: body }], source: { kind: "user" } });
		return { sessionId, accepted: true };
	}

	/** 小窗的动作流水:工具真的执行了就记一笔,面板据此显示"改了什么"。 */
	notePanelTool(projectId, entry) {
		this.panelLog ??= new Map();
		const list = this.panelLog.get(projectId) ?? [];
		list.push({ at: Date.now(), ...entry });
		if (list.length > 60) list.splice(0, list.length - 60);
		this.panelLog.set(projectId, list);
	}

	/** 读小窗最近的动作与对话。 */
	async chatRead(projectId) {
		const actions = [...(this.panelLog?.get(projectId) ?? [])];
		const out = { actions, messages: [] };
		try {
			const controller = this.ctx?.get?.("sessionController");
			const sessionId = this.panelSessions?.get(projectId);
			if (!controller || !sessionId) return out;
			const resolved = await controller.resolveAgent(sessionId);
			const session = resolved?.agent?.session;
			if (!session) {
				out.error = resolved?.error ? JSON.stringify(resolved.error) : "拿不到 session";
				return out;
			}
			// Session 自带 transcript 折叠,不用自己从事件里挑
			const list = typeof session.deriveMessages === "function" ? session.deriveMessages() : [];
			for (const message of list) {
				if (message?.role !== "user" && message?.role !== "assistant") continue;
				const text = Array.isArray(message.content)
					? message.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("")
					: "";
				if (!text.trim()) continue;
				out.messages.push({ role: message.role, text });
			}
			return out;
		} catch (error) {
			out.error = String(error?.message ?? error);
			return out;
		}
	}

	async chatProbe() {
		const out = { services: {}, presets: [], error: "" };
		try {
			const controller = this.ctx?.get?.("sessionController") ?? null;
			const presets = this.ctx?.get?.("agentPresets") ?? null;
			out.services.sessionController = Boolean(controller && typeof controller.create === "function" && typeof controller.prompt === "function");
			out.services.agentPresets = Boolean(presets && typeof presets.register === "function");
			out.services.resolveAgent = Boolean(controller && typeof controller.resolveAgent === "function");
			// 我们自己注册的 preset 在不在
			if (presets && typeof presets.list === "function") {
				const list = await presets.list();
				out.presets = (list ?? []).map((item) => ({ id: item.id, name: item.name ?? "", broken: item.broken ?? "" }));
				if (typeof presets.defaultId === "string") out.defaultPreset = presets.defaultId;
			}
			if (controller && typeof controller.create === "function") {
				try {
					const created = await controller.create({ agentPreset: "video-panel" });
					out.session = { ok: true, sessionId: created?.sessionId ?? null, preset: created?.preset ?? null };
				} catch (error) {
					out.session = { ok: false, error: String(error?.message ?? error) };
				}
			}
			if (presets && typeof presets.readDocument === "function" && out.defaultPreset) {
				const doc = await presets.readDocument(out.defaultPreset);
				out.document = typeof doc === "string" ? doc.slice(0, 4000) : JSON.stringify(doc ?? null).slice(0, 4000);
			}
		} catch (error) {
			out.error = String(error?.message ?? error);
		}
		return out;
	}

	async askChat(projectId, { shotId, messages = [], model } = {}) {
		const project = this.store.resolveProject(projectId);
		const entities = this.store.listEntities(project);
		const shots = this.store.listShots(project);
		const shot = shotId ? shots.find((item) => item.id === shotId) : null;
		const brief = [
			`项目:${project.name}(${project.id}) · ${project.aspect} · ${project.resolution}`,
			`分镜:${shots.map((item) => item.id).join(", ")}`,
			shot
				? `当前镜 ${shot.id}:${shot.label ?? ""} · ${shot.shot?.duration ?? "?"} 秒 · 草稿「${String(shot.prompt?.positive ?? "").slice(0, 120)}」`
				: "当前没有选中分镜(调用工具时必须传 shot)。",
			`参考素材:${entities.map((entity) => `${entity.label}(${entity.id})`).join(" / ")}`,
		].join("\n");
		const toolDoc = `你可以调用一个工具:

name: video_shot_patch
用途: 读取或修改某一镜。只传 shot 就是读;传 positive/finalEn/label/duration/refs 就是改。
参数: { "project": "${project.id}", "shot": "s0005", "positive"?: string, "finalEn"?: string, "label"?: string, "duration"?: number, "refs"?: string[], "build"?: boolean }

规则:
- 要看某镜内容就先调用(只传 shot)。
- 要改就直接用工具改,不要只说"建议你改"。
- 一次只调一个工具。调用时**只输出这一行 JSON**,不要解释、不要代码块:
  {"tool":"video_shot_patch","args":{...}}
- 拿到工具结果后,再用中文说你改了什么。`;
		const system = `你是这本儿童动画分镜的助手。\n${brief}\n\n${toolDoc}`;
		const selection = model && model.provider && model.model ? model : undefined;
		const history = (Array.isArray(messages) ? messages : [])
			.filter((item) => item && typeof item.text === "string")
			.map((item) => `${item.role === "user" ? "用户" : item.role === "tool" ? "工具结果" : "助手"}:${item.text}`);
		const toolCalls = [];
		let transcript = [...history];
		for (let round = 0; round < 4; round += 1) {
			const text = String((await this.#ask({}, { selection, system, user: transcript.join("\n\n") || "你好", maxTokens: 4000 })) ?? "").trim();
			const call = parseToolCall(text);
			if (!call) return { text: stripToolNoise(text), toolCalls, model: selection ?? this.modelStatus() };
			let result;
			try {
				result = await this.patchShot(projectId, { ...(call.args ?? {}), project: projectId });
			} catch (error) {
				result = { error: String(error?.message ?? error) };
			}
			toolCalls.push({ name: call.tool, args: call.args ?? {}, result });
			transcript = [...transcript, `助手:{"tool":"${call.tool}","args":${JSON.stringify(call.args ?? {})}}`, `工具结果:${JSON.stringify(result).slice(0, 2000)}`];
		}
		return { text: "工具调用的轮次用完了,先说到这。", toolCalls, model: selection ?? this.modelStatus() };
	}

	async patchShot(projectId, args = {}) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, args.shot);
		const entities = this.store.listEntities(project);
		const brief = (target) => ({
			id: target.id,
			label: target.label ?? "",
			duration: target.shot?.duration ?? null,
			positive: target.prompt?.positive ?? "",
			final: target.prompt?.final ?? "",
			finalEn: target.prompt?.finalEn ?? "",
			refs: (target.refMap ?? []).map((id) => ({ id, label: entities.find((entity) => entity.id === id)?.label ?? id })),
			updatedAt: target.updatedAt ?? null,
		});
		const wanted = ["positive", "final", "finalEn", "label", "duration", "refs"].filter((key) => args[key] !== undefined);
		// 只读模式:什么都不传就把这一镜交出去
		if (wanted.length === 0) {
			const { issues } = this.checkShot(projectId, shot.id);
			return { shot: brief(shot), issues, readOnly: true };
		}
		if (shot.locked) throw new ServiceError("locked", "分镜已锁定,先解锁再改");
		const before = brief(shot);
		const promptPatch = {};
		for (const key of ["positive", "final", "finalEn"]) {
			if (args[key] === undefined) continue;
			promptPatch[key] = String(args[key] ?? "");
		}
		const patch = { id: shot.id };
		if (Object.keys(promptPatch).length > 0) patch.prompt = { ...(shot.prompt ?? {}), ...promptPatch };
		if (args.label !== undefined) patch.label = String(args.label);
		if (args.duration !== undefined) {
			const value = Number(args.duration);
			if (!Number.isFinite(value) || value <= 0) throw new ServiceError("bad-duration", "时长必须是正数");
			patch.shot = { ...(shot.shot ?? {}), duration: value };
		}
		if (args.refs !== undefined) {
			// 接受实体 id,也接受 @希希 / 希希 这种写法
			const ids = (Array.isArray(args.refs) ? args.refs : [])
				.map((raw) => String(raw ?? "").trim().replace(/^[@＠﹫]/, ""))
				.filter(Boolean)
				.map((token) => {
					const hit =
						entities.find((entity) => entity.id === token) ??
						entities.filter((entity) => entity.label === token).sort((a, b) => b.label.length - a.label.length)[0];
					if (!hit) throw new ServiceError("bad-ref", `找不到实体:${token}`);
					return hit.id;
				});
			patch.refMap = ids.slice(0, 9);
			patch.refs = [];
		}
		const updated = this.store.upsertShot(project, patch);
		const after = brief(updated);
		const changed = wanted
			.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
			.map((key) => ({
				field: key,
				before: key === "finalEn" || key === "final" ? summarize(before[key]) : before[key],
				after: key === "finalEn" || key === "final" ? summarize(after[key]) : after[key],
			}));
		let issues = this.checkShot(projectId, shot.id).issues;
		if (args.build === true) {
			const built = await this.buildShotPrompt(projectId, shot.id, {});
			issues = built.issues ?? issues;
			this.store.upsertShot(project, { id: shot.id, prompt: { ...(this.store.getShot(project, shot.id).prompt ?? {}), finalEn: built.en, final: built.zh } });
		}
		const finalShot = this.store.getShot(project, shot.id);
		await this.#commit(projectId, `shot: ${shot.id} 改了 ${changed.map((item) => item.field).join("/") || "无"}`, "user");
		return { shot: brief(finalShot), changed, issues, readOnly: false };
	}

	async applyShotPlan(projectId, shotId, plan = {}) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		if (shot.locked) throw new ServiceError("locked", "分镜已锁定,先解锁再改方案");
		const positive = String(plan?.prompt?.positive ?? shot.prompt?.positive ?? "").trim();
		// 原本有提示词的不许被清空;本来就空的新镜允许只改名字
		if (positive === "" && String(shot.prompt?.positive ?? "").trim() !== "") {
			throw new ServiceError("empty-prompt", "提示词不能为空");
		}
		const negative = String(plan?.prompt?.negative ?? shot.prompt?.negative ?? "").trim();
		// 英文定稿可以在编辑页手改;没传就保持原样(以前这里会把 positiveEn 整个丢掉)
		const hasEn = plan?.prompt?.positiveEn !== undefined;
		const prompt = { ...(shot.prompt ?? {}), positive, negative };
		if (hasEn) prompt.positiveEn = String(plan.prompt.positiveEn ?? "");
		const fields = { ...(shot.shot ?? {}) };
		for (const key of ["size", "move"]) {
			if (plan?.[key] !== undefined) fields[key] = String(plan[key]).trim();
		}
		if (plan?.duration !== undefined && plan.duration !== null && plan.duration !== "") {
			const duration = Number(plan.duration);
			if (!Number.isFinite(duration) || duration <= 0) throw new ServiceError("bad-duration", "时长必须是正数");
			fields.duration = duration;
		}
		const updated = this.store.upsertShot(project, {
			id: shotId,
			...(plan?.label !== undefined ? { label: String(plan.label).trim() || shot.label } : {}),
			...(Array.isArray(plan?.dialogue)
				? {
						dialogue: plan.dialogue
							.map((item) => ({ speaker: String(item?.speaker ?? "").trim(), line: String(item?.line ?? "").trim() }))
							.filter((item) => item.speaker !== "" && item.line !== ""),
					}
				: {}),
			...(plan?.beat !== undefined ? { beat: String(plan.beat).trim() } : {}),
			prompt,
			shot: fields,
			detail: "refined",
		});
		// 手改过的英文等于"作者定稿":把指纹对齐到当前中文,免得立刻标成过期;
		// 英文没动(比如只是 AI 换了中文)就别对齐,让它老老实实显示过期
		const enChanged = hasEn && String(plan.prompt.positiveEn ?? "") !== String(shot.prompt?.positiveEn ?? "");
		if (enChanged) {
			const built = this.#finalPrompt(project, updated).text;
			const nextPrompt = { ...updated.prompt };
			if (String(prompt.positiveEn ?? "").trim() === "") {
				delete nextPrompt.positiveEn;
				delete nextPrompt.translatedAt;
				delete nextPrompt.translatedHash;
			} else {
				nextPrompt.translatedAt = new Date().toISOString();
				nextPrompt.translatedHash = promptHash(built);
			}
			this.store.upsertShot(project, { id: shotId, prompt: nextPrompt });
		}
		await this.#commit(projectId, `shot: ${shotId} 保存方案(${positive.length} 字)`, "user");
		return updated;
	}

	async reviseScript(projectId, { instruction, version, model, maxTokens, timeoutMs } = {}) {
		if (typeof instruction !== "string" || instruction.trim() === "") throw new ServiceError("bad-request", "修改要求不能为空");
		const { version: used, text } = this.readScript(projectId, version);
		if (!text.trim()) throw new ServiceError("empty-script", "剧本为空,没有可改的内容");
		const prompt = buildRevisePrompt({ script: text, instruction });
		const raw = await this.#ask({}, { selection: model, system: prompt.system, user: prompt.user, maxTokens: Number(maxTokens) || this.llmMaxTokens, timeoutMs: Number(timeoutMs) || this.llmTimeoutMs });
		const after = raw.trim().replace(/^```(?:markdown|md)?\s*/i, "").replace(/```$/, "").trim();
		if (after === "") throw new ServiceError("empty", "模型没有返回内容");
		return { version: used, before: text, after };
	}

	/** 一键生成分镜:把当前剧本按场景切分,替换整块分镜板。 */
	async splitStoryboard(projectId, { version, replace = true, fallbackDuration } = {}) {
		const project = this.store.resolveProject(projectId);
		const { version: used, text } = this.readScript(projectId, version);
		if (!text.trim()) throw new ServiceError("empty-script", "剧本为空,先写剧本再生成分镜");
		const duration = Number(fallbackDuration) || Math.max(2, Math.min(8, Math.round((project.targetDuration || 60) / 12)));
		const draftShots = splitScript(text, { fallbackDuration: duration });
		if (draftShots.length === 0) throw new ServiceError("empty-script", "没能从剧本里切出镜头");
		const recipeId = project.recipes?.default?.i2v ?? project.recipes?.default?.t2v ?? "";
		const shots = draftShots.map((shot) => ({ ...shot, recipe: recipeId, base_script: used ?? "" }));
		const created = replace ? this.store.replaceShots(project, shots) : shots.map((shot) => this.store.upsertShot(project, shot));
		if (project.status === "draft") this.store.updateProject(projectId, { status: "making" });
		await this.#commit(projectId, `storyboard: 从 ${used ?? "剧本"} 生成 ${created.length} 个分镜`, "agent");
		return { created: created.length, version: used };
	}

	/** Agent 直接交付一套分镜(比切分更聪明,由模型写好每条). */
	async applyStoryboard(projectId, shots, { replace = true } = {}) {
		const project = this.store.resolveProject(projectId);
		if (!Array.isArray(shots) || shots.length === 0) throw new ServiceError("bad-storyboard", "分镜列表为空");
		const recipeId = project.recipes?.default?.i2v ?? project.recipes?.default?.t2v ?? "";
		const normalized = shots.map((shot) => ({ recipe: recipeId, ...shot }));
		const created = replace ? this.store.replaceShots(project, normalized) : normalized.map((shot) => this.store.upsertShot(project, shot));
		if (project.status === "draft") this.store.updateProject(projectId, { status: "making" });
		await this.#commit(projectId, `storyboard: 写入 ${created.length} 个分镜`, "agent");
		return { created: created.length, ids: created.map((shot) => shot.id) };
	}

	/**
	 * 把库里的 `<Picture N>` 改写成人类可读的 `@角色名`。
	 * 渲染时会再转义回去,所以数据里保留可读形式、提交时用标记形式。
	 */
	async mentionizeShots(projectId) {
		const project = this.store.resolveProject(projectId);
		let updated = 0;
		const details = [];
		for (const shot of this.store.listShots(project)) {
			const recipeId = shot.recipe || project.recipes?.default?.r2v || project.recipes?.default?.i2v || project.recipes?.default?.t2v || "";
			if (!recipeId) continue;
			let recipe;
			try {
				recipe = this.store.getRecipe(project, recipeId);
			} catch {
				continue;
			}
			const bindings = this.#refBindings(project, shot, recipe);
			if (bindings.length === 0) continue;
			let text = shot.prompt?.positive ?? "";
			let changed = false;
			for (const binding of bindings) {
				const marker = `<Picture ${binding.index}>`;
				if (text.includes(marker)) {
					text = text.split(marker).join(`@${binding.label}`);
					changed = true;
				}
			}
			const human = toHumanDialogue(text);
			if (human !== text) {
				text = human;
				changed = true;
			}
			if (!changed) continue;
			this.store.upsertShot(project, { id: shot.id, prompt: { ...shot.prompt, positive: text } });
			updated += 1;
			details.push({ shot: shot.id, bindings: bindings.map((b) => `${b.index}→${b.label}`) });
		}
		if (updated > 0) await this.#commit(projectId, `storyboard: ${updated} 镜改用 @角色 写法`, "system");
		return { updated, details };
	}

	/** 全局提示词注入:对项目里所有分镜统一生效。 */
	async setInjection(projectId, { positive, negative } = {}) {
		const project = this.store.updateProject(projectId, { inject: { positive, negative } });
		await this.#commit(projectId, "project: 更新全局提示词", "user");
		return project.inject;
	}

	/** 把"文本里提到的角色"落盘成 shot.cast(一次性整理,之后渲染才有尺寸/参考依据)。 */
	async backfillCast(projectId) {
		const project = this.store.resolveProject(projectId);
		let updated = 0;
		const details = [];
		for (const shot of this.store.listShots(project)) {
			if (Array.isArray(shot.cast) && shot.cast.length > 0) continue;
			const cast = this.#effectiveCast(project, shot);
			if (cast.length === 0) continue;
			this.store.upsertShot(project, { id: shot.id, cast });
			updated += 1;
			details.push({ shot: shot.id, cast });
		}
		if (updated > 0) await this.#commit(projectId, `storyboard: 补写 ${updated} 镜的角色`, "system");
		return { updated, details };
	}

	async setShotFrames(projectId, { shotId, first, last, refs }) {
		const project = this.store.resolveProject(projectId);
		if (Array.isArray(refs)) {
			const manifest = this.store.readManifest(project);
			for (const assetId of refs) {
				if (assetId && !manifest[assetId]) throw new ServiceError("not-found", `参考图 ${assetId} 不存在`);
			}
		}
		const shot = this.store.setShotFrames(project, { shotId, first, last, refs });
		await this.#commit(projectId, `shot: ${shotId} 首尾帧更新`, "user");
		return shot;
	}

	/* ───────────────────────────── 剧本 ───────────────────────────── */

	async writeScript(id, args) {
		const result = this.store.writeScript(id, args);
		await this.#commit(id, args.draft ? "script: 更新草稿" : `script: 新增 ${result.version}`, args.author ?? "agent");
		return result;
	}

	/* ───────────────────────────── 分镜 ───────────────────────────── */

	async upsertShot(projectId, input, { after } = {}) {
		const project = this.store.resolveProject(projectId);
		if (!input.id && this.store.listShots(project).length >= MAX_SHOTS) {
			throw new ServiceError("limit", `单个项目最多 ${MAX_SHOTS} 个分镜`);
		}
		const shot = this.store.upsertShot(project, input);
		// 新镜默认追加到末尾;给了 after 就挪到那一镜后面
		if (!input.id && after) {
			try {
				const order = this.store.getEdit(project).items.map((item) => item.shot);
				const next = order.filter((id) => id !== shot.id);
				const anchor = next.indexOf(after);
				if (anchor >= 0) {
					next.splice(anchor + 1, 0, shot.id);
					this.store.reorderEdit(project, next);
				}
			} catch {
				/* 没有剪辑列表就保持追加在末尾 */
			}
		}
		await this.#commit(projectId, `shot: ${shot.id} ${input.id ? "更新" : "新增"}`, input.author ?? "agent");
		return shot;
	}

	async deleteShot(projectId, shotId) {
		const project = this.store.resolveProject(projectId);
		if (this.store.getShot(project, shotId).locked) throw new ServiceError("locked", "分镜已锁定,先解锁再删除");
		const shot = this.store.deleteShot(project, shotId);
		await this.#commit(projectId, `shot: 删除 ${shotId}`, "agent");
		return shot;
	}

	/** 锁定/解锁:锁定后禁止改提示词、重渲、删除。 */
	/** 整份参考槽写回(界面上的加/减素材);编号随之重算。 */
	/**
	 * 启动时对账:正文里用了 @ 的分镜,把参考槽按 @ 重算一遍
	 * (只处理带 @ 的,老分镜不动——它们没有 @,凭空清空会丢参考图)。
	 */
	async syncRefsForProject(projectId) {
		const project = this.store.resolveProject(projectId);
		const entities = this.store.listEntities(project);
		let changed = 0;
		for (const shot of this.store.listShots(project)) {
			const text = String(shot.prompt?.positive ?? "");
			if (!/[@＠﹫]/.test(text)) continue;
			const next = this.syncRefsFromText(shot, entities);
			// 一个实体都没认出来就别动:否则老分镜会被一次对账清空参考图
			if (next.length === 0) continue;
			const now = Array.isArray(shot.refMap) ? shot.refMap : [];
			if (next.length === now.length && next.every((id, i) => id === now[i])) continue;
			this.store.setShotRefMap(project, { shotId: shot.id, refMap: next });
			changed += 1;
		}
		return { changed };
	}

	async setShotRefMap(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const result = this.store.setShotRefMap(project, args);
		await this.#commit(projectId, `shot: ${args.shotId} 参考槽改为 ${result.refMap.length} 张`, "user");
		return result;
	}

	async setShotLock(projectId, shotId, locked) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		const next = this.store.upsertShot(project, {
			id: shotId,
			locked: Boolean(locked),
			state: locked ? "approved" : shot.state === "approved" ? "rendered" : shot.state,
		});
		await this.#commit(projectId, `shot: ${shotId} ${locked ? "锁定" : "解锁"}`, "user");
		return next;
	}

	/** 旧数据迁移:以前用 state="approved" 表示锁定,现在有独立的 locked 字段。 */
	async migrateShotLocks(projectId) {
		const project = this.store.resolveProject(projectId);
		let migrated = 0;
		for (const shot of this.store.listShots(project)) {
			if (shot.state === "approved" && shot.locked !== true) {
				this.store.upsertShot(project, { id: shot.id, locked: true });
				migrated += 1;
			}
		}
		if (migrated > 0) await this.#commit(projectId, `repair: ${migrated} 个分镜的锁定状态`, "system");
		return { migrated };
	}

	/**
	 * 把钉死的 refs(具体素材 id)清掉,改回按实体走。
	 * 参考图应该由 refMap → 实体基准(canonical)实时解析:
	 * 素材库里换了基准图,卡片和渲染都要跟着变,而不是记着旧文件名。
	 */
	async migrateShotRefs(projectId) {
		const project = this.store.resolveProject(projectId);
		const entities = this.store.listEntities(project);
		const canonicalOf = (entityId) => entities.find((entity) => entity.id === entityId)?.canonical ?? null;
		let cleared = 0;
		let kept = 0;
		for (const shot of this.store.listShots(project)) {
			const refs = Array.isArray(shot.refs) ? shot.refs.filter(Boolean) : [];
			if (refs.length === 0) continue;
			const fromMap = (Array.isArray(shot.refMap) ? shot.refMap : []).map(canonicalOf).filter(Boolean);
			const same = fromMap.length === refs.length && fromMap.every((assetId, index) => assetId === refs[index]);
			if (same) {
				this.store.upsertShot(project, { id: shot.id, refs: [] });
				cleared += 1;
			} else {
				// 钉死的顺序和 refMap 推不出来的一致:保留,但要让界面能看出来
				kept += 1;
			}
		}
		if (cleared > 0) await this.#commit(projectId, `repair: ${cleared} 个分镜改回按实体解析参考图`, "system");
		return { cleared, kept };
	}

	/** 把某个历史版本设为默认(预览与导出都用它)。 */
	async setActiveRender(projectId, shotId, renderId) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		if (shot.locked) throw new ServiceError("locked", "分镜已锁定,先解锁再改默认版本");
		const record = this.store.listRenders(project, shotId).find((item) => item.render_id === renderId);
		if (!record?.file) throw new ServiceError("no-render", `版本 ${renderId} 没有可用文件`);
		const next = this.store.setActiveRender(project, shotId, renderId, "rendered");
		await this.#commit(projectId, `shot: ${shotId} 默认版本 → ${renderId}`, "user");
		return next;
	}

	/** 锁定/解锁一个分镜(剪辑列表的终稿状态)。 */
	async setShotState(projectId, shotId, state) {
		const project = this.store.resolveProject(projectId);
		if (!["draft", "keyframe_ok", "rendering", "rendered", "approved", "stale"].includes(state)) {
			throw new ServiceError("bad-state", `未知状态 ${state}`);
		}
		const shot = this.store.upsertShot(project, { id: shotId, state });
		await this.#commit(projectId, `shot: ${shotId} → ${state}`, "user");
		return shot;
	}

	async reorder(projectId, shotIds) {
		const project = this.store.resolveProject(projectId);
		const edit = this.store.reorderEdit(project, shotIds);
		await this.#commit(projectId, `edit: 重排 ${edit.items.length} 项`, "user");
		return edit;
	}

	async trim(projectId, { shotId, in: start, out }) {
		const project = this.store.resolveProject(projectId);
		const item = this.store.trimItem(project, { shotId, in: start, out });
		await this.#commit(projectId, `cut: ${shotId} 入点 ${item.in}s 出点 ${item.out ?? "片尾"}`, "user");
		return item;
	}

	/* ───────────────────────────── 素材 ───────────────────────────── */

	async addAsset(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const result = this.store.addAsset(project, args);
		await this.#commit(projectId, `assets: 新增 ${result.assetId} → ${args.entityId}`, "agent");
		return result;
	}

	async setCanonical(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const entity = this.store.setCanonical(project, args);
		await this.#commit(projectId, `assets: ${entity.id} 基准改为 ${args.assetId}`, "user");
		return entity;
	}

	async removeAsset(projectId, { assetId } = {}) {
		if (typeof assetId !== "string" || assetId.trim() === "") throw new ServiceError("bad-request", "assetId 不能为空");
		const project = this.store.resolveProject(projectId);
		const result = this.store.removeAsset(project, assetId);
		await this.#commit(projectId, `assets: 删除 ${assetId}`, "user");
		return result;
	}

	/** 整份槽位写回(加/减/排序):参考图按实体、音色按实体,编号随之重算。 */
	async setShotSlots(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const result = this.store.setShotSlots(project, args);
		await this.#commit(projectId, `shot: ${args.shotId} 槽位改为 ${result.refMap.length} 图 / ${result.audioRefs.length} 音`, "user");
		return result;
	}

	/** 把某一镜的参考槽换成另一个实体;换完这一镜的 <Picture N> 编号会重算。 */
	async setShotSlot(projectId, args) {
		const project = this.store.resolveProject(projectId);
		const result = this.store.setShotSlot(project, args);
		await this.#commit(projectId, `shot: ${args.shotId} 槽位 ${args.index} → ${args.entityId}`, "user");
		return result;
	}

	listEntities(projectId) {
		return this.store.listEntities(this.store.resolveProject(projectId));
	}

	verify(projectId) {
		return this.store.verifyAssets(this.store.resolveProject(projectId));
	}

	/* ───────────────────────────── recipe ───────────────────────────── */

	listRecipes(projectId) {
		const project = projectId ? this.store.resolveProject(projectId) : null;
		return this.store.resolveRecipes(project).map(publicRecipe);
	}

	async saveRecipe(recipe, { projectId } = {}) {
		const project = projectId ? this.store.resolveProject(projectId) : null;
		const input = { ...recipe };
		// 项目级 recipe 自带工作流副本:把 API 工作流复制进 recipes/api/,
		// 这样项目可以独立打包分享,全局 recipe 改动也不影响它(§10.6)。
		if (input.workflowSource) {
			const source = path.resolve(input.workflowSource);
			if (!fs.existsSync(source)) throw new ServiceError("no-workflow", `工作流文件不存在: ${source}`);
			const dir = path.join(this.store.recipesDir(project), "api");
			fs.mkdirSync(dir, { recursive: true });
			const target = path.join(dir, `${input.id}.api.json`);
			fs.copyFileSync(source, target);
			input.file = path.relative(this.store.recipesDir(project), target);
			delete input.workflowSource;
		}
		// 存之前就校验:工作流必须是 API 格式,否则会在渲染时才炸(§10.5 的教训)
		if (input.file) {
			loadGraph({ ...input, _dir: this.store.recipesDir(project) });
		}
		const saved = this.store.saveRecipe(input, project);
		// 项目里第一次出现某类 recipe 时自动设为该类默认,分镜才不用逐条指定
		if (project && saved?.kind && !project.recipes?.default?.[saved.kind]) {
			const fresh = this.store.resolveProject(project.id);
			this.store.updateProject(project.id, {
				recipes: {
					enabled: [...new Set([...(fresh.recipes?.enabled ?? []), saved.id])],
					default: { ...(fresh.recipes?.default ?? {}), [saved.kind]: saved.id },
				},
			});
		}
		if (project) await this.#commit(projectId, `recipe: 保存 ${saved.id}@${saved.revision}`, "user");
		return publicRecipe(saved);
	}

	/**
	 * 从一份 API 格式工作流自动导入 recipe。
	 * 会把工作流复制进项目的 recipes/api/,并根据节点推断映射,把"认出什么/没认出什么"一并返回。
	 */
	/** 工作流列表:标出每条是全局库的还是本集的,以及本集是否启用/默认。 */
	listRecipesForUI(projectId) {
		const project = this.store.resolveProject(projectId);
		const defaults = project.recipes?.default ?? {};
		const enabled = new Set(project.recipes?.enabled ?? []);
		const globalDir = this.store.recipesDir(null);
		return this.store.listRecipes(project).map((recipe) => ({
			id: recipe.id,
			name: recipe.name ?? recipe.id,
			kind: recipe.kind ?? "",
			scope: recipe._dir === globalDir ? "global" : "project",
			revision: recipe.revision ?? 1,
			enabled: enabled.has(recipe.id) || Object.values(defaults).includes(recipe.id),
			isDefault: defaults[recipe.kind] === recipe.id,
			needs: recipe.needs ?? [],
		}));
	}

	/** 在本集启用一条(通常是全局库里的)工作流,并设为该类型的默认。 */
	async useRecipe(projectId, { recipeId, setDefault = true } = {}) {
		const project = this.store.resolveProject(projectId);
		const recipe = this.store.getRecipe(project, recipeId);
		const enabled = [...new Set([...(project.recipes?.enabled ?? []), recipe.id])];
		const defaults = { ...(project.recipes?.default ?? {}) };
		if (setDefault && recipe.kind) defaults[recipe.kind] = recipe.id;
		this.store.updateProject(projectId, { recipes: { enabled, default: defaults } });
		await this.#commit(projectId, `recipe: 启用 ${recipe.id}`, "user");
		return { recipeId: recipe.id, kind: recipe.kind, defaults };
	}

	/** 把本集的工作流提升到全局库,别的集就能直接选。 */
	async promoteRecipe(projectId, { recipeId } = {}) {
		const project = this.store.resolveProject(projectId);
		const recipe = this.store.getRecipe(project, recipeId);
		if (!recipe._dir || recipe._dir === this.store.recipesDir(null)) return { recipeId: recipe.id, scope: "global", promoted: false };
		const source = recipe._file ? path.join(recipe._dir, recipe._file) : null;
		if (!source || !fs.existsSync(source)) throw new ServiceError("no-recipe-file", "找不到这条工作流的文件");
		const targetDir = this.store.recipesDir(null);
		fs.mkdirSync(targetDir, { recursive: true });
		const target = path.join(targetDir, `${recipe.id}.json`);
		if (fs.existsSync(target)) throw new ServiceError("exists", `全局库里已经有同 id 的工作流:${recipe.id}`);
		fs.copyFileSync(source, target);
		// 工作流本体(api/xxx.api.json)也要一起搬,否则全局那份指向的是别人的目录
		if (recipe.file) {
			const from = path.join(recipe._dir, recipe.file);
			const to = path.join(targetDir, recipe.file);
			if (fs.existsSync(from)) {
				fs.mkdirSync(path.dirname(to), { recursive: true });
				if (!fs.existsSync(to)) fs.copyFileSync(from, to);
			}
		}
		await this.#commit(projectId, `recipe: 提升 ${recipe.id} 到全局`, "user");
		return { recipeId: recipe.id, scope: "global", promoted: true };
	}

	async importRecipe(projectId, { filePath, id, name, kind, save = true } = {}) {
		const project = projectId ? this.store.resolveProject(projectId) : null;
		const source = path.resolve(String(filePath ?? ""));
		if (!fs.existsSync(source)) throw new ServiceError("no-workflow", `找不到工作流文件:${source}`);
		const raw = JSON.parse(fs.readFileSync(source, "utf8"));
		const graph = raw.prompt ?? raw;
		const keys = Object.keys(graph ?? {});
		if (keys.length === 0 || !keys.every((key) => /^\d+$/.test(key))) {
			throw new ServiceError(
				"not-api-format",
				"这不是 API 格式。在 ComfyUI 里用「导出(API)」保存一份,再导入",
			);
		}
		const recipeId = id ?? slugOf(path.basename(source, ".json"));
		const dir = path.join(this.store.recipesDir(project), "api");
		fs.mkdirSync(dir, { recursive: true });
		const target = path.join(dir, `${recipeId}.api.json`);
		fs.copyFileSync(source, target);
		const { recipe, report } = buildRecipeFromGraph(graph, {
			id: recipeId,
			name: name ?? recipeId,
			file: path.relative(this.store.recipesDir(project), target),
			sha256: sha256File(target),
			kind,
		});
		const saved = save ? await this.saveRecipe(recipe, { projectId }) : recipe;
		return { recipe: publicRecipe(saved), report, nodes: keys.length, saved };
	}

	/** 离线校验:图能解析、每个映射目标节点存在、声明的输入都映射了。 */
	validateRecipe(projectId, recipeId) {
		const project = this.store.resolveProject(projectId);
		const recipe = this.store.getRecipe(project, recipeId);
		const graph = loadGraph(recipe);
		const problems = [];
		for (const [key, target] of Object.entries(recipe.params ?? {})) {
			const [nodeId] = String(target).split(".");
			if (!graph[nodeId]) problems.push(`${key} → 节点 ${nodeId} 不存在`);
		}
		const mapped = new Set(Object.keys(recipe.params ?? {}));
		for (const need of recipe.needs ?? []) {
			if (!mapped.has(need)) problems.push(`needs 里的 ${need} 没有映射`);
		}
		return { ok: problems.length === 0, problems, nodes: Object.keys(graph).length };
	}

	/* ───────────────────────────── 渲染 ───────────────────────────── */

	batchStatePath(project) {
		return path.join(project.dir, ".batch-state.json");
	}

	#batchCancelRequested(project) {
		try {
			const state = JSON.parse(fs.readFileSync(this.batchStatePath(project), "utf8"));
			return state?.cancelRequested === true;
		} catch {
			return false;
		}
	}

	#writeBatchCancel(project) {
		try {
			// 只加标记,保留原来的进度快照;整份覆盖会让界面丢失"跑到哪一镜"
			const previous = this.#readBatchSnapshot(project) ?? {};
			fs.writeFileSync(this.batchStatePath(project), `${JSON.stringify({ ...previous, cancelRequested: true, at: new Date().toISOString() })}\n`);
		} catch {
			/* 写不进去也不影响内存里的取消 */
		}
	}

	#clearBatchCancel(project) {
		try {
			fs.rmSync(this.batchStatePath(project), { force: true });
		} catch {
			/* ignore */
		}
	}

	/** 当前是否有任务占用 ComfyUI;占用时拒绝新的单镜渲染。 */
	#assertIdle(projectId) {
		const batch = this.batchJobs.get(projectId);
		if (batch?.status === "running") {
			throw new ServiceError("busy", "一键制作正在运行,请先停止或等它结束");
		}
		for (const job of this.jobs.values()) {
			if (job.status === "running" || job.status === "queued") {
				throw new ServiceError("busy", "还有镜头正在生成,等它完成再提交");
			}
		}
	}

	/**
	 * 提交一次渲染。立即返回 {renderId, status:"queued"},实际执行在后台。
	 * 同参重复提交会命中已有文件(指纹相同),不再占盘。
	 */
	async render(projectId, { shotId, seed, grade, recipe: recipeOverride, author = "user", internal = false } = {}) {
		// ComfyUI 是单队列,已有任务在跑时直接拒绝,别让它悄悄排队
		if (!internal) this.#assertIdle(projectId);
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		if (shot.locked && !internal) throw new ServiceError("locked", "分镜已锁定,先解锁再重渲");
		// 空字符串也要回落:分镜没指定时用项目默认(图生优先,其次文生)
		const recipeId =
			recipeOverride ||
			shot.recipe ||
			project.recipes?.default?.r2v ||
			project.recipes?.default?.i2v ||
			project.recipes?.default?.t2v ||
			project.recipes?.default?.t2i ||
			"";
		if (!recipeId) throw new ServiceError("no-recipe", "该分镜还没有指定 recipe");
		const recipe = this.store.getRecipe(project, recipeId);
		const graph = loadGraph(recipe);

		const values = await this.#buildValues(project, shot, recipe, { seed, grade });
		const refBindings = this.#refBindings(project, shot, recipe);
		// H3 直接吃中文,不再维护英文定稿:中文就是最终形态,改起来只有一处。
		// (英文定稿字段仍保留在磁盘上,只是渲染不再采信,老项目不受影响)
		const englishFinal = "";
		const prebuiltFinal = String(shot.prompt?.finalEn ?? "").trim() || String(shot.prompt?.final ?? "").trim();
		if (prebuiltFinal !== "") {
			// 已经是六段结构的成品:原样提交(全局注入仍在下面追加)
			values.prompt = prebuiltFinal;
		} else if (englishFinal === "") {
			// 台词与同框尺寸:这两类信息模型猜不出来,必须显式给
			values.prompt = appendSceneClauses(
				values.prompt,
				{ ...shot, cast: this.#effectiveCast(project, shot) },
				this.store.listEntities(project),
				refBindings,
			);
		}
		// 全局注入:所有分镜统一追加的要求(例如"不要出现字幕")
		const injection = injectionText({
			inject: project.inject ?? {},
			english: englishFinal !== "",
			hasNegativeInput: Boolean(recipe?.params?.negative),
		});
		if (injection.append !== "") values.prompt = `${values.prompt}\n${injection.append}`;
		if (injection.negative !== "") {
			values.negative = [values.negative, injection.negative].filter((part) => part && String(part).trim() !== "").join(",");
		}
		let promptInjected = false;
		if (prebuiltFinal === "" && englishFinal === "") {
			// 音色说明由 wrapOfficialSections 写进 retention_analysis,正文不再重复
			// 用了参考图却没写 <Picture N> → 直接把绑定关系放到提示词最前面
			values.prompt = expandMentions(values.prompt, refBindings);
			const extras = this.store
				.listEntities(project)
				.filter((entity) => (entity.kind === "locs" || entity.kind === "props") && values.prompt.includes(entity.label ?? "\u0000"))
				.map((entity) => ({ label: entity.label, kind: entity.kind }))
				.map((item, index) => ({ ...item, index: refBindings.length + index + 1 }));
			values.prompt = wrapOfficialSections(values.prompt, refBindings, values.__voices ?? [], extras, { style: project.style?.prompt ?? "" });
			const injectedPrompt = ensurePicturePrefix(values.prompt, refBindings);
			promptInjected = injectedPrompt !== values.prompt;
			values.prompt = hoistCameraTag(injectedPrompt);
		}
		const { graph: appliedGraph, missing, ignored } = applyRecipe(graph, recipe, values);
		if (missing.length > 0) throw new ServiceError("missing-input", `recipe 需要 ${missing.join(", ")}`);

		const renderId = renderFingerprint({
			recipeId: recipe.id,
			revision: recipe.revision,
			sha256: recipe.sha256,
			values,
			inputs: values.__inputs,
		});
		const existing = this.store.listRenders(project, shotId).find((r) => r.render_id === renderId && r.file);
		const existingFile = existing ? path.join(project.dir, existing.file) : null;
		if (existing && existingFile && fs.existsSync(existingFile)) {
			this.store.setActiveRender(project, shotId, renderId, "rendered");
			return { renderId, status: "cached", file: existing.file, ignored };
		}

		pruneUnusedRefSlots(appliedGraph, recipe, values.__usedRefs ?? 0);
		pruneUnusedAudioSlots(appliedGraph, recipe, (values.__voices ?? []).length);
		// 最终调用请求单独落一个文件:事后能查这一版到底提交了什么(提示词 + 完整 API 图)
		const request = {
			renderId,
			shot: shotId,
			at: new Date().toISOString(),
			recipe: { id: recipe.id, revision: recipe.revision ?? 1, sha256: recipe.sha256 ?? "" },
			seed: values.seed ?? null,
			prompt: values.prompt,
			negative: values.negative ?? "",
			params: {
				width: values.width ?? null,
				height: values.height ?? null,
				frames: values.frames ?? null,
				fps: values.fps ?? null,
				steps: values.steps ?? null,
				megapixels: values.megapixels ?? null,
				duration: values.duration ?? null,
			},
			inputs: values.__inputs ?? {},
			refBindings: refBindings.map((ref) => ({ index: ref.index, label: ref.label })),
			voiceBindings: values.__voices ?? [],
			graph: appliedGraph,
		};
		this.store.saveRenderRequest(project, shotId, renderId, request);
		let submitted;
		try {
			submitted = await this.comfy.submit(appliedGraph);
		} catch (error) {
			// 把 ComfyUI 的 node_errors 原样讲给用户,别只剩一个 400
			if (error?.code === "http" && error.detail) {
				throw new ServiceError("comfy-rejected", `ComfyUI 拒绝了该工作流:${summarizeComfyError(error.detail)}`);
			}
			throw error;
		}
		const record = {
			render_id: renderId,
			shot: shotId,
			recipe: { id: recipe.id, revision: recipe.revision ?? 1, sha256: recipe.sha256 ?? "" },
			seed: values.seed ?? null,
			params: {
				frames: values.frames ?? null,
				fps: values.fps ?? null,
				width: values.width ?? null,
				height: values.height ?? null,
				grade: grade ?? shot.grade ?? project.grade,
				upscale: recipe.grades?.[grade ?? project.grade]?.upscale ?? null,
			},
			inputs: values.__inputs ?? {},
			refBindings: refBindings.map((ref) => ({ index: ref.index, label: ref.label })),
			promptInjected,
			prompt_id: submitted.promptId,
			status: "queued",
			file: null,
			at: new Date().toISOString(),
		};
		this.store.saveRender(project, shotId, record);
		// 不要在提交时切换默认版本:否则重渲期间卡片会失去预览(旧版文件还在,只是指针被挪走了)
		this.store.upsertShot(project, { id: shotId, state: "rendering" });
		this.#startJob({ project, shot, recipe, renderId, promptId: submitted.promptId, record, author });
		return { renderId, status: "queued", promptId: submitted.promptId, ignored };
	}

	/**
	 * 一键制作:按剪辑顺序串行渲染一段分镜。
	 * ComfyUI 是单队列,这里刻意一次只跑一个,避免互相排队和爆显存。
	 */
	renderBatch(projectId, { from, to, shotIds, seed, grade } = {}) {
		const project = this.store.resolveProject(projectId);
		const order = this.store.getEdit(project).items.map((item) => item.shot);
		let targets;
		if (Array.isArray(shotIds) && shotIds.length > 0) {
			// 手选:按剪辑顺序执行,顺带过滤掉不存在的 id
			const picked = new Set(shotIds);
			targets = order.filter((shotId) => picked.has(shotId));
		} else {
			const start = from ? order.indexOf(from) : 0;
			const end = to ? order.indexOf(to) : order.length - 1;
			if (start < 0 || end < 0) throw new ServiceError("not-found", "起止分镜不在剪辑列表里");
			targets = order.slice(Math.min(start, end), Math.max(start, end) + 1);
		}
		if (targets.length === 0) throw new ServiceError("empty", "这段里没有分镜");

		const job = {
			status: "running",
			total: targets.length,
			index: 0,
			current: null,
			results: [],
			targets,
			grade: grade ?? null,
			seed: seed ?? null,
			startedAt: Date.now(),
		};
		this.batchJobs.set(projectId, job);
		this.#clearBatchCancel(project);
		this.#writeBatchSnapshot(project, job);

		(async () => {
			for (const shotId of targets) {
				if (job.cancel || this.#batchCancelRequested(project)) break;
				job.current = shotId;
				try {
					const started = await this.render(projectId, { shotId, seed, grade, internal: true });
					if (started.status === "cached") {
						job.results.push({ shot: shotId, status: "cached", renderId: started.renderId, at: new Date().toISOString() });
					} else {
						const status = await this.waitRender(started.renderId, this.batchTimeoutMs);
						job.results.push({
							shot: shotId,
							status: status.status,
							renderId: started.renderId,
							message: status.message,
							at: new Date().toISOString(),
						});
					}
				} catch (error) {
					job.results.push({ shot: shotId, status: "failed", message: String(error?.message ?? error), at: new Date().toISOString() });
				}
				job.index += 1;
				this.#writeBatchSnapshot(project, job);
			}
			job.current = null;
			job.status = job.cancel ? "cancelled" : "done";
			job.finishedAt = Date.now();
			this.#writeBatchSnapshot(project, job);
		})().catch((error) => {
			job.status = "failed";
			job.error = String(error?.message ?? error);
		});

		return { total: targets.length, status: "running" };
	}

	batchStatus(projectId) {
		// 内存里的 job 只作为"刚写进来还没落盘"的补充;磁盘快照是准的
		const job = this.batchJobs.get(projectId);
		if (job) return { ...job };
		// 插件重载后内存任务没了,但磁盘上还留着上次的进度:
		// 报"已中断"而不是"空闲",免得以为没跑过。
		const project = this.store.resolveProject(projectId);
		const snapshot = this.#readBatchSnapshot(project);
		if (!snapshot || typeof snapshot.status !== "string") return { status: "idle", total: 0, index: 0, results: [] };
		if (snapshot.status === "running") return { ...snapshot, status: "interrupted" };
		return { ...snapshot };
	}

	#writeBatchSnapshot(project, job) {
		try {
			const file = this.batchStatePath(project);
			const previous = this.#readBatchSnapshot(project) ?? {};
			const snapshot = {
				...previous,
				status: job.status,
				index: job.index,
				total: job.total,
				current: job.current,
				results: job.results,
				targets: job.targets ?? [],
				grade: job.grade ?? null,
				seed: job.seed ?? null,
				startedAt: job.startedAt,
				finishedAt: job.finishedAt ?? null,
				at: new Date().toISOString(),
			};
			fs.writeFileSync(file, `${JSON.stringify(snapshot)}\n`);
		} catch {
			/* 写不进去也不影响本次运行 */
		}
	}

	#readBatchSnapshot(project) {
		try {
			const state = JSON.parse(fs.readFileSync(this.batchStatePath(project), "utf8"));
			if (!state || typeof state !== "object") return null;
			return state;
		} catch {
			return null;
		}
	}

	/** 中断后接着跑:只补完快照里还没出结果的分镜。 */
	async resumeBatch(projectId) {
		const project = this.store.resolveProject(projectId);
		const snapshot = this.readBatchSnapshot(project) ?? this.#readBatchSnapshot(project);
		const targets = Array.isArray(snapshot?.targets) ? snapshot.targets : [];
		if (targets.length === 0) throw new ServiceError("no-plan", "没有可继续的批量任务");
		const done = new Set((snapshot.results ?? []).map((item) => item.shot));
		// 批量被打断时,可能已经有一镜在 ComfyUI 里跑完了:这种也算做完,不要重复渲染
		const startedAt = Number(snapshot.startedAt) || 0;
		for (const shotId of targets) {
			if (done.has(shotId)) continue;
			const finished = this.store
				.listRenders(project, shotId)
				.some((record) => record.file && Date.parse(record.completedAt ?? "") >= startedAt);
			if (finished) done.add(shotId);
		}
		const remaining = targets.filter((shotId) => !done.has(shotId));
		if (remaining.length === 0) return { status: "done", total: 0, remaining: 0 };
		const started = this.renderBatch(projectId, {
			from: remaining[0],
			to: remaining[remaining.length - 1],
			grade: snapshot.grade ?? undefined,
			seed: snapshot.seed ?? undefined,
		});
		return { ...started, remaining: remaining.length };
	}

	/** 读磁盘上的批量快照(界面展示用)。 */
	readBatchSnapshot(project) {
		return this.#readBatchSnapshot(project);
	}

	/**
	 * 对账(唯一真源=磁盘记录 + ComfyUI 队列):
	 *   队列里还在 → 记录标 queued/running,分镜标 rendering;
	 *   队列里没了但历史有产物 → 收进来标 done;
	 *   两边都没有 → 判为 cancelled,分镜回退。
	 * 只读一次队列,所有判断以它为准,避免"内存/磁盘/界面三份状态"打架。
	 */
	async reconcile(projectId) {
		const project = this.store.resolveProject(projectId);
		let queue = null;
		for (let attempt = 0; attempt < 2 && queue === null; attempt += 1) {
			try {
				queue = await this.comfy.queue();
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
		}
		if (queue === null) return { changed: 0, details: [], offline: true };
		const running = new Set((queue.queue_running ?? []).map((row) => row[1]));
		const pending = new Set((queue.queue_pending ?? []).map((row) => row[1]));
		let changed = 0;
		const details = [];
		for (const shot of this.store.listShots(project)) {
			const records = this.store.listRenders(project, shot.id);
			let alive = false;
			for (const record of records) {
				if (record.file || !record.prompt_id) continue;
				if (record.status !== "queued" && record.status !== "running") continue;
				if (running.has(record.prompt_id) || pending.has(record.prompt_id)) {
					alive = true;
					const next = running.has(record.prompt_id) ? "running" : "queued";
					if (record.status !== next) {
						this.store.saveRender(project, shot.id, { ...record, status: next });
						changed += 1;
					}
					continue;
				}
				// 不在队列里:历史有产物就收,否则判死
				const entry = await this.comfy.history(record.prompt_id).catch(() => null);
				if (entry?.outputs) {
					try {
						await this.#finalizeRender(project, shot, { ...record, status: "running" }, entry);
						changed += 1;
						details.push({ shot: shot.id, render: record.render_id, action: "finalized" });
					} catch (error) {
						this.store.saveRender(project, shot.id, { ...record, status: "failed", error: String(error?.message ?? error) });
						changed += 1;
						details.push({ shot: shot.id, render: record.render_id, action: "failed", error: String(error?.message ?? error) });
					}
				} else {
					this.store.saveRender(project, shot.id, { ...record, status: "cancelled", error: "任务已从 ComfyUI 消失" });
					changed += 1;
					details.push({ shot: shot.id, render: record.render_id, action: "cancelled" });
				}
			}
			// 分镜状态跟着记录走
			const fresh = this.store.listRenders(project, shot.id);
			const hasAlive = fresh.some((record) => !record.file && (record.status === "queued" || record.status === "running"));
			if (hasAlive && shot.state !== "rendering") {
				this.store.upsertShot(project, { id: shot.id, state: "rendering" });
				changed += 1;
			} else if (!hasAlive && shot.state === "rendering") {
				const done = fresh.filter((record) => record.file).sort((a, b) => String(b.completedAt ?? "").localeCompare(String(a.completedAt ?? "")))[0];
				if (done) this.store.setActiveRender(project, shot.id, done.render_id, "rendered");
				else this.store.setActiveRender(project, shot.id, null, "draft");
				changed += 1;
				details.push({ shot: shot.id, action: done ? "restored" : "reset" });
			}
		}
		if (changed > 0) {
			try {
				await this.#commit(projectId, `sync: 对账 ${changed} 处状态`, "system");
			} catch {
				/* 提交失败不影响状态 */
			}
		}
		return { changed, details, offline: false };
	}

	/** 当前真正在跑的渲染(单镜或批量里的那一镜)。界面靠它恢复"正在生成"的状态。 */
	async activeRenders(projectId) {
		await this.reconcile(projectId).catch(() => {});
		const project = this.store.resolveProject(projectId);
		let queue = null;
		for (let attempt = 0; attempt < 2 && queue === null; attempt += 1) {
			try {
				queue = await this.comfy.queue();
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
		}
		const running = new Set((queue?.queue_running ?? []).map((row) => row[1]));
		const pending = (queue?.queue_pending ?? []).map((row) => row[1]);
		const out = [];
		for (const shot of this.store.listShots(project)) {
			for (const record of this.store.listRenders(project, shot.id)) {
				if (record.file || !record.prompt_id) continue;
				if (record.status !== "queued" && record.status !== "running") continue;
				const isRunning = running.has(record.prompt_id);
				const pendingIndex = pending.indexOf(record.prompt_id);
				if (queue !== null && !isRunning && pendingIndex < 0) continue; // 队列里没有 → 僵尸
				out.push({
					shotId: shot.id,
					renderId: record.render_id,
					startedAt: record.at ?? null,
					state: isRunning ? "running" : "pending",
					queuePos: isRunning ? 0 : pendingIndex + 1,
					grade: record.params?.grade ?? null,
				});
			}
		}
		return out;
	}

	/** 停止批量:立刻中断当前这一镜,并让循环不再继续。 */
	async cancelBatch(projectId) {
		const job = this.batchJobs.get(projectId);
		if (!job) {
			// 内存里没有这个批量(比如插件重载过),仍然把取消标记写到磁盘,
			// 让可能还活着的旧循环在下一镜之前停下来
			const project = this.store.resolveProject(projectId);
			this.#writeBatchCancel(project);
			return { status: "cancel-requested" };
		}
		job.cancel = true;
		this.#writeBatchCancel(this.store.resolveProject(projectId));
		let stopped = null;
		if (job.current) {
			const project = this.store.resolveProject(projectId);
			const pending = this.store
				.listRenders(project, job.current)
				.filter((record) => !record.file && record.prompt_id && (record.status === "queued" || record.status === "running"));
			for (const record of pending) {
				await this.comfy.cancel(record.prompt_id).catch(() => {});
				this.store.saveRender(project, job.current, { ...record, status: "cancelled", error: "用户取消" });
				this.store.setActiveRender(project, job.current, null, "draft");
				// 内存里的任务状态也要一起更新,否则批量循环会一直等它
				const running = this.jobs.get(record.render_id);
				if (running) {
					running.status = "cancelled";
					running.message = "用户取消";
				}
				stopped = record.prompt_id;
			}
		}
		return { status: "cancelled", stopped };
	}

	/** 取消单镜渲染(不动批量循环)。 */
	async cancelRender(renderId) {
		const job = this.jobs.get(renderId);
		const promptId = job?.promptId ?? null;
		if (!promptId) return { status: "unknown", renderId };
		await this.comfy.cancel(promptId).catch(() => {});
		if (job) {
			job.status = "cancelled";
			job.message = "用户取消";
		}
		// 记录与分镜状态一起回退
		for (const project of this.store.listProjects()) {
			const full = this.store.resolveProject(project.id);
			for (const shot of this.store.listShots(full)) {
				const record = this.store.listRenders(full, shot.id).find((item) => item.render_id === renderId);
				if (!record) continue;
				this.store.saveRender(full, shot.id, { ...record, status: "cancelled", error: "用户取消" });
				this.store.setActiveRender(full, shot.id, null, "draft");
				await this.#commit(project.id, `render: ${shot.id} 取消`, "user");
				return { status: "cancelled", renderId, shotId: shot.id };
			}
		}
		return { status: "cancelled", renderId };
	}

	/** 找一条渲染记录(promptId → 项目/分镜)。 */
	/** 某一版渲染提交给 ComfyUI 的最终请求(老版本没有这个文件)。 */
	getRenderRequest(renderId) {
		const found = this.findRender(renderId);
		if (!found) throw new ServiceError("not-found", `渲染 ${renderId} 不存在`);
		const request = this.store.readRenderRequest(found.project, found.shot.id, renderId);
		if (!request) {
			return {
				renderId,
				shotId: found.shot.id,
				shotLabel: found.shot.label ?? "",
				available: false,
				reason: "这一版是旧版本,当时没有保存请求体",
				prompt: found.record.prompt ?? null,
				seed: found.record.seed ?? null,
				params: found.record.params ?? {},
				inputs: found.record.inputs ?? {},
			};
		}
		return { ...request, available: true, shotLabel: found.shot.label ?? "" };
	}

	findRender(renderId) {
		for (const project of this.store.listProjects()) {
			const full = this.store.resolveProject(project.id);
			for (const shot of this.store.listShots(full)) {
				const record = this.store.listRenders(full, shot.id).find((item) => item.render_id === renderId);
				if (record) return { project: full, shot, record };
			}
		}
		return null;
	}

	/** 状态以磁盘记录为准;内存任务只用来补队列位置。 */
	renderStatus(renderId) {
		const found = this.findRender(renderId);
		if (!found) return { renderId, status: "unknown" };
		const job = this.jobs.get(renderId);
		return {
			renderId,
			status: found.record.status,
			message: found.record.error ?? job?.message,
			promptId: found.record.prompt_id,
			queue: job?.queue ?? null,
			shotId: found.shot.id,
		};
	}

	/** 等一个渲染跑完(测试与工具用;不要给 UI 用)。 */
	async waitRender(renderId, timeoutMs = 30 * 60 * 1000) {
		const started = Date.now();
		let ticks = 0;
		for (;;) {
			const status = this.renderStatus(renderId);
			if (status.status === "done" || status.status === "failed" || status.status === "cancelled") return status;
			if (Date.now() - started > timeoutMs) return { renderId, status: "timeout" };
			// 每 10 个 tick 对一次账:真正跑完了/被中断了,这里都能及时反映
			ticks += 1;
			if (ticks % 10 === 0 && status.shotId) {
				const found = this.findRender(renderId);
				if (found) await this.reconcile(found.project.id).catch(() => {});
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}

	/**
	 * 超分:把一个已完成的渲染放大成高清版本(独立记录,不覆盖原片)。
	 * engine=ai 用 ComfyUI 的 4x-UltraSharp;engine=lanczos 用 ffmpeg(快,但只是插值)。
	 */
	async upscaleShot(projectId, { shotId, renderId, factor = 2, engine = "ai" } = {}) {
		const project = this.store.resolveProject(projectId);
		const shot = this.store.getShot(project, shotId);
		const records = this.store.listRenders(project, shotId);
		// 默认版本可能指向一个已经被删掉的记录,这里要能回落到"最新的有文件的版本"
		const withFile = records.filter((item) => item.file && fs.existsSync(path.join(project.dir, item.file)));
		const base = renderId
			? records.find((item) => item.render_id === renderId)
			: records.find((item) => item.render_id === shot.active_render) ?? withFile.sort((a, b) => String(b.completedAt ?? "").localeCompare(String(a.completedAt ?? "")))[0];
		if (!base?.file) throw new ServiceError("no-render", "找不到可超分的成品");
		const srcAbs = path.join(project.dir, base.file);
		if (!fs.existsSync(srcAbs)) throw new ServiceError("no-file", "成品文件不存在");
		const info = await probe(srcAbs).catch(() => null);
		const targetW = Math.round((info?.width ?? base.width ?? 864) * factor / 2) * 2;
		const targetH = Math.round((info?.height ?? base.height ?? 480) * factor / 2) * 2;
		const seed = parseInt(base.render_id.slice(2), 16) || 0;
		const hdId = `r-${(((seed ^ 0x9999) >>> 0) % 0xffffffff).toString(16).padStart(8, "0")}`;
		const rel = path.join("renders", shotId, `${hdId}.mp4`);
		const outAbs = path.join(project.dir, rel);
		fs.mkdirSync(path.dirname(outAbs), { recursive: true });

		if (engine === "lanczos") {
			await run("ffmpeg", ["-y", "-i", srcAbs, "-vf", `scale=${targetW}:${targetH}:flags=lanczos,unsharp=5:5:0.4:5:5:0`, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", outAbs]);
		} else {
			// 上传原片 → 4x 超分 → 缩放到目标尺寸 → 合成带音轨的 mp4
			const uploaded = await this.comfy.uploadImage(fs.readFileSync(srcAbs), { filename: `hd-${path.basename(srcAbs)}`, subfolder: "dsh-hd" });
			const graph = {
				"1": { class_type: "VHS_LoadVideo", inputs: { video: `${uploaded.subfolder ?? ""}/${uploaded.name}`.replace(/^\//, ""), force_rate: 24, custom_width: 0, custom_height: 0, frame_load_cap: 0, skip_first_frames: 0, select_every_nth: 1, format: "None" } },
				"2": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-UltraSharp.pth" } },
				"3": { class_type: "ImageUpscaleWithModel", inputs: { upscale_model: ["2", 0], image: ["1", 0] } },
				"4": { class_type: "ImageScale", inputs: { image: ["3", 0], upscale_method: "lanczos", width: targetW, height: targetH, crop: "disabled" } },
				"5": { class_type: "VHS_VideoCombine", inputs: { images: ["4", 0], audio: ["1", 2], frame_rate: 24, loop_count: 0, filename_prefix: "vf-hd", format: "video/h264-mp4", pingpong: false, save_output: true } },
			};
			const submitted = await this.comfy.submit(graph);
			const entry = await this.comfy.waitFor(submitted.promptId, { timeoutMs: 3 * 60 * 60 * 1000 });
			const files = collectOutputs(entry);
			const video = files.find((item) => item.kind === "video") ?? files[0];
			if (!video) throw new ServiceError("no-output", "超分没有输出");
			fs.writeFileSync(outAbs, await this.comfy.download(video));
		}
		const hdInfo = await probe(outAbs).catch(() => null);
		const record = {
			...base,
			render_id: hdId,
			file: rel,
			status: "done",
			prompt_id: null,
			width: hdInfo?.width ?? targetW,
			height: hdInfo?.height ?? targetH,
			bytes: fs.statSync(outAbs).size,
			sha256: sha256File(outAbs),
			completedAt: new Date().toISOString(),
			at: new Date().toISOString(),
			upscaled: { from: base.render_id, factor, engine },
			note: `超分自 ${base.render_id}(${factor}×,${engine})`,
		};
		this.store.saveRender(project, shotId, record);
		const fresh = this.store.resolveProject(projectId);
		this.store.setActiveRender(fresh, shotId, hdId, "rendered");
		return { renderId: hdId, file: rel, width: record.width, height: record.height };
	}

	/** 把一次已完成的 ComfyUI 结果落进项目(下载、校验、写记录、设 active)。 */
	async #finalizeRender(project, shot, record, entry) {
		const files = collectOutputs(entry);
		const video = files.find((item) => item.kind === "video") ?? files[0];
		if (!video) throw new ServiceError("no-output", "渲染完成但没有输出文件");
		const buffer = await this.comfy.download(video);
		const ext = path.extname(video.filename) || ".mp4";
		const rel = path.join("renders", shot.id, `${record.render_id}${ext}`);
		const abs = path.join(project.dir, rel);
		fs.mkdirSync(path.dirname(abs), { recursive: true });
		fs.writeFileSync(abs, buffer);
		const info = await probe(abs).catch(() => null);
		const next = {
			...record,
			status: "done",
			file: rel,
			sha256: sha256File(abs),
			bytes: fs.statSync(abs).size,
			duration: info?.duration ?? null,
			width: info?.width ?? null,
			height: info?.height ?? null,
			completedAt: new Date().toISOString(),
			...(record.error ? { error: undefined } : {}),
		};
		this.store.saveRender(project, shot.id, next);
		const fresh = this.store.resolveProject(project.id);
		this.store.setActiveRender(fresh, shot.id, record.render_id, "rendered");
		// 高清档:渲染完再超分一次,产出独立版本并设为默认(失败不影响原片)
		const upscale = record.params?.upscale;
		if (upscale) {
			const { factor = 2, engine = "lanczos" } = upscale;
			void this.upscaleShot(project.id, { shotId: shot.id, renderId: record.render_id, factor, engine }).catch((error) => {
				this.logger?.warn?.(`超分失败 ${shot.id}: ${error?.message ?? error}`);
			});
		}
		return { file: rel, duration: info?.duration ?? null };
	}

	/**
	 * 找回"任务已完成但我们早以为它失败"的渲染:
	 * 对没有文件的记录回查 ComfyUI history,拿到产物就补收进来。
	 */
	/**
	 * 自愈:把卡在"生成中"但实际没有任务在跑的分镜放回合理状态。
	 * 典型场景是插件重载打断了批量,记录已取消,但分镜状态还停在 rendering。
	 */
	async healStuckShots(projectId) {
		const project = this.store.resolveProject(projectId);
		const stuck = this.store.listShots(project).filter((shot) => shot.state === "rendering");
		const fixed = [];
		let live = null;
		for (let attempt = 0; attempt < 3 && live === null; attempt += 1) {
			try {
				live = await this.comfy.queue();
			} catch {
				await new Promise((resolve) => setTimeout(resolve, 400));
			}
		}
		const inQueue = (promptId) => {
			if (!promptId || !live) return false;
			const rows = [...(live.queue_running ?? []), ...(live.queue_pending ?? [])];
			return rows.some((row) => row[1] === promptId);
		};
		for (const shot of stuck) {
			const records = this.store.listRenders(project, shot.id);
			// "在跑"要看 ComfyUI 队列里是否真的有它,否则就是重载留下的僵尸记录
			const alive = records.some((record) => {
				if (record.status !== "queued" && record.status !== "running") return false;
				// 拿得到队列就以队列为准;拿不到时只放过最近 10 分钟内的,其余按僵尸处理
				if (live !== null) return inQueue(record.prompt_id);
				const at = Date.parse(record.at ?? record.completedAt ?? "") || 0;
				return Date.now() - at < 10 * 60 * 1000;
			});
			if (alive) continue;
			const done = records.filter((record) => record.file).sort((a, b) => String(b.completedAt ?? "").localeCompare(String(a.completedAt ?? "")))[0];
			if (done) {
				this.store.setActiveRender(project, shot.id, done.render_id, "rendered");
				fixed.push({ shot: shot.id, state: "rendered", render: done.render_id });
			} else {
				this.store.upsertShot(project, { id: shot.id, state: "draft" });
				this.store.setActiveRender(project, shot.id, null, "draft");
				fixed.push({ shot: shot.id, state: "draft" });
			}
		}
		if (fixed.length > 0) await this.#commit(projectId, `repair: 修正 ${fixed.length} 个卡住的分镜`, "system");
		return { fixed };
	}

	async recoverRenders(projectId, { shotId } = {}) {
		const project = this.store.resolveProject(projectId);
		const shots = shotId ? [this.store.getShot(project, shotId)] : this.store.listShots(project);
		let checked = 0;
		let recovered = 0;
		const details = [];
		for (const shot of shots) {
			for (const record of this.store.listRenders(project, shot.id)) {
				if (record.file || !record.prompt_id) continue;
				checked += 1;
				const entry = await this.comfy.history(record.prompt_id).catch(() => null);
				if (!entry?.outputs) continue;
				try {
					const result = await this.#finalizeRender(project, shot, record, entry);
					recovered += 1;
					details.push({ shot: shot.id, render: record.render_id, file: result.file });
				} catch (error) {
					details.push({ shot: shot.id, render: record.render_id, error: String(error?.message ?? error) });
				}
			}
		}
		if (recovered > 0) await this.#commit(project.id, `render: 补收 ${recovered} 条已完成的渲染`, "system");
		return { checked, recovered, details };
	}

	#startJob({ project, shot, recipe, renderId, promptId, record, author }) {
		const job = { renderId, promptId, status: "running", message: "", queue: null };
		this.jobs.set(renderId, job);
		const run = async () => {
			const entry = await this.comfy.waitFor(promptId, {
				intervalMs: this.pollIntervalMs,
				timeoutMs: this.renderTimeoutMs,
				onTick: (tick) => {
					job.queue = tick.queue;
					if (tick.queue?.position) job.message = `排队第 ${tick.queue.position} 位`;
				},
			});
			const result = await this.#finalizeRender(project, shot, record, entry);
			job.status = "done";
			job.file = result.file;
			job.duration = result.duration;
			await this.#commit(project.id, `render: ${shot.id} → ${renderId}`, author);
		};
		run().catch(async (error) => {
			job.status = "failed";
			job.message = String(error?.message ?? error);
			this.logger?.warn?.(`[video-factory] render ${renderId} failed: ${String(error?.stack ?? error)}`);
			try {
				const fresh = this.store.resolveProject(project.id);
				const latest = this.store.listRenders(fresh, shot.id).find((item) => item.render_id === renderId);
				if (latest?.status === "cancelled") return;
				this.store.saveRender(fresh, shot.id, { ...record, status: "failed", error: job.message });
				this.store.setActiveRender(fresh, shot.id, null, "draft");
			} catch {
				/* 记录失败不影响任务状态 */
			}
		});
	}

	/** 把分镜 + recipe + 素材解析成映射值。 */
	async #buildValues(project, shot, recipe, { seed, grade } = {}) {
		const gradeName = grade ?? project.grade ?? "draft";
		const overrides = { ...(recipe.grades?.[gradeName] ?? {}) };
		const params = { ...(shot.params ?? {}), ...overrides };
		if (seed !== undefined) params.seed = Number(seed);
		const values = {
			// 有英文定稿就提交英文,否则回落中文
			prompt: shot.prompt?.positiveEn || shot.prompt?.positive || shot.beat || "",
			negative: shot.prompt?.negative ?? "",
			seed: params.seed ?? Math.floor(Math.random() * 2 ** 31),
			width: params.width,
			height: params.height,
			frames: params.frames,
			fps: params.fps ?? 24,
			duration: shot.shot?.duration,
			steps: params.steps,
			megapixels: params.megapixels,
			__inputs: {},
		};
		// 多个参考图槽位:shot.refs[i] → ref{i+1} → recipe.params.ref{i+1}
		const slots = countRefSlots(recipe);
		const resolvedRefs = this.#resolveRefsForRender(project, shot);
		let usedRefs = 0;
		for (let index = 0; index < slots; index += 1) {
			const assetId = resolvedRefs[index];
			if (!assetId) continue;
			const rel = this.store.readManifest(project)[assetId]?.path;
			if (!rel) continue;
			const absFile = path.join(project.dir, rel);
			const uploaded = await this.comfy.uploadImage(fs.readFileSync(absFile), {
				filename: path.basename(absFile),
				subfolder: "dsh-video-factory",
			});
			values[`ref${index + 1}`] = uploadedPath(uploaded) ?? path.basename(absFile);
			values.__inputs[`ref${index + 1}`] = rel;
			usedRefs = index + 1;
		}
		values.__usedRefs = usedRefs;

		// 音色参考:出场角色里有音色样本的,最多 3 段
		// 只给这一镜"真的说话"的角色挂音色,免得给不说话的角色乱定音色
		// 说话人从 dialogue 数组和内联台词里一起找:台词内联后 dialogue 常常是空的,
		// 只看 dialogue 会让"有音色却从没被用上"
		const voiceEntities = this.#voiceEntities(project, shot, this.#bindingsFor(project, shot));
		const voiceBindings = [];
		for (const [index, entity] of voiceEntities.entries()) {
			// 系列项目的音色样本存在系列库里,不能只按项目目录解析
			let abs = path.join(project.dir, entity.voice);
			if (!fs.existsSync(abs)) {
				const name = path.basename(entity.voice);
				const kinds = entity.kind ? [entity.kind] : ["cast", "locs", "props", "style"];
				for (const kind of kinds) {
					const candidate = path.join(this.store.assetDir(project, kind, entity.id), name);
					if (fs.existsSync(candidate)) {
						abs = candidate;
						break;
					}
				}
			}
			if (!fs.existsSync(abs)) continue;
			// 文件名必须带实体 id:每个角色的样本都叫 voice.wav,同名上传会互相覆盖,
			// 结果所有角色都用了同一个人的声音
			const uploaded = await this.comfy.uploadImage(fs.readFileSync(abs), {
				filename: `${entity.id}-voice${path.extname(abs) || ".wav"}`,
				subfolder: "dsh-video-factory",
			});
			values[`audio${index + 1}`] = uploadedPath(uploaded) ?? path.basename(abs);
			values.__inputs[`audio${index + 1}`] = entity.voice;
			voiceBindings.push({ index: index + 1, label: entity.label || entity.id });
		}
		values.__voices = voiceBindings;
		if (Array.isArray(recipe.needs) && recipe.needs.includes("firstFrame")) {
			const rel = resolveReferenceImage(this.store, project, shot);
			if (rel) {
				const abs = path.join(project.dir, rel);
				const uploaded = await this.comfy.uploadImage(fs.readFileSync(abs), {
					filename: path.basename(abs),
					subfolder: "dsh-video-factory",
				});
				values.firstFrame = uploadedPath(uploaded) ?? path.basename(abs);
				values.__inputs.firstFrame = rel;
			}
		}
		for (const entity of this.store.listEntities(project)) {
			if (shot.cast?.includes(entity.id) || shot.loc === entity.id) {
				if (entity.canonical) values.__inputs[entity.id] = entity.canonical;
			}
		}
		return values;
	}

	/* ───────────────────────────── 导出 ───────────────────────────── */

	/** 把所有分镜的出点清空,改用完整片段(旧的剪辑列表可能被计划时长截短过)。 */
	async useFullClips(projectId, { edit = "ep01" } = {}) {
		const project = this.store.resolveProject(projectId);
		const list = this.store.getEdit(project, edit);
		const items = list.items.map((item) => ({ ...item, in: 0, out: null }));
		this.store.saveEdit(project, { ...list, items });
		await this.#commit(projectId, `edit: ${items.length} 段改用完整片段`, "user");
		return { total: items.length };
	}

	async exportFilm(projectId, { edit = "ep01", out, width, height, fps } = {}) {
		const project = this.store.resolveProject(projectId);
		const list = this.store.getEdit(project, edit);
		if (list.items.length === 0) throw new ServiceError("empty", "剪辑列表为空");
		const clips = list.items.map((item) => {
			const renders = this.store.listRenders(project, item.shot);
			const withFile = renders.filter((record) => record.file);
			const latest = [...withFile].sort((a, b) => String(b.completedAt ?? b.at ?? "").localeCompare(String(a.completedAt ?? a.at ?? "")))[0];
			// 指定的 render 或 active_render 可能指向一条失败的记录:能播的才算数
			const preferred = item.render
				? renders.find((r) => r.render_id === item.render && r.file)
				: renders.find((r) => r.render_id === this.store.getShot(project, item.shot).active_render && r.file);
			const record = preferred ?? latest;
			if (!record?.file) throw new ServiceError("no-render", `分镜 ${item.shot} 还没有可用的渲染`);
			return {
				file: path.join(project.dir, record.file),
				start: item.in ?? 0,
				end: item.out ?? null,
				width: record.width ?? null,
				height: record.height ?? null,
			};
		});
		const target = out ?? path.join(project.dir, "exports", `${edit}.mp4`);
		// 默认用"素材里最高的分辨率"合成,不做无意义的放大;显式给了宽高才听调用方的
		const sourceWidth = Math.max(0, ...clips.map((clip) => Number(clip.width) || 0));
		const sourceHeight = Math.max(0, ...clips.map((clip) => Number(clip.height) || 0));
		const even = (value) => Math.max(2, Math.round(value / 2) * 2);
		const [w, h] =
			width || height
				? aspectToSize(project.aspect, width, height)
				: sourceWidth > 0 && sourceHeight > 0
					? [even(sourceWidth), even(sourceHeight)]
					: aspectToSize(project.aspect, width, height);
		const result = await concatSegments({
			clips,
			out: target,
			width: w,
			height: h,
			fps: Number(fps) || 24,
		});
		// 元数据落在成片旁边:重进界面时靠它把分辨率和来源找回来
		const info = {
			edit,
			file: path.basename(target),
			width: w,
			height: h,
			fps: Number(fps) || 24,
			clips: clips.length,
			at: new Date().toISOString(),
		};
		try {
			const sidecar = path.join(path.dirname(target), `${path.basename(target, path.extname(target))}.json`);
			fs.writeFileSync(sidecar, `${JSON.stringify(info, null, 2)}\n`);
		} catch {
			/* 元数据写不进去不影响成片本身 */
		}
		await this.#commit(projectId, `export: ${path.basename(target)}(${clips.length} 段)`, "user");
		// 带上实际输出尺寸,界面才能标分辨率
		return { ...result, width: w, height: h, file: path.relative(project.dir, target) };
	}

	/**
	 * 成片目录里的导出文件,新的在前。
	 * 之前界面只在"刚点完导出"那一刻记得成片,重新进项目就丢了——这里以磁盘为准。
	 */
	listExports(project) {
		const dir = path.join(project.dir, "exports");
		let entries = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return [];
		}
		const out = [];
		for (const entry of entries) {
			if (!entry.isFile() || !/\.(mp4|webm)$/i.test(entry.name)) continue;
			const abs = path.join(dir, entry.name);
			let stat;
			try {
				stat = fs.statSync(abs);
			} catch {
				continue;
			}
			const base = entry.name.replace(/\.(mp4|webm)$/i, "");
			let meta = {};
			try {
				meta = JSON.parse(fs.readFileSync(path.join(dir, `${base}.json`), "utf8")) ?? {};
			} catch {
				meta = {};
			}
			out.push({
				file: path.relative(project.dir, abs),
				name: entry.name,
				base,
				bytes: stat.size,
				completedAt: stat.mtime.toISOString(),
				width: Number(meta.width) || null,
				height: Number(meta.height) || null,
				clips: Number(meta.clips) || null,
			});
		}
		return out.sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)));
	}

	/* ───────────────────────────── 内部 ───────────────────────────── */

	async #commit(projectId, message, author) {
		if (!this.gitEnabled) return { ok: true, committed: false };
		try {
			const project = this.store.resolveProject(projectId);
			await ensureRepo(project.dir);
			const result = await commit(project.dir, message, { author });
			if (!result.ok) this.logger?.warn?.(`[video-factory] git commit 失败: ${result.error}`);
			return result;
		} catch (error) {
			this.logger?.warn?.(`[video-factory] git 不可用: ${String(error?.message ?? error)}`);
			return { ok: false, error: String(error?.message ?? error) };
		}
	}
}

/**
 * 提交前把没用到的参考图槽位整段摘掉:
 * 删除对应的 LoadImage 节点,以及所有指向它的输入连线。
 * 不裁的话,工作流里那些节点的默认图会被当成参考图混进去。
 */
/** 摘掉没用到的音色槽位(空 LoadAudio 会让 ComfyUI 校验失败)。 */

/** 选一条"能播"的渲染记录:指定版本 > 默认版本 > 最新的有文件的一条。 */
export function pickPlayableRender(renders = [], preferredId, activeId) {
	const playable = renders.filter((record) => record && record.file);
	const byId = (id) => (id ? playable.find((record) => record.render_id === id) : null);
	return byId(preferredId) ?? byId(activeId) ?? playable[0] ?? null;
}

export function pruneUnusedAudioSlots(graph, recipe, usedAudios) {
	const keep = Math.max(0, Math.min(3, Number(usedAudios) || 0));
	const doomed = new Set();
	// 1) recipe 里登记过的音频槽位
	for (let index = keep; index < 3; index += 1) {
		const target = recipe?.params?.[`audio${index + 1}`];
		if (target) doomed.add(String(target).split(".")[0]);
	}
	// 2) 没登记也要认:直接接在 ref_audios.ref_audio_N 上的节点,按序号摘
	for (const node of Object.values(graph)) {
		if (!node?.inputs) continue;
		for (const [key, value] of Object.entries(node.inputs)) {
			const match = /^ref_audios\.ref_audio_(\d+)$/.exec(key);
			if (!match || !Array.isArray(value)) continue;
			if (Number(match[1]) >= keep) doomed.add(String(value[0]));
		}
	}
	// 3) 兜底:任何 audio 为空的 LoadAudio 都会让 ComfyUI 去读 input 目录
	//    (av.error.IsADirectoryError: input),不能留在图里
	for (const [nodeId, node] of Object.entries(graph)) {
		if (node?.class_type !== "LoadAudio") continue;
		const value = String(node?.inputs?.audio ?? "").trim();
		if (value === "") doomed.add(String(nodeId));
	}
	let removed = 0;
	for (const nodeId of doomed) {
		if (!graph[nodeId]) continue;
		delete graph[nodeId];
		removed += 1;
	}
	// 被删节点的连线要一起断,否则节点校验会因为悬空引用失败
	for (const node of Object.values(graph)) {
		if (!node?.inputs) continue;
		for (const key of Object.keys(node.inputs)) {
			if (!key.startsWith("ref_audios.")) continue;
			const value = node.inputs[key];
			if (Array.isArray(value) && doomed.has(String(value[0]))) delete node.inputs[key];
		}
	}
	return { removed };
}

export function pruneUnusedRefSlots(graph, recipe, usedRefs) {
	const slots = countRefSlots(recipe);
	if (slots === 0) return { removed: 0 };
	const keep = Math.max(0, Math.min(slots, Number(usedRefs) || 0));
	// 别的槽位也在用的节点不能删(比如同一张图既当首帧又当参考)
	const protectedNodes = new Set();
	for (const key of ["firstFrame", "lastFrame"]) {
		const target = recipe?.params?.[key];
		if (target) protectedNodes.add(String(target).split(".")[0]);
	}
	let removed = 0;
	for (let index = keep; index < slots; index += 1) {
		const target = recipe?.params?.[`ref${index + 1}`];
		if (!target) continue;
		const nodeId = String(target).split(".")[0];
		if (!graph[nodeId] || protectedNodes.has(nodeId)) continue;
		delete graph[nodeId];
		removed += 1;
		for (const node of Object.values(graph)) {
			for (const [key, value] of Object.entries(node.inputs ?? {})) {
				if (Array.isArray(value) && String(value[0]) === nodeId) delete node.inputs[key];
			}
		}
	}
	return { removed };
}

/**
 * 项目级注入怎么落到提交内容上。
 * 英文定稿配英文禁令(Avoid: …),中文提示词配中文(避免:…),避免一句英文里跟一行中文。
 */
export function injectionText({ inject = {}, english = false, hasNegativeInput = false } = {}) {
	const positive = String(inject?.positive ?? "").trim();
	const negative = String(inject?.negative ?? "").trim();
	if (negative === "") return { append: positive, negative: "" };
	// 工作流自己接了负面输入,就直接写进负面,不必拼成句子
	if (hasNegativeInput) return { append: positive, negative };
	const line = english ? `Avoid: ${negative}` : `避免:${negative}`;
	return { append: [positive, line].filter(Boolean).join("\n"), negative: "" };
}

/** 提示词指纹:用来判断英文定稿是否还对得上现在的中文。 */
function promptHash(text) {
	return createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 16);
}

function slugOf(value) {
	const cleaned = String(value ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || `recipe-${Math.random().toString(36).slice(2, 8)}`;
}

function publicRecipe(recipe) {
	const { _dir, _file, params, ...rest } = recipe;
	return { ...rest, params };
}

/** recipe.file → API 格式图(允许 {prompt:{...}} 包装)。 */
export function loadGraph(recipe) {
	const base = recipe._dir ?? process.cwd();
	const file = path.isAbsolute(recipe.file) ? recipe.file : path.join(base, recipe.file);
	if (!fs.existsSync(file)) throw new ServiceError("no-workflow", `工作流文件不存在: ${file}`);
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	const graph = raw.prompt ?? raw;
	const keys = Object.keys(graph);
	if (keys.length === 0 || !keys.every((key) => /^\d+$/.test(key))) {
		throw new ServiceError("not-api-format", "工作流不是 API 格式(请先在 ComfyUI 里「导出(API)」)");
	}
	return graph;
}

function resolveReferenceImage(store, project, shot) {
	const entities = store.listEntities(project);
	const pick = (id) => entities.find((entity) => entity.id === id && entity.canonical);
	const manifest = store.readManifest(project);
	const relOf = (assetId) => manifest[assetId]?.path ?? null;
	// 1) 分镜自己指定的首帧;2) 场景基准图;3) 角色基准图
	if (shot.frames?.first && manifest[shot.frames.first]) return manifest[shot.frames.first].path;
	const candidates = [shot.loc, ...(shot.cast ?? [])].map(pick).filter(Boolean);
	for (const entity of candidates) {
		const rel = relOf(entity.canonical);
		if (rel) return rel;
	}
	return null;
}

/** 内部小工具:过滤掉没有落盘文件的记录。 */
function rendersWithFile(renders) {
	return renders.filter((record) => Boolean(record.file));
}

/**
 * /upload/image 返回的 {name, subfolder};LoadImage 的 image 输入要求 "subfolder/name"。
 * 只取 name 会让 ComfyUI 的组合框校验直接 400(value not in list)。
 */
/**
 * 把提示词里的 `@角色名` 换成 `<Picture N>`。
 * 创作时写 @思思 比写 <Picture 1> 直观,提交前统一转义;
 * 没有参考图槽位的 @名字 只去掉 @,保留文字。
 */
export function expandMentions(text, bindings) {
	let out = String(text ?? "").replace(/[＠﹫]/g, "@");
	const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// 长名字优先,避免"小猴"被"猴"先匹配掉
	for (const binding of [...bindings].sort((a, b) => b.label.length - a.label.length)) {
		if (!binding.label) continue;
		out = out.replace(new RegExp(`@\\s*${escapeRegExp(binding.label)}`, "g"), `<Picture ${binding.index}>`);
	}
	out = out.replace(/@([\p{L}\p{N}_-]+)/gu, "$1");
	return out;
}

/**
 * 把"台词"和"同框尺寸"追加到提示词末尾。
 * 台词:音画一体的模型不写清楚就会含糊其辞;群体台词要写明是谁。
 * 尺寸:动物和小孩同框时比例经常崩,给真实身高比什么都管用。
 */
/**
 * 按官方规范检查一条已构建好的提示词(不调用模型,毫秒级)。
 */
/** 模型偶尔包一层 ``` 代码块,去掉它 */
function stripFence(raw) {
	return String(raw ?? "").trim().replace(/^```[a-z]*\n?/i, "").replace(/```\s*$/, "").trim();
}

/** 长文本只回摘要,避免把几千字的英文稿塞回对话 */
function summarize(text) {
	const value = String(text ?? "");
	return value.length > 160 ? `${value.slice(0, 160)}…(共 ${value.length} 字)` : value;
}

/** 模型按约定只输出一行 JSON 时解析成工具调用;不是就返回 null。 */
export function parseToolCall(text) {
	const raw = String(text ?? "").trim().replace(/^```[a-z]*\n?/i, "").replace(/```$/, "").trim();
	if (!raw.startsWith("{")) return null;
	try {
		const value = JSON.parse(raw);
		if (value && typeof value.tool === "string") return { tool: value.tool, args: value.args ?? {} };
	} catch {}
	return null;
}

/** 去掉模型偶尔包上的代码块围栏。 */
function stripToolNoise(text) {
	return String(text ?? "").replace(/```[a-z]*\n?[\s\S]*?```/gi, "").trim();
}

export function checkPrompt(text) {
	const body = String(text ?? "");
	const issues = [];
	const sections = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
	const missing = sections.filter((name) => !new RegExp(`${name}\\s*[:：]`, "m").test(body));
	if (missing.length) issues.push({ level: "error", code: "sections", message: `缺官方段落:${missing.join(", ")}` });
	if (!/\[reference generation/.test(body)) issues.push({ level: "warn", code: "task-type", message: "summary 缺 [reference generation …] 任务类型前缀" });
	const dlg = body.split("\n").filter((line) => line.includes("<d>"));
	if (dlg.length > 0) {
		const at = body.search(/detailed_description\s*[:：]/m);
		const first = body.indexOf("<d>");
		const beforeSections = at >= 0 && first >= 0 && first < at;
		if (beforeSections) issues.push({ level: "error", code: "dialogue-position", message: "<d> 台词出现在 detailed_description 之前" });
	}
	// 说话人编号只看正文:subject_definitions 里的音色定义按音色序号排列,不是发言顺序
	const spoken = (body.split(/detailed_description\s*[:：]/)[1] ?? "").split(/\noverall_soundscape\s*[:：]/)[0];
	const ids = [...spoken.matchAll(/\(S(\d+)\)/g)].map((m) => Number(m[1]));
	if (ids.length > 0) {
		const uniq = [...new Set(ids)];
		if (uniq[0] !== 1) issues.push({ level: "error", code: "speaker-id", message: `说话人应从 S1 起,当前首个是 S${uniq[0]}` });
		if (uniq.some((n, i) => i > 0 && n !== uniq[i - 1] + 1)) issues.push({ level: "error", code: "speaker-gap", message: `说话人编号跳号:${uniq.join(",")}` });
	}
	// 同一个 <Audio N> 可以在定义、retention、台词句里各出现一次,按编号去重再比
	const audioRefs = new Set([...body.matchAll(/<Audio (\d+)>/g)].map((m) => Number(m[1])));
	const audioDefs = new Set();
	for (const line of body.split("\n")) {
		const match = /^\s*<Audio (\d+)>\s*(?:[:：]|is\s[^\n]*?(?:voice|timbre)|是[^\n]*?(?:声音|音色))/.exec(line);
		if (match) audioDefs.add(Number(match[1]));
	}
	const missingDefs = [...audioRefs].filter((index) => !audioDefs.has(index));
	if (missingDefs.length > 0) issues.push({ level: "error", code: "audio-def", message: `<Audio ${missingDefs.join("/")}> 有引用缺定义` });
	if (/严禁朗读|不要朗读|不要念|说完闭嘴/.test(body)) issues.push({ level: "warn", code: "abstract-ban", message: "含抽象禁令,官方建议改成具体动作描述" });
	const words = body.replace(/\s+/g, "").length;
	if (words < 200) issues.push({ level: "warn", code: "too-short", message: `提示词偏短:约 ${words} 字(官方 350–500 英文词)` });
	return issues;
}

/**
 * 按官方全参考模式补上六段骨架。描述本体放进 detailed_description,
 * 参考图/音色各自生成 subject_definitions 与 retention_analysis 行。
 */
export function wrapOfficialSections(text, bindings = [], voices = [], extras = [], { style = "" } = {}) {
	// 正文里的指代用 Subject;Picture 只在定义里说明"外观取自哪张图"
	const raw = String(text ?? "").trim().replace(/<Picture (\d+)>/g, "<Subject $1>");
	if (!raw) return raw;
	if (/^subject_definitions\s*[:：]/m.test(raw)) return raw; // 已经是六段结构,不重复包
	// 官方要求:先用一两句交代整体风格,再进 [Shot 1]
	const styleLine = String(style ?? "").trim().replace(/[。.]+$/, "。");
	const marked = /\[Shot 1\]/.test(raw) ? raw : `[Shot 1] 单镜头,一镜到底,不切镜,不出现第二个场景。\n${raw}`;
	const body = styleLine ? `${styleLine}\n${marked}` : marked;
	// 说话人编号:正文里 <Subject N> … (Sx) 的对应关系,音色定义要跟着用
	const speakerIds = new Map();
	for (const match of body.matchAll(/<(?:Subject|Picture) (\d+)>[^\n]*?\((S\d+)\)/g)) {
		if (!speakerIds.has(Number(match[1]))) speakerIds.set(Number(match[1]), match[2]);
	}
	const spokenLanguage = /\[Chinese\]/.test(body) ? "Chinese" : "";
	const subjects = [
		...bindings.map((b) => `<Subject ${b.index}> is ${b.label}, appearance follows <Picture ${b.index}>.`),
		// 官方示例把音色参考也定义在这里,并带上说话人的 (Sx)
		...voices.map((v) => {
			const sid = v.subject ? speakerIds.get(v.subject) : null;
			const who = v.subject ? `<Subject ${v.subject}>${sid ? ` (${sid})` : ""}` : String(v.label);
			return `<Audio ${v.index}> is the voice-timbre reference for ${who}, containing a spoken${spokenLanguage ? ` ${spokenLanguage}` : ""} vocal layer.`;
		}),
		// 场景/道具没有 Subject,但必须"上户口",否则模型不知道那几张图是什么
	];
	const subjLines = subjects.length > 0 ? subjects.join("\n") : "(none)";
	const retention = [
		...bindings.map((b) => `<Subject ${b.index}> (appears in [Shot 1]): fully_preserved - appearance follows <Picture ${b.index}>; costume, colors and proportions retained.`),
		...voices.map((v) => `<Audio ${v.index}>: reference - provides the vocal timbre for ${v.subject ? `<Subject ${v.subject}>` : "the speaker"} (${v.label}); use the timbre only, never reproduce, quote or continue the reference recording.`),
	];
	const prefix = [
		"subject_definitions:",
		subjLines,
		"summary:",
		`[reference generation${voices.length ? " + audio reference" : ""}] ${bindings.map((b) => b.label).join("、")} 的${voices.length ? "带音色参考的" : ""}单镜头片段。`,
		"retention_analysis:",
		retention.length ? retention.join("\n") : "(none)",
		"detailed_description:",
	].join("\n");
	// 有台词却写「无对白」是自相矛盾:模型会在两句之间塞进没有人声意味的杂音。
	// 有台词时明确"人声只有 <d> 里那几句、两句之间一次自然停顿"。
	const dialogueLines = (body.match(/<d>/g) ?? []).length;
	const soundscape =
		dialogueLines === 0
			? "仅自然环境声,无对白。"
			: dialogueLines === 1
				? "自然声持续垫底(轻风、树叶、脚步),人声只有 <d> 里的那一句台词:按说话人说出,这句话前后各留一次自然停顿,此外没有任何人声、没有旁白。"
				: `自然声持续垫底(轻风、树叶、脚步),人声只有 <d> 里的 ${dialogueLines} 句台词:按说话人顺序说出,${dialogueLines === 2 ? "两句之间" : "每两句之间"}留一次自然停顿,此外没有任何人声、没有旁白。`;
	return `${prefix}\n${body}\noverall_soundscape:\n${soundscape}\nnon_diegetic_music:\nN/A`;
}

/**
 * 存盘提示词里"台词怎么写"的体检。
 * 约定:台词独立成行、行首 @角色-说:台词;渲染态标记(<d>、(S1))不该出现。
 */
export function checkDialogueSource(text) {
	const body = String(text ?? "");
	const issues = [];
	const lines = body.split("\n");
	const spoken = lines.filter((line) => /说\s*[:：]/.test(line));
	const valid = spoken.filter((line) => /^\s*@/.test(line));
	if (/<d>|\(S\d+\)/.test(body)) {
		issues.push({ level: "warn", code: "stored-markup", message: "提示词里存了渲染态标记(<d> / (S1)),建议写成「@角色-说:台词」,系统提交前会自动包" });
	}
	for (const line of spoken) {
		if (!/^\s*@/.test(line)) issues.push({ level: "warn", code: "dialogue-format", message: `台词要以 @角色 开头:「${line.trim().slice(0, 24)}」` });
	}
	const mentions = /台词|对白|对话/.test(body);
	const negated = /无对白|没有台词|不说台词|不要台词|禁止台词/.test(body);
	if (mentions && !negated && valid.length === 0) {
		issues.push({ level: "error", code: "dialogue-missing", message: "正文里提到台词/对白,却没有一行「@角色-说:台词」——模型只能自己编台词" });
	}
	return issues;
}

/** 把已经展开成渲染态的台词行改回人话:@角色-说:台词。 */
export function toHumanDialogue(text) {
	return String(text ?? "")
		.split("\n")
		.map((line) => {
			const match = /^\s*([^\s(（]+)\s*\(S\d+\)\s*(说|问|喊|回答|低声说|大声喊|嘟囔|笑道|嘀咕)\s*[:：]\s*<d>\s*(?:\[[^\]]*\]\s*)?([\s\S]*?)<\/d>\s*$/.exec(line);
			if (!match) return line;
			return `@${match[1]}-${match[2]}:${match[3].trim()}`;
		})
		.join("\n");
}

/**
 * 内联台词自愈:叠层的 <d> 只留最内层,旧的 S 编号按本镜发言顺序重排。
 * 以前一版按项目顺序编号(思思在别处是 S3),又因为重复转义套出两层 <d>,
 * 这些历史数据不能靠人工一条条改。
 */
export function normalizeDialogueLines(text, bindings = []) {
	let body = String(text ?? "");
	for (let i = 0; i < 4 && /<d>[^\n]*<d>/.test(body); i += 1) {
		body = body.replace(/<d>(\s*\[[^\]]*\]\s*)<d>/g, "<d>$1").replace(/<\/d>\s*<\/d>/g, "</d>");
	}
	// 叠层剥完后会剩下 [Chinese][Chinese],只留一个
	body = body.replace(/(<d>)(\[[^\]]*\])(?:\[[^\]]*\])+/g, "$1$2");
	const order = new Map();
	return body
		.split("\n")
		.map((line) => {
			if (!line.includes("<d>")) return line;
			const tag = /<d>([\s\S]*?)<\/d>/.exec(line);
			if (!tag) return line;
			const tail = line.slice(tag.index + tag[0].length);
			const head = line.slice(0, tag.index).replace(/\(S\d+\)/g, " ").replace(/\s{2,}/g, " ").trimEnd();
			const verb = /^(.*?)(说|说道|问|喊|喊道|回答|低声说|大声喊|嘟囔|笑道|嘀咕)\s*[:：]\s*$/.exec(head);
			const who = (verb ? verb[1] : head).trim();
			const said = verb ? verb[2] : "说";
			// 说话人身份取"动词前面最后一个指代",这样「思思停下脚步 <Picture 1>」和「<Picture 1>」是同一个人;
			// 名字和槽位指代要归一到同一个 key,否则同一个人会拿到两个 S 号
			const raw = (/<Picture \d+>|[^\s，。、,.;；:：]+$/.exec(who) ?? [who])[0];
			const pic = /^<Picture (\d+)>$/.exec(raw);
			const key = pic ? bindings.find((binding) => binding.index === Number(pic[1]))?.label ?? raw : raw;
			if (!order.has(key)) order.set(key, order.size + 1);
			// 台词里的语言标签只留一个
			const inner = tag[1].trim();
			const payload = /^\[[^\]]+\]/.test(inner) ? inner : /[\u4e00-\u9fa5]/.test(inner) ? `[Chinese]${inner}` : inner;
			return `${who} (S${order.get(key)}) ${said}:<d>${payload}</d>${tail}`;
		})
		.join("\n");
}

/**
 * 人类可读台词 → 官方格式。
 * 允许写成「@小白 说:再玩一会儿嘛。」,渲染前自动转成
 * `<Picture 2> (S4) 说:<d>[Chinese]再玩一会儿嘛。</d>`
 */
export function expandHumanDialogue(text, entities, bindings = []) {
	const byLabel = new Map((entities ?? []).filter((e) => e?.label).map((e, index) => [e.label, { entity: e, sid: index + 1 }]));
	// 用真实素材名做前缀匹配,避免把「思思停下脚步」这种整串当成名字
	const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length).map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const namePattern = labels.length > 0 ? `(?:${labels.join("|")})` : "(?!)";
	const sidOrder = new Map();
	return normalizeDialogueLines(
		String(text ?? "")
		.split("\n")
		.map((line) => {
			// 已经是官方格式(<d> 在)就不再转一次:二次转义会套出两层 <d>
			if (line.includes("<d>")) return line;
			// 支持三种写法:@名-说:台词 / @名-动作-说:台词 / @名 说:台词
			// 允许台词前面还有动作文字:「思思看了看小白。@思思-说:…」
			const dash = new RegExp(`^(.*?)[@＠﹫]?(${namePattern})\\s*-\\s*(.*?)\\s*[:：]\\s*(.+)$`).exec(line);
			let label; let action; let verb; let utterance; let prefix = "";
			if (dash) {
				label = dash[2];
				utterance = dash[4];
				prefix = dash[1] ?? "";
				const parts = dash[3].split(/\s*-\s*/).map((x) => x.trim()).filter(Boolean);
				const last = parts.pop() ?? "说";
				verb = /(说|问|喊|回答|嘟囔|嘀咕|笑道|道)$/.test(last) ? last : "说";
				action = last === verb ? parts.join(" ") : [...parts, last].join(" ");
			} else {
				const match = new RegExp(`^\\s*[@＠﹫]?(${namePattern})([^:：]*?)(说|说道|问|喊道|喊|回答)[:：]\\s*(.+)$`).exec(line);
				if (!match) return line;
				[, label, action, verb, utterance] = match;
			}
			const hit = byLabel.get(label);
			if (hit && !hit.sidAssigned) {
				// 编号按本镜内首次发言顺序,和 appendSceneClauses 保持一致
				sidOrder.set(label, sidOrder.size + 1);
				hit.sidAssigned = true;
			}
			if (!hit) return line;
			const bound = bindings.find((b) => b.label === label);
			const who = bound ? `<Picture ${bound.index}>` : label;
			// 保留名字后面的动作(「停下脚步」这类),不能丢
			// 动作段里可能残留破折号(上次转换的痕迹)或多余空格,清掉
			const kept = String(action ?? "")
				.replace(/\s*[-－]\s*/g, " ")
				.replace(/\s{2,}/g, " ")
				.trim();
			return `${prefix}${who}${kept ? ` ${kept}` : ""} (S${sidOrder.get(label) ?? hit.sid}) ${verb}:<d>[Chinese]${utterance.trim()}</d>`;
		})
		.join("\n"),
		bindings,
	);
}

export function appendSceneClauses(prompt, shot, entities, bindings = []) {
	prompt = expandHumanDialogue(prompt, entities, bindings);
	const clauses = [];
	const dialogue = Array.isArray(shot.dialogue) ? shot.dialogue.filter((item) => item?.speaker && item?.line) : [];
	// 提示词里已经内联了 <d> 台词(官方推荐的写法)→ 不再追加末尾台词行,顺序由作者控制
	const inlineDialogue = String(prompt ?? "").includes("<d>");
	if (dialogue.length > 0 && !inlineDialogue) {
		// H3 的官方台词格式:<d>[语言]台词</d>,标签内才是"要念出来的话",
		// 标签外只写谁在说(S1/S2 固定编号)。不按这个格式写,模型会把台词当描述。
		// S 编号按项目里的角色顺序固定,跨镜一致(思思在哪一镜都是同一个 S 号)
		// 官方规则:说话人编号按"本镜内发言顺序"从 S1 起(不跨镜固定)
		const speakerIds = new Map();
		const mkLine = (item) => {
			if (!speakerIds.has(item.speaker)) speakerIds.set(item.speaker, `S${speakerIds.size + 1}`);
			const id = speakerIds.get(item.speaker);
			// 有参考图就用 <Picture N> 指代,和正文的写法保持一致
			const bound = bindings.find((binding) => binding.label === item.speaker);
			const who = bound ? `<Picture ${bound.index}>` : item.speaker;
			return `${who} (${id}) 说:<d>[Chinese]${String(item.line).trim()}</d>`;
		};
		// 两句台词之间插一句过渡描述:官方没有"停顿 N 秒"语法,只能用叙述让模型自然留空档
		// 默认不插:只有分镜显式写了 pauseLine 才在换人处补一句过渡
		const pauseLine = String(shot.params?.pauseLine ?? "").trim();
		const lines = [];
		for (const [i, item] of dialogue.entries()) {
			if (i > 0 && pauseLine !== "" && dialogue[i - 1].speaker !== item.speaker) lines.push(pauseLine);
			lines.push(mkLine(item));
		}
		clauses.push(...lines);
	}
	// 只把"角色"写进角色设定:场景/道具/风格写进去会被念成台词(实测出现过「林间小路」被念)
	const involved = entities.filter(
		(entity) =>
			(entity.kind ?? "cast") === "cast" &&
			((shot.cast ?? []).includes(entity.id) || shot.prompt?.positive?.includes(entity.label ?? "")),
	);
	// 只注入"图里看不出来"的信息:定位、音色、关系;外貌交给参考图
	// 角色设定:优先用整段自由文本(身高、年龄、性格都写在里面),否则拼结构化字段
	const compact = (text) =>
		String(text)
			.split(/[;；。]/)
			.map((part) => part.trim())
			.filter(Boolean)
			.slice(0, 2)
			.join(";");
	const profiles = involved
		.map((entity) => {
			const text = typeof entity.description === "string" ? compact(entity.description) : "";
			if (text !== "") return `${entity.label}(${text})`;
			const bits = [entity.role, entity.voice, entity.relation, entity.notes].filter((value) => typeof value === "string" && value.trim() !== "");
			return bits.length > 0 ? `${entity.label}(${bits.join(";")})` : null;
		})
		.filter(Boolean);
	if (profiles.length > 0) clauses.push(`角色:${profiles.join(",")}`);

	// 设定里已经写了身高就用文本,不再重复一条尺寸
	const sizes = involved
		.filter((entity) => Number(entity.heightMeters) > 0)
		.filter((entity) => !/米|m\b/i.test(String(entity.description ?? "")))
		.map((entity) => `${entity.label}约${entity.heightMeters}米高`);
	if (sizes.length >= 1) clauses.push(`尺寸:${sizes.join(",")}`);
	// 景别/运镜写进正文(官方要求镜头语言用自然句,不用方括号标签);
	// 正文里已经写了就不重复
	const SIZE_WORDS = ["大特写", "中近景", "中景", "近景", "全景", "远景", "特写"];
	const MOVE_WORDS = ["镜头", "推", "拉", "摇", "移", "跟", "升", "降", "环绕", "固定", "手持", "变焦"];
	const bodyText = String(prompt ?? "").replace(/<d>[\s\S]*?<\/d>/g, "");
	const sizeText = String(shot?.shot?.size ?? "").trim();
	const moveText = String(shot?.shot?.move ?? "").trim();
	const camera = [];
	if (sizeText !== "" && !SIZE_WORDS.some((word) => bodyText.includes(word))) camera.push(sizeText);
	if (moveText !== "" && !MOVE_WORDS.some((word) => bodyText.includes(word))) camera.push(`镜头${moveText.replace(/^镜头/, "")}`);
	const cameraLine = camera.length > 0 ? `${camera.join(",")}。` : "";
	if (clauses.length === 0 && cameraLine === "") return prompt;
	const singleShot = "";
	const isSetting = (line) => /^(角色|尺寸)[:：]/.test(line);
	const setting = clauses.filter(isSetting);
	const rest = clauses.filter((line) => !isSetting(line));
	const head = [cameraLine, singleShot].filter(Boolean).join("\n");
	const tail = [...setting, ...rest].join("\n");
	return [head, prompt, tail].filter((part) => part !== "").join("\n");
}

/** 把 ComfyUI 的 400 响应体翻成一行可读的原因。 */
export function summarizeComfyError(detail) {
	const text = String(detail ?? "").trim();
	if (text === "") return "(无详情)";
	try {
		const parsed = JSON.parse(text);
		const parts = [];
		if (parsed?.error?.message) parts.push(parsed.error.message);
		for (const [nodeId, info] of Object.entries(parsed?.node_errors ?? {})) {
			const list = info?.errors ?? [];
			for (const item of list) {
				parts.push(`节点 ${nodeId}(${info.class_type ?? ""}) ${item.message ?? ""}${item.details ? `:${item.details}` : ""}`);
			}
		}
		if (parts.length > 0) return ` ${parts.slice(0, 3).join(";")}`;
	} catch {
		/* 不是 JSON,原样截断返回 */
	}
	return ` ${text.slice(0, 300)}`;
}

function uploadedPath(uploaded) {
	if (!uploaded || typeof uploaded.name !== "string") return null;
	return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.name}` : uploaded.name;
}

/** recipe 声明的参考图槽位数量:优先 refs 字段,否则数 params 里的 refN。 */
export function countRefSlots(recipe) {
	const explicit = Number(recipe?.refs);
	if (Number.isFinite(explicit) && explicit > 0) return Math.min(9, Math.round(explicit));
	const keys = Object.keys(recipe?.params ?? {}).filter((key) => /^ref\d+$/.test(key));
	return Math.min(9, keys.length);
}

export function aspectToSize(aspect, width, height) {
	if (width && height) return [Number(width), Number(height)];
	switch (aspect) {
		case "9:16":
			return [720, 1280];
		case "1:1":
			return [1024, 1024];
		case "4:5":
			return [864, 1080];
		default:
			return [1280, 720];
	}
}
