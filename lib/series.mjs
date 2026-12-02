/**
 * 系列(Series):一个系列有自己的角色/场景/道具/风格库,下面挂多集(episode)。
 * 一集 = 一个现有项目(project.json 里带 series 字段)。
 * 目录:~/.dsh/video-factory/series/<seriesId>/{series.json, library/{cast,locs,props,style}/...}
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const KINDS = ["cast", "locs", "props", "style"];

function readJson(file, fallback = null) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
}

function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function newId(prefix) {
	return `${prefix}-${crypto.randomBytes(3).toString("hex")}`;
}

function copyDir(src, dest) {
	fs.mkdirSync(dest, { recursive: true });
	for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
		const from = path.join(src, entry.name);
		const to = path.join(dest, entry.name);
		if (entry.isDirectory()) copyDir(from, to);
		else fs.copyFileSync(from, to);
	}
}

export class SeriesStore {
	constructor(root) {
		// 和 VideoStore 一致:把开头的 ~ 展开,否则会建出字面量 "~" 目录
		this.root = path.resolve(String(root).replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
	}

	seriesRoot() {
		return path.join(this.root, "series");
	}

	dir(id) {
		return path.join(this.seriesRoot(), id);
	}

	file(id) {
		return path.join(this.dir(id), "series.json");
	}

	libraryDir(id, kind) {
		return path.join(this.dir(id), "library", kind);
	}

	list() {
		const root = this.seriesRoot();
		if (!fs.existsSync(root)) return [];
		const out = [];
		for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const series = readJson(path.join(root, entry.name, "series.json"));
			if (series?.id) out.push(series);
		}
		return out.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
	}

	get(id) {
		const series = readJson(this.file(id));
		if (!series?.id) return null;
		return series;
	}

	create({ name, description = "", style = null, defaults = {} }) {
		if (!name) throw new Error("系列需要一个名字");
		const id = newId("s");
		const series = {
			id,
			name,
			description,
			style: style ?? { prompt: "", refs: [] },
			defaults,
			episodes: [],
			createdAt: new Date().toISOString(),
		};
		writeJson(this.file(id), series);
		for (const kind of KINDS) fs.mkdirSync(this.libraryDir(id, kind), { recursive: true });
		return series;
	}

	update(id, patch) {
		const series = this.get(id);
		if (!series) throw new Error(`系列不存在: ${id}`);
		const next = { ...series, ...patch, id: series.id, updatedAt: new Date().toISOString() };
		writeJson(this.file(id), next);
		return next;
	}

	addEpisode(id, projectId) {
		const series = this.get(id);
		if (!series) throw new Error(`系列不存在: ${id}`);
		if (!series.episodes.includes(projectId)) series.episodes.push(projectId);
		writeJson(this.file(id), series);
		return series;
	}

	/** 把某个项目 assets/<kind>/<entityId>/ 整目录复制进系列库。 */
	importEntityFromProject(seriesId, kind, entityDir) {
		const dest = path.join(this.libraryDir(seriesId, kind), path.basename(entityDir));
		if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
		copyDir(entityDir, dest);
		return dest;
	}

	/** 把系列库整目录复制进项目(新集继承素材时用)。 */
	copyLibraryToProject(seriesId, projectDir) {
		let copied = 0;
		for (const kind of KINDS) {
			const src = this.libraryDir(seriesId, kind);
			if (!fs.existsSync(src)) continue;
			for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				copyDir(path.join(src, entry.name), path.join(projectDir, "assets", kind, entry.name));
				copied += 1;
			}
		}
		return copied;
	}

	/**
	 * 用"引用"的方式把系列库挂进项目:每个实体建一个相对软链,不复制任何文件。
	 * 系列库改了,所有集立刻看到(同一份文件)。
	 */
	linkLibraryToProject(seriesId, projectDir) {
		const manifestFile = path.join(projectDir, "assets", "manifest.json");
		const manifest = readJson(manifestFile, {}) ?? {};
		let linked = 0;
		for (const kind of KINDS) {
			const srcRoot = this.libraryDir(seriesId, kind);
			if (!fs.existsSync(srcRoot)) continue;
			for (const entry of fs.readdirSync(srcRoot, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const src = path.join(srcRoot, entry.name);
				const dest = path.join(projectDir, "assets", kind, entry.name);
				fs.mkdirSync(path.dirname(dest), { recursive: true });
				if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
				fs.symlinkSync(path.relative(path.dirname(dest), src), dest, "dir");
				// 把库里的图片登记进项目 manifest(路径指回库),渲染才能解析到文件
				for (const file of fs.readdirSync(src)) {
					if (!/\.(png|jpe?g|webp)$/i.test(file)) continue;
					const assetId = path.basename(file, path.extname(file));
					if (manifest[assetId]) continue;
					const abs = path.join(src, file);
					const stat = fs.statSync(abs);
					manifest[assetId] = {
						sha256: crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex"),
						bytes: stat.size,
						mime: file.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg",
						path: path.relative(projectDir, abs),
						source: "series",
						at: new Date().toISOString(),
					};
				}
				linked += 1;
			}
		}
		fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
		writeJson(manifestFile, manifest);
		return linked;
	}

	libraryEntities(seriesId) {
		const out = [];
		for (const kind of KINDS) {
			const dir = this.libraryDir(seriesId, kind);
			if (!fs.existsSync(dir)) continue;
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const entity = readJson(path.join(dir, entry.name, "entity.json"));
				if (entity?.id) out.push({ ...entity, kind });
			}
		}
		return out;
	}
}

export { KINDS as SERIES_KINDS };
