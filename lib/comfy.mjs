/**
 * lib/comfy.mjs — ComfyUI HTTP 客户端(设计文档 §10 / §11)。
 *
 * 只依赖 fetch,不依赖 cordis,便于离线测试(测试里注入 stub fetch / 本地 http 服务)。
 *
 * 关键约束:
 *  - `/prompt` 只接受 API 格式(节点 id → {class_type, inputs});
 *  - 视频任务耗时长,调用方必须走「submit → 轮询 history」,不要同步等;
 *  - ComfyUI 单队列,submit 返回的 queue 位置要透出给 UI。
 */
export class ComfyError extends Error {
	constructor(code, message, detail) {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

const trimSlash = (url) => String(url).replace(/\/+$/, "");

export class ComfyClient {
	constructor({ baseUrl = "http://127.0.0.1:8188", timeoutMs = 20000, fetchImpl } = {}) {
		this.baseUrl = trimSlash(baseUrl);
		this.timeoutMs = timeoutMs;
		this.fetchImpl = fetchImpl ?? globalThis.fetch;
		this.clientId = `dsh-video-${Math.random().toString(36).slice(2, 10)}`;
	}

	async request(pathname, { method = "GET", body, timeoutMs } = {}) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
		try {
			const response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
				method,
				headers: body === undefined ? undefined : { "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: controller.signal,
			});
			if (!response.ok) {
				const text = await response.text().catch(() => "");
				throw new ComfyError("http", `ComfyUI ${method} ${pathname} 返回 ${response.status}`, text.slice(0, 800));
			}
			const type = response.headers?.get?.("content-type") ?? "";
			if (type.includes("application/json")) return await response.json();
			return await response.arrayBuffer();
		} catch (error) {
			if (error instanceof ComfyError) throw error;
			if (error?.name === "AbortError") throw new ComfyError("timeout", `ComfyUI 请求超时: ${pathname}`);
			throw new ComfyError("unreachable", `连不上 ComfyUI(${this.baseUrl}): ${String(error?.message ?? error)}`);
		} finally {
			clearTimeout(timer);
		}
	}

	async stats() {
		return await this.request("/system_stats", { timeoutMs: 5000 });
	}

	async objectInfo() {
		return await this.request("/object_info", { timeoutMs: 60000 });
	}

	async queue() {
		return await this.request("/queue", { timeoutMs: 5000 });
	}

	/** 列出 ComfyUI 里保存的工作流(UI 或 API 格式都需要人工确认,见 §10.7)。 */
	async listWorkflows() {
		const raw = await this.request("/userdata?dir=workflows&recurse=true&split=false", { timeoutMs: 8000 });
		const list = Array.isArray(raw) ? raw : [];
		return list.filter((name) => String(name).endsWith(".json"));
	}

	async submit(promptGraph, { extraData } = {}) {
		if (!promptGraph || Object.keys(promptGraph).length === 0) {
			throw new ComfyError("bad-prompt", "工作流为空");
		}
		const payload = { prompt: promptGraph, client_id: this.clientId };
		if (extraData !== undefined) payload.extra_data = extraData;
		const result = await this.request("/prompt", { method: "POST", body: payload, timeoutMs: 30000 });
		if (!result?.prompt_id) {
			throw new ComfyError("rejected", "ComfyUI 拒绝了该工作流", JSON.stringify(result).slice(0, 800));
		}
		return { promptId: result.prompt_id, number: result.number, nodeErrors: result.node_errors ?? null };
	}

	async history(promptId) {
		const all = await this.request(`/history/${encodeURIComponent(promptId)}`, { timeoutMs: 15000 });
		return all?.[promptId] ?? null;
	}

	/** 取消一个任务:先尝试从队列删除,再中断当前执行。 */
	async cancel(promptId) {
		const results = [];
		if (promptId) {
			results.push(await this.request("/queue", { method: "POST", body: { delete: [promptId] }, timeoutMs: 5000 }).catch(() => null));
		}
		results.push(await this.request("/interrupt", { method: "POST", body: {}, timeoutMs: 5000 }).catch(() => null));
		return results;
	}

