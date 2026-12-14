/**
 * lib/store.mjs — 文件即真源的项目存储(设计文档 §3 / §4 / §5)。
 *
 * <root>/<dirName>/
 *   project.json  brief.md  script/{draft.md,v1.md}
 *   shots/s0001.json      # 内容,无顺序
 *   edits/ep01.json       # 顺序 + in/out
 *   assets/<kind>/<entity>/{entity.json,a0001.png}
 *   assets/manifest.json  # assetId -> sha256/bytes/mime/path
 *   renders/<shot>/r-xxxx.{mp4,json}
 *   recipes/*.json        # 项目级覆盖
 *
 * 三条规则:
 *  1. id 永不变、删除不复用;顺序只存在 edits 里。
 *  2. 写入原子化(临时文件 + rename),失败不留半截。
 *  3. 素材字节不进 git,manifest 记哈希(见 verifyAssets)。
 *
 * 本模块不依赖 cordis,可直接在 node 中测试。
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SCHEMA_VERSION = 1;
export const KINDS = ["cast", "locs", "props", "style"];
const SHOT_STATES = ["draft", "keyframe_ok", "rendering", "rendered", "approved", "stale"];
const ASPECTS = ["16:9", "9:16", "1:1", "4:5"];
/** 项目状态:用户看得懂的四个词,不做派生。 */
export const PROJECT_STATUS = ["draft", "making", "done", "archived"];
const MIME = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
};

export class StoreError extends Error {
	constructor(code, message) {
		super(message);
		this.code = code;
	}
}

const notFound = (what) => new StoreError("not-found", `${what} 不存在`);
const badRequest = (msg) => new StoreError("bad-request", msg);

/* ───────────────────────────── 基础工具 ───────────────────────────── */

export function sha256File(file) {
	const hash = createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const buf = Buffer.allocUnsafe(1 << 20);
		let read;
		while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest("hex");
}

function writeFileAtomic(file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
	fs.writeFileSync(tmp, data);
	fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, value) {
	writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT" && fallback !== undefined) return fallback;
		throw error;
	}
}

