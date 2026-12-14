/**
 * lib/api.mjs — 同源 HTTP 面(给 Web client 用,也用来做自测)。
 *
 * 只用两个入口,避免路由爆炸:
 *   GET  /video-factory/api/state            → { root, comfy, projects }
 *   POST /video-factory/api/cmd              → { cmd, args } 统一命令
 *   GET  /video-factory/api/file?project=&path=  → 预览素材/渲染
 *
 * 所有写操作都落回 VideoService(单写者),HTTP 层不含业务逻辑。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PREFIX = "/video-factory/api";
const MAX_BODY = 2 * 1024 * 1024;
const MAX_UPLOAD = 64 * 1024 * 1024;

function sendJson(res, code, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(body);
}

function fail(res, code, error) {
	sendJson(res, code, { ok: false, code: error.code ?? "internal", message: String(error.message ?? error) });
}

async function readBody(req) {
	let size = 0;
	const chunks = [];
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_BODY) throw Object.assign(new Error("请求体过大"), { code: "too-large" });
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	const text = Buffer.concat(chunks).toString("utf8");
	try {
		return JSON.parse(text);
	} catch {
		throw Object.assign(new Error("请求体不是合法 JSON"), { code: "bad-json" });
	}
}

const COMMANDS = {
	"project.list": (service) => service.listProjects(),
	"project.create": (service, args) => service.createProject(args),
	"project.get": (service, args) => service.getProject(args.project),
	"project.update": (service, args) => service.updateProject(args.project, args.patch ?? {}),
	"project.inject": (service, args) => service.setInjection(args.project, args),
	"project.status": (service, args) => service.setStatus(args.project, args.status),
	"script.read": (service, args) => service.readScript(args.project, args.version),
	"storyboard.split": (service, args) => service.splitStoryboard(args.project, args),
	"storyboard.plan": (service, args) => service.planStoryboard(args.project, args),
	"script.revise": (service, args) => service.reviseScript(args.project, args),
	"llm.status": (service) => service.modelStatus(),
	"storyboard.apply": (service, args) => service.applyStoryboard(args.project, args.shots, args),
	"shot.frames": (service, args) => service.setShotFrames(args.project, args),
	"shot.setSlots": (service, args) => service.setShotSlots(args.project, { shotId: args.shotId, images: args.images, audios: args.audios }),
	"shot.setSlot": (service, args) => service.setShotSlot(args.project, { shotId: args.shotId, index: args.index, entityId: args.entityId }),
	"storyboard.backfillCast": (service, args) => service.backfillCast(args.project),
	"storyboard.mentionize": (service, args) => service.mentionizeShots(args.project),
	"shot.apply": (service, args) => service.applyShotPlan(args.project, args.shotId, args.plan),
	"script.write": (service, args) => service.writeScript(args.project, args),
	"shot.upsert": (service, args) => service.upsertShot(args.project, args.shot ?? {}, { after: args.after }),
	"shot.delete": (service, args) => service.deleteShot(args.project, args.shotId),
	"shot.lock": (service, args) => service.setShotLock(args.project, args.shotId, args.locked !== false),
	"shot.active": (service, args) => service.setActiveRender(args.project, args.shotId, args.renderId),
	"shot.state": (service, args) => service.setShotState(args.project, args.shotId, args.state),
	"edit.reorder": (service, args) => service.reorder(args.project, args.shotIds ?? []),
	"edit.useFullClips": (service, args) => service.useFullClips(args.project, args),
	"edit.trim": (service, args) => service.trim(args.project, args),
	"asset.add": (service, args) => service.addAsset(args.project, args),
	"asset.setCanonical": (service, args) => service.setCanonical(args.project, args),
	"asset.list": (service, args) => service.listEntities(args.project),
	"asset.setVoice": (service, args) => service.setEntityVoice(args.project, args),
	"asset.clearVoice": (service, args) => service.clearEntityVoice(args.project, args),
	"asset.setMeta": (service, args) => service.setEntityMeta(args.project, args),
	"asset.verify": (service, args) => service.verify(args.project),
	"asset.remove": (service, args) => service.removeAsset(args.project, { assetId: args.assetId }),
	"recipe.list": (service, args) => service.listRecipes(args.project),
	"recipe.save": (service, args) => service.saveRecipe(args.recipe, { projectId: args.project }),
	"recipe.import": (service, args) => service.importRecipe(args.project, args),
	"recipe.list": (service, args) => service.listRecipesForUI(args.project),
	"recipe.use": (service, args) => service.useRecipe(args.project, args),
	"recipe.promote": (service, args) => service.promoteRecipe(args.project, args),
	"recipe.validate": (service, args) => service.validateRecipe(args.project, args.recipeId),
	"render.submit": (service, args) => service.render(args.project, args),
	"render.upscale": (service, args) => service.upscaleShot(args.project, { shotId: args.shotId, renderId: args.renderId, factor: args.factor, engine: args.engine }),
	"render.cancel": (service, args) => service.cancelRender(args.renderId),
	"render.resume": (service, args) => service.resumeBatch(args.project),
	"render.active": (service, args) => service.activeRenders(args.project),
	"render.status": (service, args) => service.renderStatus(args.renderId),
	"render.request": (service, args) => service.getRenderRequest(args.renderId),
	"render.batch": (service, args) => service.renderBatch(args.project, args),
	"render.batchStatus": (service, args) => service.batchStatus(args.project),
	"render.cancelBatch": (service, args) => service.cancelBatch(args.project),
	"project.migrateLocks": (service, args) => service.migrateShotLocks(args.project),
	"project.migrateRefs": (service, args) => service.migrateShotRefs(args.project),
	"shot.check": (service, args) => service.checkShot(args.project, args.shotId),
	"chat.ask": (service, args) => service.askChat(args.project, args),
	"chat.probe": (service) => service.chatProbe(),
	"chat.open": (service, args) => service.chatOpen(args.project),
	"chat.send": (service, args) => service.chatSend(args.project, args),
	"chat.read": (service, args) => service.chatRead(args.project),
	"shot.buildPrompt": (service, args) => service.buildShotPrompt(args.project, args.shotId, args),
	"shot.setRefs": (service, args) => service.setShotRefMap(args.project, { shotId: args.shotId, refMap: args.refMap }),
	"shot.translate": (service, args) => service.translateShot(args.project, args.shotId, args),
	"series.list": (service) => service.listSeries(),
	"series.create": (service, args) => service.createSeries(args),
	"series.update": (service, args) => service.updateSeries(args.seriesId, args.patch ?? {}),
	"series.promote": (service, args) => service.promoteProjectToSeries(args.project, { name: args.name }),
	"series.attach": (service, args) => service.attachProjectToSeries(args.seriesId, args.project),
	"series.createEpisode": (service, args) => service.createEpisode(args.seriesId, args),
	"series.pack": (service, args) => service.exportSeriesPack(args.seriesId),
	"series.sync": (service, args) => service.syncEpisodeFromSeries(args.project),
	"project.sync": (service, args) => service.reconcile(args.project),
	"project.heal": (service, args) => service.healStuckShots(args.project),
	"render.recover": (service, args) => service.recoverRenders(args.project, args),
	"export.film": (service, args) => service.exportFilm(args.project, args),
	"system.status": async (service) => {
		const stats = await service.comfy.stats().catch((error) => ({ error: String(error.message ?? error) }));
		return { comfyUrl: service.comfy.baseUrl, stats };
	},
};

async function serveThumb(service, req, res, url) {
	const projectId = url.searchParams.get("project");
	const rel = url.searchParams.get("path") ?? "";
	const at = Math.max(0, Number(url.searchParams.get("t")) || 0.5);
	let project;
	try {
		project = service.store.resolveProject(projectId);
	} catch (error) {
		return fail(res, 404, error);
	}
	const root = path.resolve(project.dir);
	const abs = path.resolve(root, rel);
	if (!abs.startsWith(`${root}${path.sep}`)) return fail(res, 400, { code: "bad-path", message: "路径越界" });
	if (!fs.existsSync(abs)) return fail(res, 404, { code: "not-found", message: "文件不存在" });

	const dir = path.join(root, ".thumbs");
	fs.mkdirSync(dir, { recursive: true });
	const key = `${path.basename(abs, path.extname(abs))}-${Math.round(at * 100)}`;
	const out = path.join(dir, `${key}.jpg`);
	if (!fs.existsSync(out)) {
		const { execFile } = await import("node:child_process");
		await new Promise((resolve, reject) => {
			execFile(
				"ffmpeg",
				["-y", "-ss", String(at), "-i", abs, "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "4", out],
				{ timeout: 20000 },
				(error) => (error && !fs.existsSync(out) ? reject(error) : resolve()),
			);
		}).catch(() => null);
	}
	if (!fs.existsSync(out)) return fail(res, 500, { code: "thumb-failed", message: "缩略图生成失败" });
	const buffer = fs.readFileSync(out);
	res.writeHead(200, { "content-type": "image/jpeg", "content-length": buffer.length, "cache-control": "public, max-age=86400" });
	res.end(buffer);
}

function serveFile(service, req, res, url) {
	const projectId = url.searchParams.get("project");
	const rel = url.searchParams.get("path") ?? "";
	let project;
	try {
		project = service.store.resolveProject(projectId);
	} catch (error) {
		return fail(res, 404, error);
	}
	const root = project.dir;
	const abs = path.resolve(root, rel);
	// 系列项目的素材在系列库里(路径形如 ../series/<id>/library/...),也要放行
	const seriesRoot = project.series ? path.resolve(service.store.root, "series", project.series) : null;
	const inside = (base) => abs === base || abs.startsWith(`${base}${path.sep}`);
	if (!inside(path.resolve(root)) && !(seriesRoot && inside(seriesRoot))) {
		return fail(res, 400, { code: "bad-path", message: "路径越界" });
	}
	if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return fail(res, 404, { code: "not-found", message: "文件不存在" });

	const stat = fs.statSync(abs);
	const ext = path.extname(abs).toLowerCase();
	const type =
		ext === ".mp4" ? "video/mp4" :
		ext === ".webm" ? "video/webm" :
		ext === ".png" ? "image/png" :
		ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
		ext === ".webp" ? "image/webp" :
		ext === ".mp3" ? "audio/mpeg" :
		ext === ".wav" ? "audio/wav" : "application/octet-stream";
	const range = req.headers.range;
	if (range) {
		const match = /bytes=(\d*)-(\d*)/.exec(range);
		const start = match?.[1] ? Number(match[1]) : 0;
		const end = match?.[2] ? Number(match[2]) : stat.size - 1;
		res.writeHead(206, {
			"content-type": type,
			"accept-ranges": "bytes",
			"content-range": `bytes ${start}-${end}/${stat.size}`,
			"content-length": String(end - start + 1),
		});
		fs.createReadStream(abs, { start, end }).pipe(res);
		return undefined;
	}
	res.writeHead(200, { "content-type": type, "content-length": String(stat.size), "cache-control": "no-store" });
	fs.createReadStream(abs).pipe(res);
	return undefined;
}

export function createHandler(service) {
	return async (req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const route = url.pathname.slice(PREFIX.length) || "/";
		try {
			if (req.method === "GET" && route === "/state") {
				return sendJson(res, 200, {
					ok: true,
					data: {
						root: service.store.root,
						comfyUrl: service.comfy.baseUrl,
						projects: service.listProjects(),
					},
				});
			}
			if (req.method === "GET" && route === "/file") return serveFile(service, req, res, url);
			// 视频缩略图:按需抽一帧,缓存在 .thumbs/
			if (req.method === "GET" && route === "/thumb") return serveThumb(service, req, res, url);
			// 浏览器上传:原始字节 + 查询参数(project/kind/entityId/label/filename)
			if (req.method === "POST" && route === "/upload") {
				const project = url.searchParams.get("project");
				const kind = url.searchParams.get("kind") ?? "cast";
				const entityId = url.searchParams.get("entityId");
				const label = url.searchParams.get("label") ?? "";
				const rawName = url.searchParams.get("filename") ?? "upload.bin";
				const filename = path.basename(rawName).replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_") || "upload.bin";
				const chunks = [];
				let size = 0;
				for await (const chunk of req) {
					size += chunk.length;
					if (size > MAX_UPLOAD) throw Object.assign(new Error("文件过大(上限 64MB)"), { code: "too-large" });
					chunks.push(chunk);
				}
				if (size === 0) throw Object.assign(new Error("空文件"), { code: "bad-request" });
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-upload-"));
				const temp = path.join(dir, filename);
				fs.writeFileSync(temp, Buffer.concat(chunks));
				const isVoice = url.searchParams.get("voice") === "1";
				try {
					const data = isVoice
						? await service.setEntityVoice(project, { entityId, sourcePath: temp })
						: await service.addAsset(project, { kind, entityId, label, sourcePath: temp });
					return sendJson(res, 200, { ok: true, data });
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
			if (req.method === "POST" && route === "/cmd") {
				const body = await readBody(req);
				const handler = COMMANDS[body.cmd];
				if (!handler) return fail(res, 404, { code: "unknown-cmd", message: `未知命令 ${body.cmd}` });
				const data = await handler(service, body.args ?? {});
				return sendJson(res, 200, { ok: true, data });
			}
			return fail(res, 404, { code: "not-found", message: `未知路由 ${req.method} ${route}` });
		} catch (error) {
			service.logger?.warn?.(`[video-factory] ${route} 失败: ${String(error?.stack ?? error)}`);
			if (!res.headersSent) return fail(res, 500, error);
			return undefined;
		}
	};
}

export { PREFIX };