	async interrupt() {
		return await this.request("/interrupt", { method: "POST", body: {}, timeoutMs: 5000 });
	}

	/** 轮询直到完成/失败/超时。onTick 收到 { state, queue, elapsed }。 */
	async waitFor(promptId, { timeoutMs = 30 * 60 * 1000, intervalMs = 1500, onTick, signal } = {}) {
		const started = Date.now();
		let lastQueue = null;
		let seenInQueue = false;
		let missingTicks = 0;
		for (;;) {
			if (signal?.aborted) throw new ComfyError("cancelled", "已取消");
			const entry = await this.history(promptId);
			if (entry?.status?.completed || entry?.outputs !== undefined) {
				return entry;
			}
			if (entry?.status?.status_str === "error") {
				throw new ComfyError("execution", "ComfyUI 执行失败", JSON.stringify(entry.status).slice(0, 1200));
			}
			if (!entry) {
				const q = await this.queue().catch(() => null);
				lastQueue = q ? measureQueue(q, promptId) : null;
				// 任务被 interrupt/删除后会同时从队列和历史里消失,不能一直等到超时
				if (q) {
					const queued = (q.queue_running ?? []).some((row) => row[1] === promptId) || (q.queue_pending ?? []).some((row) => row[1] === promptId);
					if (queued) {
						seenInQueue = true;
						missingTicks = 0;
					} else if (seenInQueue || missingTicks > 0) {
						missingTicks += 1;
						if (missingTicks >= 4) throw new ComfyError("gone", "任务已从 ComfyUI 队列消失(可能被中断)");
					} else {
						missingTicks = 1;
					}
				}
			}
			if (Date.now() - started > timeoutMs) {
				throw new ComfyError("timeout", `任务 ${promptId} 超时`);
			}
			await onTick?.({ queue: lastQueue, elapsed: Date.now() - started });
			await new Promise((resolve) => setTimeout(resolve, intervalMs));
		}
	}

	/** 下载一个输出文件,返回 Buffer。 */
	async download({ filename, subfolder = "", type = "output" }) {
		const query = new URLSearchParams({ filename, subfolder, type });
		const buffer = await this.request(`/view?${query.toString()}`, { timeoutMs: 120000 });
		return Buffer.from(buffer);
	}

	async uploadImage(buffer, { filename, subfolder = "", overwrite = true } = {}) {
		const form = new FormData();
		form.append("image", new Blob([buffer]), filename);
		form.append("overwrite", String(overwrite));
		if (subfolder) form.append("subfolder", subfolder);
		// 这里以前直接 fetch,ComfyUI 没起时抛的是 Node 的 "fetch failed",
		// 界面上只能看到「操作失败: fetch failed」,完全不知道是连不上 ComfyUI
		let response;
		try {
			response = await this.fetchImpl(`${this.baseUrl}/upload/image`, { method: "POST", body: form });
		} catch (error) {
			throw new ComfyError("unreachable", `连不上 ComfyUI(${this.baseUrl}),请先启动它:${String(error?.message ?? error)}`);
		}
		if (!response.ok) throw new ComfyError("upload", `上传图片失败: ${response.status}`);
		return await response.json();
	}
}

/** 在 /queue 结果里找这个 prompt 的位置。 */
export function measureQueue(queue, promptId) {
	const running = Array.isArray(queue?.queue_running) ? queue.queue_running : [];
	const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : [];
	const isMe = (row) => Array.isArray(row) && row[1] === promptId;
	if (running.some(isMe)) return { position: 0, running: running.length, pending: pending.length };
	const index = pending.findIndex(isMe);
	if (index >= 0) return { position: index + 1, running: running.length, pending: pending.length };
	return null;
}