function safeName(name) {
	const cleaned = String(name ?? "")
		.trim()
		.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
		.replace(/\s+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
	return cleaned.length > 0 ? cleaned.slice(0, 60) : "project";
}

/** 下一个 a0001 / s0001 形式的 id:扫描已有,取最大值 +1,删除的号不回收。 */
function nextId(existing, prefix, width = 4) {
	let max = 0;
	for (const id of existing) {
		const m = new RegExp(`^${prefix}(\\d+)$`).exec(id);
		if (m) max = Math.max(max, Number(m[1]));
	}
	return `${prefix}${String(max + 1).padStart(width, "0")}`;
}

function mimeOf(file) {
	return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function assertInside(root, target) {
	const resolvedRoot = path.resolve(root);
	const resolved = path.resolve(target);
	if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
		throw badRequest("路径越界");
	}
	return resolved;
}

/* ───────────────────────────── 存储 ───────────────────────────── */

export class VideoStore {
	constructor({ root }) {
		if (typeof root !== "string" || root.trim() === "") throw badRequest("root 不能为空");
		this.root = path.resolve(root.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
	}

	/* ---------- 路径 ---------- */

	projectDir(project) {
		return path.join(this.root, project.dirName);
	}

	resolveProject(id) {
		const project = this.listProjects().find((p) => p.id === id);
		if (!project) throw notFound(`项目 ${id}`);
		return project;
	}

	recipesDir(project) {
		return project ? path.join(this.projectDir(project), "recipes") : path.join(this.root, "_recipes");
	}

	/* ---------- 项目 ---------- */

	listProjects() {
		let entries = [];
		try {
			entries = fs.readdirSync(this.root, { withFileTypes: true });
		} catch (error) {
			if (error.code === "ENOENT") return [];
			throw error;
		}
		const projects = [];
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
			const file = path.join(this.root, entry.name, "project.json");
			try {
				const project = readJson(file);
				if (project?.id) projects.push(this.decorate(project));
			} catch {
				/* 坏项目跳过,不影响列表 */
			}
		}
		return projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
	}

	/** 列表/详情的统一投影:补 dir/stats,不落盘。 */
	decorate(project) {
		const dir = path.join(this.root, project.dirName);
		const shots = this.listShots(project);
		const edit = this.getEdit(project);
		return {
			...project,
			dir,
			stats: {
				shots: shots.length,
				locked: shots.filter((s) => s.state === "approved").length,
				rendered: shots.filter((s) => s.state === "rendered" || s.state === "approved").length,
				timeline: edit.items.length,
			},
		};
	}

	createProject({ name, aspect = "16:9", brief = "", targetDuration = 60, grade = "draft", resolution }) {
		if (typeof name !== "string" || name.trim() === "") throw badRequest("项目名不能为空");
		if (!ASPECTS.includes(aspect)) throw badRequest(`画幅必须是 ${ASPECTS.join(" / ")}`);
		const id = `v-${randomBytes(4).toString("hex")}`;
		const dirName = `${safeName(name)}-${id.slice(2, 8)}`;
		const now = new Date().toISOString();
		const project = {
			schemaVersion: SCHEMA_VERSION,
			id,
			name: name.trim(),
			dirName,
			aspect,
			resolution: normalizeResolution(resolution, aspect),
			targetDuration: Number(targetDuration) || 60,
			grade: grade === "final" ? "final" : "draft",
			style: { prompt: "", refs: [] },
			inject: { positive: "", negative: "" },
			recipes: { enabled: [], default: {} },
			status: "draft",
			createdAt: now,
			updatedAt: now,
		};
		const dir = path.join(this.root, dirName);
		fs.mkdirSync(path.join(dir, "script"), { recursive: true });
		fs.mkdirSync(path.join(dir, "shots"), { recursive: true });
		fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
		for (const kind of KINDS) fs.mkdirSync(path.join(dir, "assets", kind), { recursive: true });
		fs.mkdirSync(path.join(dir, "assets", "inbox"), { recursive: true });
		writeFileAtomic(path.join(dir, "brief.md"), `# ${project.name}\n\n${brief.trim()}\n`);
		writeJsonAtomic(path.join(dir, "assets", "manifest.json"), {});
		writeJsonAtomic(path.join(dir, "edits", "ep01.json"), {
			id: "ep01",
			name: "正片",
			items: [],
		});
		writeJsonAtomic(path.join(dir, "project.json"), project);
		return this.decorate(project);
	}

	updateProject(id, patch = {}) {
		const project = this.resolveProject(id);
		const next = { ...project };
		for (const key of ["name", "aspect", "targetDuration", "grade", "series", "episode", "pauseLine"]) {
			if (patch[key] !== undefined) next[key] = patch[key];
		}
		if (patch.status !== undefined) {
			if (!PROJECT_STATUS.includes(patch.status)) throw badRequest(`项目状态必须是 ${PROJECT_STATUS.join(" / ")}`);
			next.status = patch.status;
		}
		if (patch.resolution !== undefined) next.resolution = normalizeResolution(patch.resolution, next.aspect ?? "16:9");
		if (patch.style !== undefined) next.style = { ...next.style, ...patch.style };
		if (patch.inject !== undefined) {
			const source = patch.inject ?? {};
			next.inject = {
				positive: String(source.positive ?? next.inject?.positive ?? ""),
				negative: String(source.negative ?? next.inject?.negative ?? ""),
			};
		}
		if (patch.recipes !== undefined) next.recipes = { ...next.recipes, ...patch.recipes };
		if (next.aspect && !ASPECTS.includes(next.aspect)) throw badRequest("画幅非法");
		next.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.projectDir(project), "project.json"), next);
		return this.decorate(next);
	}

	touchProject(project) {
		const next = { ...project, updatedAt: new Date().toISOString() };
		writeJsonAtomic(path.join(this.projectDir(project), "project.json"), next);
	}

	/* ---------- 剧本 ---------- */

	listScripts(project) {
		const dir = path.join(this.projectDir(project), "script");
		try {
			return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
		} catch {
			return [];
		}
	}

	writeScript(id, { text, version, draft = false }) {
		const project = this.resolveProject(id);
		if (typeof text !== "string" || text.trim() === "") throw badRequest("剧本内容不能为空");
		const dir = path.join(this.projectDir(project), "script");
		let name;
		if (draft) name = "draft.md";
		else if (version) name = `${String(version).replace(/[^0-9a-zA-Z._-]/g, "")}.md`;
		else {
			const versions = this.listScripts(project).filter((f) => f !== "draft.md");
			name = nextId(versions.map((f) => f.replace(/\.md$/, "")), "v", 1).concat(".md");
		}
		writeFileAtomic(path.join(dir, name), text.endsWith("\n") ? text : `${text}\n`);
		this.touchProject(project);
		return { file: `script/${name}`, version: name.replace(/\.md$/, "") };
	}

	readScript(id, version) {
		const project = this.resolveProject(id);
		const file = path.join(this.projectDir(project), "script", `${version}.md`);
		if (!fs.existsSync(file)) throw notFound(`剧本 ${version}`);
		return fs.readFileSync(file, "utf8");
	}

	/* ---------- 分镜 ---------- */

	shotDir(project) {
		return path.join(this.projectDir(project), "shots");
	}

	listShots(project) {
		const dir = this.shotDir(project);
		let files = [];
		try {
			files = fs.readdirSync(dir).filter((f) => /^s\d+\.json$/.test(f));
		} catch {
			return [];
		}
		const shots = [];
		for (const file of files) {
			try {
				const shot = readJson(path.join(dir, file));
				if (shot?.id) shots.push(shot);
			} catch {
				/* 跳过坏分镜 */
			}
		}
		return shots.sort((a, b) => a.id.localeCompare(b.id));
	}

	getShot(project, shotId) {
		const shot = this.listShots(project).find((s) => s.id === shotId);
		if (!shot) throw notFound(`分镜 ${shotId}`);
		return shot;
	}

	nextShotId(project) {
		return this.allocId(project, "shot", "s", this.listShots(project).map((s) => s.id));
	}

	/* ---------- 计数器(保证删除后不回收) ---------- */

	countersPath(project) {
		return path.join(this.projectDir(project), ".counters.json");
	}

	readCounters(project) {
		return readJson(this.countersPath(project), {});
	}

	/**
	 * 分配一个永不复用的 id:计数器与现存最大值取较大者 +1。
	 * 删除分镜后计数器不回退,所以 s0002 被删掉也不会被重新分配。
	 */
	allocId(project, key, prefix, existingIds = []) {
		const counters = this.readCounters(project);
		let max = Number(counters[key]) || 0;
		for (const id of existingIds) {
			const match = new RegExp(`^${prefix}(\\d+)$`).exec(id);
			if (match) max = Math.max(max, Number(match[1]));
		}
		const next = max + 1;
		counters[key] = next;
		writeJsonAtomic(this.countersPath(project), counters);
		return `${prefix}${String(next).padStart(4, "0")}`;
	}

	/**
	 * 新增或更新分镜。新增时自动分配 id,并追加到默认剪辑列表末尾。
	 * @param {object} project 已解析的项目
	 * @param {object} input 分镜字段;带 id 即更新
	 */
	upsertShot(project, input = {}) {
		const now = new Date().toISOString();
		const existing = input.id ? this.getShot(project, input.id) : null;
		const patch = pickShot(input);
		// 只给 positive/negative 的部分更新不能把 prompt 整体换掉:
		// positiveEn/translatedAt/translatedHash 会被顺手清空(实测丢过英文定稿)
		if (existing && input.prompt && typeof input.prompt === "object") {
			patch.prompt = { ...(existing.prompt ?? {}), ...patch.prompt };
		}
		const shot = existing
			? { ...existing, ...patch, updatedAt: now }
			: {
					id: this.nextShotId(project),
					label: input.label ?? "",
					beat: input.beat ?? "",
					shot: { size: "", move: "", duration: 5, ...(input.shot ?? {}) },
					cast: input.cast ?? [],
					loc: input.loc ?? "",
					props: input.props ?? [],
					style: input.style ?? "",
					prompt: { positive: "", negative: "", ...(input.prompt ?? {}) },
					recipe: input.recipe ?? "",
					params: { fps: 24, ...(input.params ?? {}) },
					base_script: input.base_script ?? "",
					overrides: input.overrides ?? {},
					frames: { first: null, last: null, ...(input.frames ?? {}) },
					refs: Array.isArray(input.refs) ? input.refs : [],
					refMap: Array.isArray(input.refMap) ? input.refMap : [],
					dialogue: Array.isArray(input.dialogue) ? input.dialogue : [],
					locked: input.locked === true,
					detail: input.detail ?? "outline",
					active_render: null,
					state: "draft",
					createdAt: now,
					updatedAt: now,
					...(input.continuity ? { continuity: input.continuity } : {}),
				};
		if (shot.state && !SHOT_STATES.includes(shot.state)) shot.state = "draft";
		if (!existing && shot.recipe === "") {
			const fallback = project.recipes?.default?.t2v ?? project.recipes?.default?.i2v ?? "";
			shot.recipe = fallback;
		}
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		if (!existing) this.appendToEdit(project, shot.id);
		this.touchProject(project);
		return shot;
	}

	deleteShot(project, shotId) {
		const shot = this.getShot(project, shotId);
		const file = path.join(this.shotDir(project), `${shot.id}.json`);
		fs.rmSync(file, { force: true });
		const edit = this.getEdit(project);
		edit.items = edit.items.filter((item) => item.shot !== shotId);
		this.saveEdit(project, edit);
		this.touchProject(project);
		return shot;
	}

	/* ---------- 剪辑列表 ---------- */

	editPath(project, name = "ep01") {
		return path.join(this.projectDir(project), "edits", `${name}.json`);
	}

	getEdit(project, name = "ep01") {
		const file = this.editPath(project, name);
		const value = readJson(file, { id: name, name: "正片", items: [] });
		return { id: value.id ?? name, name: value.name ?? "正片", items: Array.isArray(value.items) ? value.items : [] };
	}

	saveEdit(project, edit, name) {
		const target = name ?? edit.id ?? "ep01";
		const clean = {
			id: target,
			name: edit.name ?? "正片",
			items: (edit.items ?? []).map((item) => ({
				shot: String(item.shot),
				render: item.render ? String(item.render) : null,
				in: Number(item.in) || 0,
				out: item.out === undefined || item.out === null ? null : Number(item.out),
			})),
		};
		writeJsonAtomic(this.editPath(project, target), clean);
		return clean;
	}

	appendToEdit(project, shotId) {
		const shot = this.getShot(project, shotId);
		const edit = this.getEdit(project);
		if (edit.items.some((item) => item.shot === shotId)) return edit;
		edit.items.push({
			shot: shotId,
			render: null,
			in: 0,
			out: null, // 默认用完整片段;要掐头去尾由人显式设 in/out
		});
		return this.saveEdit(project, edit);
	}

	/** 按传入的 id 顺序重排;未列出的项保留在末尾(按原顺序)。 */
	reorderEdit(project, shotIds, name) {
		const edit = this.getEdit(project, name ?? "ep01");
		const byShot = new Map(edit.items.map((item) => [item.shot, item]));
		const ordered = [];
		for (const id of shotIds) {
			const item = byShot.get(id);
			if (item) {
				ordered.push(item);
				byShot.delete(id);
			}
		}
		for (const item of byShot.values()) ordered.push(item);
		edit.items = ordered;
		this.saveEdit(project, edit, name ?? "ep01");
		this.touchProject(project);
		return edit;
	}

	/** 设置某分镜在剪辑列表中的 in/out(秒)。out 为 null 表示到片尾。 */
	trimItem(project, { shotId, in: start, out, name }) {
		const edit = this.getEdit(project, name ?? "ep01");
		const item = edit.items.find((it) => it.shot === shotId);
		if (!item) throw notFound(`剪辑项 ${shotId}`);
		const nextIn = Math.max(0, Number(start) || 0);
		const nextOut = out === undefined ? item.out : out === null ? null : Number(out);
		if (nextOut !== null && (!Number.isFinite(nextOut) || nextOut <= nextIn)) {
			throw badRequest(`出点(${nextOut}s)必须大于入点(${nextIn}s)`);
		}
		item.in = nextIn;
		item.out = nextOut;
		this.saveEdit(project, edit, name ?? "ep01");
		this.touchProject(project);
		return item;
	}

	/* ---------- 素材 ---------- */

	/** 系列的素材库目录;项目属于系列时,素材全部存在系列里,项目不再自己维护。 */
	libraryDir(project, kind) {
		return path.join(this.root, "series", project.series, "library", kind);
	}

	assetDir(project, kind, entityId) {
		const base = project.series ? this.libraryDir(project, kind) : path.join(this.projectDir(project), "assets", kind);
		return path.join(base, entityId);
	}

	readManifest(project) {
		// 系列项目不维护自己的素材:完全以系列库为准
		if (project.series) return this.#libraryManifest(project);
		const local = readJson(path.join(this.projectDir(project), "assets", "manifest.json"), {}) ?? {};
		return local;
	}

	/** 扫系列库生成 manifest(路径相对项目目录,既有解析逻辑不用改)。 */
	#libraryManifest(project) {
		const merged = {};
		for (const kind of KINDS) {
			const dir = this.libraryDir(project, kind);
			if (!fs.existsSync(dir)) continue;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
				const entityDir = path.join(dir, entry.name);
				let files = [];
				try {
					files = fs.readdirSync(entityDir);
				} catch {
					continue;
				}
				for (const file of files) {
					if (!/\.(png|jpe?g|webp)$/i.test(file)) continue;
					const assetId = path.basename(file, path.extname(file));
					if (merged[assetId]) continue;
					const abs = path.join(entityDir, file);
					const stat = fs.statSync(abs);
					merged[assetId] = {
						sha256: "",
						bytes: stat.size,
						mime: file.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg",
						path: path.relative(this.projectDir(project), abs),
						source: "series",
						at: new Date().toISOString(),
					};
				}
			}
		}
		return merged;
	}

	writeManifest(project, manifest) {
		writeJsonAtomic(path.join(this.projectDir(project), "assets", "manifest.json"), manifest);
	}

	entityPath(project, kind, entityId) {
		return path.join(this.assetDir(project, kind, entityId), "entity.json");
	}

	ensureEntity(project, { kind, entityId, label, role = "" }) {
		if (!KINDS.includes(kind)) throw badRequest(`素材类别必须是 ${KINDS.join(" / ")}`);
		if (typeof entityId !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/i.test(entityId)) {
			throw badRequest("实体 id 只能包含字母、数字、连字符");
		}
		const file = this.entityPath(project, kind, entityId);
		const existing = readJson(file, null);
		if (existing) {
			if (label !== undefined || role !== undefined) {
				const next = { ...existing, label: label ?? existing.label, role: role ?? existing.role };
				writeJsonAtomic(file, next);
				return next;
			}
			return existing;
		}
		const entity = {
			id: entityId,
			kind,
			label: label ?? entityId,
			role,
			canonical: null,
			candidates: [],
			appears_in: [],
			createdAt: new Date().toISOString(),
		};
		fs.mkdirSync(this.assetDir(project, kind, entityId), { recursive: true });
		writeJsonAtomic(file, entity);
		return entity;
	}

	/** 给实体挂一段音色样本(复制进实体目录,记录相对路径)。 */
	setEntityVoice(project, { entityId, sourcePath }) {
		for (const kind of KINDS) {
			const file = this.entityPath(project, kind, entityId);
			const entity = readJson(file, null);
			if (!entity) continue;
			const ext = path.extname(sourcePath).toLowerCase();
			if (![".wav", ".mp3", ".m4a", ".flac", ".ogg"].includes(ext)) throw badRequest("音色样本必须是 wav/mp3/m4a/flac/ogg");
			const dir = path.dirname(file);
			const target = path.join(dir, `voice${ext}`);
			// 源就是目标(把库里的样本重新指回去)时不能再 copy:Linux 上 copyfile 同路径会报 ENOENT
			if (path.resolve(sourcePath) !== path.resolve(target)) fs.copyFileSync(sourcePath, target);
			entity.voice = path.relative(project.dir, target);
			writeJsonAtomic(file, entity);
			this.touchProject(project);
			return entity;
		}
		throw notFound(`实体 ${entityId}`);
	}

	clearEntityVoice(project, { entityId }) {
		for (const kind of KINDS) {
			const file = this.entityPath(project, kind, entityId);
			const entity = readJson(file, null);
			if (!entity) continue;
			if (entity.voice) {
				// 只解除引用,不删文件:样本往往只有这一份,删了就找不回来
				delete entity.voice;
				writeJsonAtomic(file, entity);
				this.touchProject(project);
			}
			return entity;
		}
		throw notFound(`实体 ${entityId}`);
	}

	/** 更新实体元数据(身高、定位),用于提示词里的尺寸约束。 */
	setEntityMeta(project, args) {
		const { entityId, heightMeters, role, label } = args;
		for (const kind of KINDS) {
			const file = this.entityPath(project, kind, entityId);
			const entity = readJson(file, null);
			if (!entity) continue;
			if (heightMeters !== undefined) {
				const value = Number(heightMeters);
				if (!Number.isFinite(value) || value <= 0) throw badRequest("身高必须是正数(米)");
				entity.heightMeters = value;
			}
			if (role !== undefined) entity.role = String(role);
			// voiceLabel:音色自己的名字(和角色名分开,方便"希希-10岁童声"这种命名)
			for (const key of ["voice", "voiceLabel", "notes", "relation", "description"]) {
				if (args[key] !== undefined) entity[key] = String(args[key]);
			}
			if (label !== undefined) entity.label = String(label);
			writeJsonAtomic(file, entity);
			this.touchProject(project);
			return entity;
		}
		throw notFound(`实体 ${entityId}`);
	}

	listEntities(project) {
		const out = [];
		for (const kind of KINDS) {
			const dir = project.series ? this.libraryDir(project, kind) : path.join(this.projectDir(project), "assets", kind);
			let entries = [];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				// 实体目录可能是软链(引用系列库),软链在 Dirent 里不算 isDirectory
				if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
				try {
					const entity = readJson(path.join(dir, entry.name, "entity.json"));
					const files = fs
						.readdirSync(path.join(dir, entry.name))
						.filter((f) => f !== "entity.json" && !f.startsWith("."));
					out.push({ ...entity, files: files.sort() });
				} catch {
					/* 跳过坏实体 */
				}
			}
		}
		return out;
	}

	/**
	 * 登记一个素材文件:复制进 assets/<kind>/<entity>/aNNNN.<ext>,写 manifest。
	 * sourcePath 可以是项目内已有文件,也可以是绝对路径;同名内容重复时不重复落盘。
	 */
	addAsset(project, { kind, entityId, sourcePath, label, role, setCanonical = false }) {
		if (typeof sourcePath !== "string" || sourcePath.trim() === "") throw badRequest("sourcePath 不能为空");
		const source = path.resolve(sourcePath);
		if (!fs.existsSync(source) || !fs.statSync(source).isFile()) throw notFound(`素材文件 ${sourcePath}`);
		const entity = this.ensureEntity(project, { kind, entityId, label, role });
		const dir = this.assetDir(project, kind, entityId);
		fs.mkdirSync(dir, { recursive: true });
		const manifest = this.readManifest(project);
		const hash = sha256File(source);
		const dup = Object.entries(manifest).find(([, meta]) => meta.sha256 === hash);
		let assetId;
		if (dup) {
			assetId = dup[0];
		} else {
			const ext = path.extname(source).toLowerCase() || ".bin";
			assetId = nextId(Object.keys(manifest), "a");
			const target = path.join(dir, `${assetId}${ext}`);
			fs.copyFileSync(source, target);
			manifest[assetId] = {
				sha256: hash,
				bytes: fs.statSync(target).size,
				mime: mimeOf(target),
				path: path.relative(this.projectDir(project), target),
				source: "upload",
				at: new Date().toISOString(),
			};
			this.writeManifest(project, manifest);
		}
		const nextEntity = readJson(this.entityPath(project, kind, entityId));
		if (!nextEntity.candidates.includes(assetId)) nextEntity.candidates.push(assetId);
		if (setCanonical || !nextEntity.canonical) nextEntity.canonical = assetId;
		writeJsonAtomic(this.entityPath(project, kind, entityId), nextEntity);
		this.touchProject(project);
		return { assetId, entity: nextEntity, metadata: manifest[assetId] };
	}

	/**
	 * 删除一个素材:从 manifest、实体候选里摘掉,并删文件。
	 * 被分镜引用(参考图/首尾帧/基准)时拒绝删除,把引用者报出来。
	 * 系列库里的素材不在这里删——它被其他集共用。
	 */
	removeAsset(project, assetId) {
		const manifest = this.readManifest(project);
		const meta = manifest[assetId];
		if (!meta) throw notFound(`素材 ${assetId}`);
		// 只有「基准图」和「分镜在用的图」不能删;单纯躺在候选里的可以删
		const owners = [];
		for (const entity of this.listEntities(project)) {
			if (entity.canonical === assetId) owners.push(`基准图:${entity.label || entity.id}`);
			else if ((entity.candidates ?? []).includes(assetId)) owners.push(`候选:${entity.label || entity.id}`);
		}
		const users = owners.filter((line) => line.startsWith("基准图"));
		for (const shot of this.listShots(project)) {
			if ((shot.refs ?? []).includes(assetId)) users.push(`${shot.id} 的参考图`);
			if (shot.frames?.first === assetId) users.push(`${shot.id} 的首帧`);
			if (shot.frames?.last === assetId) users.push(`${shot.id} 的尾帧`);
		}
		if (users.length > 0) {
			throw Object.assign(new Error(`素材仍被使用,不能删除:${users.slice(0, 6).join("、")}`), { code: "in-use" });
		}
		const abs = path.resolve(this.projectDir(project), meta.path);
		const root = path.resolve(this.projectDir(project));
		if (!(abs === root || abs.startsWith(`${root}${path.sep}`))) {
			throw Object.assign(new Error("这是系列库里的共用素材,不能在这里删除"), { code: "series-asset" });
		}
		if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
		// 从实体的候选里摘掉(只改本地实体,系列库实体不动)
		for (const kind of KINDS) {
			for (const entity of this.listEntities(project)) {
				if (entity.kind !== kind || !(entity.candidates ?? []).includes(assetId)) continue;
				const next = { ...entity, candidates: entity.candidates.filter((id) => id !== assetId) };
				delete next.files;
				writeJsonAtomic(this.entityPath(project, kind, entity.id), next);
			}
		}
		delete manifest[assetId];
		this.writeManifest(project, manifest);
		this.touchProject(project);
		return { assetId, removed: true };
	}

	/**
	 * 整份槽位列表写回:images 是实体 id 数组(参考图),audios 是实体 id 数组(音色)。
	 * 用数组而不是逐条命令,加/减/换序都是一次写盘,不会写一半。
	 */
	setShotSlots(project, { shotId, images, audios }) {
		const shot = this.getShot(project, shotId);
		if (Array.isArray(images)) {
			const list = images.filter((id) => typeof id === "string" && id.trim() !== "").slice(0, 9);
			shot.refMap = list;
			shot.refs = [];
		}
		if (Array.isArray(audios)) shot.audioRefs = audios.filter((id) => typeof id === "string" && id.trim() !== "").slice(0, 3);
		shot.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		this.touchProject(project);
		return { shotId: shot.id, refMap: shot.refMap ?? [], audioRefs: shot.audioRefs ?? [] };
	}

	/** 把某一镜的第 N 个参考槽换成指定实体(改 refMap,并清掉钉死的 refs)。 */
	setShotSlot(project, { shotId, index, entityId }) {
		const at = Number(index);
		if (!Number.isInteger(at) || at < 1 || at > 9) throw badRequest("槽位编号必须是 1–9");
		if (typeof entityId !== "string" || entityId.trim() === "") throw badRequest("entityId 不能为空");
		const shot = this.getShot(project, shotId);
		const slots = Array.isArray(shot.refMap) ? [...shot.refMap] : [];
		while (slots.length < at) slots.push("");
		slots[at - 1] = entityId.trim();
		shot.refMap = slots.filter((value, offset) => value || offset < at);
		shot.refs = [];
		shot.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		this.touchProject(project);
		return { shotId: shot.id, refMap: shot.refMap };
	}

	/** 设置某分镜的首/尾帧与参考图槽位;传 null 表示清空(首帧回落到实体基准)。 */
	setShotFrames(project, { shotId, first, last, refs }) {
		const shot = this.getShot(project, shotId);
		shot.frames = { first: first === undefined ? shot.frames?.first ?? null : first, last: last === undefined ? shot.frames?.last ?? null : last };
		if (Array.isArray(refs)) {
			shot.refs = refs.map((value) => (value === null || value === "" ? null : String(value))).slice(0, 9);
		}
		shot.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		this.touchProject(project);
		return shot;
	}

	/** 批量替换分镜(一键生成分镜):旧分镜删除,新分镜按给定顺序建好并进剪辑列表。 */
	/** 整份参考槽写回:按实体 id 有序数组,钉死的 refs 一并清空。 */
	setShotRefMap(project, { shotId, refMap }) {
		const shot = this.getShot(project, shotId);
		const list = (Array.isArray(refMap) ? refMap : []).filter((id) => typeof id === "string" && id.trim() !== "").slice(0, 9);
		shot.refMap = list;
		shot.refs = [];
		shot.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		this.touchProject(project);
		return { shotId: shot.id, refMap: shot.refMap };
	}

	replaceShots(project, shotInputs) {
		if (!Array.isArray(shotInputs) || shotInputs.length === 0) throw badRequest("分镜列表为空");
		for (const shot of this.listShots(project)) {
			fs.rmSync(path.join(this.shotDir(project), `${shot.id}.json`), { force: true });
		}
		const created = shotInputs.map((input) => this.upsertShot(project, { ...input, id: undefined }));
		this.saveEdit(project, { id: "ep01", name: "正片", items: created.map((shot) => ({ shot: shot.id, render: null, in: 0, out: null })) });
		this.touchProject(project);
		return created;
	}

	setCanonical(project, { entityId, assetId, kind }) {
		const kinds = kind ? [kind] : KINDS;
		for (const k of kinds) {
			const file = this.entityPath(project, k, entityId);
			const entity = readJson(file, null);
			if (!entity) continue;
			const manifest = this.readManifest(project);
			if (!manifest[assetId]) throw notFound(`素材 ${assetId}`);
			entity.canonical = assetId;
			if (!entity.candidates.includes(assetId)) entity.candidates.push(assetId);
			writeJsonAtomic(file, entity);
			this.touchProject(project);
			return entity;
		}
		throw notFound(`实体 ${entityId}`);
	}

	/** 校验 manifest:缺失、哈希不符、以及被分镜引用却不存在的情况。 */
	verifyAssets(project) {
		const manifest = this.readManifest(project);
		const missing = [];
		const mismatched = [];
		for (const [assetId, meta] of Object.entries(manifest)) {
			const file = path.join(this.projectDir(project), meta.path);
			if (!fs.existsSync(file)) {
				missing.push({ assetId, path: meta.path });
				continue;
			}
			if (sha256File(file) !== meta.sha256) mismatched.push({ assetId, path: meta.path });
		}
		const referenced = new Set();
		for (const entity of this.listEntities(project)) {
			if (entity.canonical) referenced.add(entity.canonical);
		}
		const absent = [...referenced].filter((id) => !manifest[id]);
		return {
			ok: missing.length === 0 && mismatched.length === 0 && absent.length === 0,
			total: Object.keys(manifest).length,
			missing,
			mismatched,
			unregistered: absent,
		};
	}

	/* ---------- 渲染记录 ---------- */

	renderDir(project, shotId) {
		return path.join(this.projectDir(project), "renders", shotId);
	}

	listRenders(project, shotId) {
		const dir = this.renderDir(project, shotId);
		let files = [];
		try {
			files = fs.readdirSync(dir).filter((f) => /^r-[0-9a-f]+\.json$/.test(f));
		} catch {
			return [];
		}
		const out = [];
		for (const file of files) {
			try {
				const record = readJson(path.join(dir, file));
				if (record?.render_id) out.push(record);
			} catch {
				/* 跳过坏记录 */
			}
		}
		return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
	}

	/** 最终调用请求(与渲染记录同目录,单独文件,便于直接打开看)。 */
	saveRenderRequest(project, shotId, renderId, request) {
		const dir = this.renderDir(project, shotId);
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `${renderId}.request.json`);
		writeJsonAtomic(file, request);
		return file;
	}

	readRenderRequest(project, shotId, renderId) {
		const file = path.join(this.renderDir(project, shotId), `${renderId}.request.json`);
		try {
			return readJson(file, null);
		} catch {
			return null;
		}
	}

	saveRender(project, shotId, record) {
		const dir = this.renderDir(project, shotId);
		fs.mkdirSync(dir, { recursive: true });
		writeJsonAtomic(path.join(dir, `${record.render_id}.json`), record);
		return record;
	}

	setActiveRender(project, shotId, renderId, state) {
		const shot = this.getShot(project, shotId);
		shot.active_render = renderId;
		shot.state = state ?? (renderId ? "rendered" : shot.state);
		shot.updatedAt = new Date().toISOString();
		writeJsonAtomic(path.join(this.shotDir(project), `${shot.id}.json`), shot);
		return shot;
	}

	/* ---------- recipe ---------- */

	listRecipes(project) {
		const out = [];
		for (const dir of [this.recipesDir(null), project ? this.recipesDir(project) : null]) {
			if (!dir) continue;
			let files = [];
			try {
				files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
			} catch {
				continue;
			}
			for (const file of files) {
				try {
					const recipe = readJson(path.join(dir, file));
					if (recipe?.id) out.push({ ...recipe, _dir: dir, _file: file });
				} catch {
					/* 跳过坏 recipe */
				}
			}
		}
		return out;
	}

	/** 项目内同名 recipe 覆盖全局;返回去重后的列表。 */
	resolveRecipes(project) {
		const map = new Map();
		for (const recipe of this.listRecipes(project)) map.set(recipe.id, recipe);
		return [...map.values()];
	}

	getRecipe(project, recipeId) {
		const found = this.resolveRecipes(project).find((r) => r.id === recipeId);
		if (!found) throw notFound(`recipe ${recipeId}`);
		return found;
	}

	saveRecipe(recipe, project) {
		if (!recipe?.id || !/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(recipe.id)) throw badRequest("recipe id 非法");
		if (!recipe.kind || !["t2i", "t2v", "i2v", "r2v"].includes(recipe.kind)) throw badRequest("recipe kind 非法");
		const dir = this.recipesDir(project);
		fs.mkdirSync(dir, { recursive: true });
		const clean = { ...recipe, revision: Number(recipe.revision) || 1, updatedAt: new Date().toISOString() };
		delete clean._dir;
		delete clean._file;
		writeJsonAtomic(path.join(dir, `${recipe.id}.json`), clean);
		return clean;
	}
}

/** 分辨率:接受 {width,height} 或 "1280x720";缺省按画幅给 720p。 */
export function normalizeResolution(value, aspect = "16:9") {
	if (value && typeof value === "object" && Number(value.width) > 0 && Number(value.height) > 0) {
		return { width: Math.round(Number(value.width)), height: Math.round(Number(value.height)), label: `${Math.round(Number(value.width))}x${Math.round(Number(value.height))}` };
	}
	if (typeof value === "string" && /^\d{2,5}\s*[x×*]\s*\d{2,5}$/.test(value.trim())) {
		const [width, height] = value.split(/[x×*]/).map((part) => Math.round(Number(part)));
		return { width, height, label: `${width}x${height}` };
	}
	const presets = { "9:16": { width: 720, height: 1280 }, "1:1": { width: 1024, height: 1024 }, "4:5": { width: 864, height: 1080 }, "16:9": { width: 1280, height: 720 } };
	const preset = presets[aspect] ?? presets["16:9"];
	return { ...preset, label: `${preset.width}x${preset.height}` };
}

/**
 * 把剧本切成镜头(确定性,不依赖模型):
 * 优先按 `## ` 场景标题切;没有标题就按空行分段;每段一镜。
 */
export function splitScript(text, { fallbackDuration = 5 } = {}) {
	const source = String(text ?? "").replace(/\r\n/g, "\n").trim();
	if (source === "") return [];
	const heading = /^#{2,3}\s+(.+)$/gm;
	const marks = [...source.matchAll(heading)];
	let sections;
	if (marks.length >= 2) {
		sections = [];
		for (let i = 0; i < marks.length; i += 1) {
			const start = marks[i].index;
			const end = i + 1 < marks.length ? marks[i + 1].index : source.length;
			const body = source.slice(start, end).trim();
			sections.push({ title: marks[i][1].trim(), body });
		}
	} else {
		sections = source
			.split(/\n\s*\n/)
			.map((block) => block.trim())
			.filter((block) => block !== "" && !block.startsWith("#"))
			.map((block) => ({ title: "", body: block }));
	}
	return sections.slice(0, 60).map((section, index) => {
		const plain = section.body
			.split("\n")
			.filter((line) => !line.startsWith("#"))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		const firstSentence = (plain.match(/[^。!?;.!?]{4,60}/)?.[0] ?? plain.slice(0, 60)).trim();
		return {
			label: section.title || `镜头 ${index + 1}`,
			beat: firstSentence,
			// 场景标题本身是重要的画面上下文,要带进提示词
			prompt: { positive: (section.title ? `${section.title}。` : "") + plain.slice(0, 400), negative: "" },
			shot: { duration: fallbackDuration },
			cast: [],
			loc: "",
			props: [],
		};
	});
}