/**
 * 把 recipe 的参数映射落到工作流图上(纯函数,便于测试)。
 *
 * @param {object} graph   API 格式工作流(节点 id → {class_type, inputs})
 * @param {object} recipe  { params: { prompt: "302.inputs.text", ... } }
 * @param {object} values  { prompt, negative, seed, width, height, frames, fps, firstFrame, ... }
 * @returns {{ graph: object, applied: string[], missing: string[], ignored: string[] }}
 */
export function applyRecipe(graph, recipe, values = {}) {
	const next = structuredClone(graph);
	const mapping = recipe?.params ?? {};
	const applied = [];
	const missing = [];
	const ignored = [];
	for (const [key, target] of Object.entries(mapping)) {
		const value = values[key];
		if (value === undefined || value === null) {
			if (Array.isArray(recipe?.needs) && recipe.needs.includes(key)) missing.push(key);
			continue;
		}
		const [nodeId, input] = splitTarget(target);
		const node = next[nodeId];
		if (!node) {
			ignored.push(`${key} → ${target}(节点不存在)`);
			continue;
		}
		node.inputs = node.inputs ?? {};
		node.inputs[input] = value;
		applied.push(`${key} → ${target}`);
	}
	// needs 里声明了但根本没映射的,也算缺失
	for (const key of recipe?.needs ?? []) {
		if (!(key in mapping) && (values[key] === undefined || values[key] === null)) missing.push(key);
	}
	return { graph: next, applied, missing: [...new Set(missing)], ignored };
}

/** "302.inputs.text" → ["302", "text"];也接受 "302.text"。 */
export function splitTarget(target) {
	const match = /^([^.]+)\.(?:inputs\.)?([^.]*)$/.exec(String(target));
	if (!match) throw new ComfyError("bad-recipe", `参数映射格式非法: ${target}`);
	return [match[1], match[2]];
}

/** 从 history 里收集所有输出文件。 */
export function collectOutputs(entry) {
	const files = [];
	const outputs = entry?.outputs ?? {};
	for (const [nodeId, value] of Object.entries(outputs)) {
		for (const key of ["gifs", "videos", "images", "audio"]) {
			for (const file of value?.[key] ?? []) {
				if (!file?.filename) continue;
				files.push({
					nodeId,
					kind: key === "gifs" || key === "videos" ? "video" : key,
					filename: file.filename,
					subfolder: file.subfolder ?? "",
					type: file.type ?? "output",
				});
			}
		}
	}
	return files.sort((a, b) => kindRank(a.kind) - kindRank(b.kind));
}

/** 视频优先、其次图片/音频:调用方取第一个通常就是要交付的那个。 */
function kindRank(kind) {
	if (kind === "video") return 0;
	if (kind === "images") return 1;
	return 2;
}

/** 参数指纹:recipe 版本 + 参数 + 输入素材,决定 render_id 与缓存命中(§10.9)。 */
export function renderFingerprint({ recipeId, revision, sha256, values, inputs }) {
	const payload = JSON.stringify({
		recipe: recipeId,
		revision: Number(revision) || 1,
		workflow: sha256 ?? "",
		values: sortObject(values ?? {}),
		inputs: sortObject(inputs ?? {}),
	});
	// 用一条轻量哈希(node:crypto 之外的稳定实现),避免额外依赖
	let h1 = 0x811c9dc5;
	let h2 = 0x1000193;
	for (let i = 0; i < payload.length; i += 1) {
		const code = payload.charCodeAt(i);
		h1 = (h1 ^ code) * 16777619 >>> 0;
		h2 = (h2 + code * (i + 7)) >>> 0;
	}
	return `r-${h1.toString(16).padStart(8, "0").slice(0, 4)}${h2.toString(16).padStart(8, "0").slice(0, 4)}`;
}

function sortObject(value) {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(sortObject);
	const out = {};
	for (const key of Object.keys(value).sort()) out[key] = sortObject(value[key]);
	return out;
}