/** 只挑分镜的可写字段,防止调用方覆盖 id/createdAt 等。 */
function pickShot(input) {
	const out = {};
	// 中文输入法打出来的是全角 ＠,统一成半角,否则 @角色 不会被识别
	const normalizeAt = (value) => (typeof value === "string" ? value.replace(/[＠﹫]/g, "@") : value);
	if (input.prompt && typeof input.prompt === "object") {
		input = {
			...input,
			prompt: { ...input.prompt, positive: normalizeAt(input.prompt.positive ?? ""), negative: normalizeAt(input.prompt.negative ?? "") },
		};
	}
	if (Array.isArray(input.dialogue)) {
		input = { ...input, dialogue: input.dialogue.map((item) => ({ ...item, speaker: normalizeAt(item?.speaker ?? ""), line: normalizeAt(item?.line ?? "") })) };
	}

	for (const key of ["label", "beat", "shot", "cast", "loc", "props", "style", "prompt", "recipe", "params", "base_script", "overrides", "state", "continuity", "active_render", "frames", "detail", "refs", "dialogue", "refMap", "locked"]) {
		if (input[key] !== undefined) out[key] = input[key];
	}
	return out;
}

export { SHOT_STATES, safeName, nextId, mimeOf, assertInside, writeFileAtomic, writeJsonAtomic, readJson };
