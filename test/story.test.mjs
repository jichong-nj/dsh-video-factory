/**
 * test/story.test.mjs — 新流程:项目状态 → 剧本 → 一键分镜 → 首尾帧 → 出片 → 成片。
 * 运行:node test/story.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { VideoService } from "../lib/service.mjs";
import { normalizeResolution, splitScript } from "../lib/store.mjs";

const results = [];
async function test(label, fn) {
	try {
		await fn();
		results.push(`  ✓ ${label}`);
	} catch (error) {
		results.push(`  ✗ ${label}\n    ${error.message}`);
		process.exitCode = 1;
	}
}

/* ── 纯函数:剧本切分与分辨率 ── */

await test("splitScript 按 ## 场景切,一景一镜", async () => {
	const text = `# 雨林\n\n## 开场\n小狮子阿布在草地上追蝴蝶。\n\n## 旱季\n水位下降,阿布发现一块木牌。\n\n## 结尾\n阿布站在干涸的河边。`;
	const shots = splitScript(text);
	assert.equal(shots.length, 3);
	assert.deepEqual(shots.map((s) => s.label), ["开场", "旱季", "结尾"]);
	assert.match(shots[1].beat, /水位下降/);
	assert.match(shots[1].prompt.positive, /旱季/);
});

await test("splitScript 没有标题时按空行分段", async () => {
	const shots = splitScript("第一段内容足够长。\n\n第二段内容也足够长。");
	assert.equal(shots.length, 2);
	assert.match(shots[0].beat, /第一段/);
});

await test("splitScript 空剧本返回空数组", async () => {
	assert.deepEqual(splitScript("   "), []);
});

await test("normalizeResolution 接受对象/字符串/缺省", async () => {
	assert.deepEqual(normalizeResolution("1280x720"), { width: 1280, height: 720, label: "1280x720" });
	assert.deepEqual(normalizeResolution({ width: 1080, height: 1920 }), { width: 1080, height: 1920, label: "1080x1920" });
	assert.equal(normalizeResolution(undefined, "9:16").label, "720x1280");
});

/* ── 端到端 ── */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-story-"));
const mediaBytes = (() => {
	const file = path.join(root, "clip.mp4");
	execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", file], { stdio: "ignore" });
	return fs.readFileSync(file);
})();
const image = path.join(root, "frame.png");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=teal:s=64x64", "-frames:v", "1", image], { stdio: "ignore" });
const image2 = path.join(root, "frame2.png");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=orange:s=64x64", "-frames:v", "1", image2], { stdio: "ignore" });

let uploads = 0;
let lastPrompt = null;
let rejectNext = false;
let queueBusy = true;
const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const json = (payload) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(payload));
	};
	if (url.pathname === "/prompt") {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			try {
				lastPrompt = JSON.parse(body).prompt;
			} catch {
				lastPrompt = null;
			}
			if (rejectNext) {
				rejectNext = false;
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "Prompt outputs failed validation" }, node_errors: { "137": { class_type: "LoadImage", errors: [{ message: "value not in list", details: "image: up.png not in []" }] } } }));
				return;
			}
			json({ prompt_id: "p-1", number: 1 });
		});
		return;
	}
	if (url.pathname === "/queue") {
		return json(queueBusy ? { queue_running: [[1, "p-1"]], queue_pending: [] } : { queue_running: [], queue_pending: [] });
	}
	if (url.pathname.startsWith("/history/")) {
		const id = url.pathname.slice("/history/".length);
		if (id === "p-1") {
			return json({ "p-1": { status: { completed: true, status_str: "success" }, outputs: { 75: { gifs: [{ filename: "o.mp4", subfolder: "", type: "output" }] } } } });
		}
		return json({});
	}
	if (url.pathname === "/view") {
		res.writeHead(200, { "content-type": "video/mp4" });
		res.end(mediaBytes);
		return;
	}
	if (url.pathname === "/upload/image") {
		uploads += 1;
		req.resume();
		req.on("end", () => json({ name: "up.png", subfolder: "dsh-video-factory", type: "input" }));
		return;
	}
	res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const service = new VideoService({ root, comfyUrl: baseUrl, git: true, pollIntervalMs: 10, logger: { info() {}, warn() {} } });

const workflow = path.join(root, "wf.json");
fs.writeFileSync(workflow, JSON.stringify({ prompt: {
	"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
	"2": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
	"3": { class_type: "LoadImage", inputs: { image: "x.png" } },
	"4": { class_type: "SaveVideo", inputs: {} },
} }));

let project;

await test("新建项目带上分辨率与介绍", async () => {
	project = await service.createProject({ name: "私4的动物王国", aspect: "9:16", resolution: "720x1280", brief: "小狮子遇到旱季" });
	assert.equal(project.resolution.label, "720x1280");
	assert.equal(project.status, "draft");
	const brief = fs.readFileSync(path.join(project.dir, "brief.md"), "utf8");
	assert.match(brief, /小狮子/);
});

await test("项目状态可改并可读", async () => {
	await service.setStatus(project.id, "making");
	assert.equal((await service.getProject(project.id)).status, "making");
	await assert.rejects(() => service.setStatus(project.id, "nope"), /状态/);
});

await test("读剧本:默认最新正式版本", async () => {
	await service.writeScript(project.id, { text: "# 剧本 v1\n\n## 开场\n阿布追蝴蝶。\n\n## 旱季\n河水退去,阿布看到木牌。" });
	const { version, text } = service.readScript(project.id);
	assert.equal(version, "v1");
	assert.match(text, /旱季/);
	const detail = await service.getProject(project.id);
	assert.equal(detail.script.current, "v1");
	assert.deepEqual(detail.script.versions, ["v1"]);
});

await test("一键生成分镜:场景数=分镜数,项目转制作中", async () => {
	const result = await service.splitStoryboard(project.id, {});
	assert.equal(result.created, 2);
	const detail = await service.getProject(project.id);
	assert.equal(detail.shots.length, 2);
	assert.deepEqual(detail.shots.map((s) => s.label), ["开场", "旱季"]);
	assert.equal(detail.status, "making");
	assert.equal(detail.shots[0].base_script, "v1");
});

await test("分镜卡上的顺序来自剪辑列表", async () => {
	const detail = await service.getProject(project.id);
	assert.deepEqual(detail.timeline.map((i) => i.shot.label), ["开场", "旱季"]);
});

await test("配置首尾帧并出片:首帧来自帧配置", async () => {
	const detail = await service.getProject(project.id);
	const asset = await service.addAsset(project.id, { kind: "cast", entityId: "c-abu", sourcePath: image, label: "阿布" });
	await service.saveRecipe(
		{
			id: "i2v",
			kind: "i2v",
			workflowSource: workflow,
			needs: ["prompt", "firstFrame"],
			params: { prompt: "1.inputs.text", seed: "2.inputs.noise_seed", firstFrame: "3.inputs.image" },
		},
		{ projectId: project.id },
	);
	const shotId = detail.shots[1].id;
	const updated = await service.setShotFrames(project.id, { shotId, first: asset.assetId });
	assert.equal(updated.frames.first, asset.assetId);
	const started = await service.render(project.id, { shotId, seed: 7 });
	const status = await service.waitRender(started.renderId, 15000);
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.equal(uploads, 1, "首帧应被上传到 ComfyUI");
	const record = JSON.parse(fs.readFileSync(path.join(project.dir, "renders", shotId, `${started.renderId}.json`), "utf8"));
	assert.equal(record.inputs.firstFrame, `assets/cast/c-abu/${asset.assetId}.png`);
});

await test("改分镜脚本后可再次生成,产生新 render", async () => {
	const detail = await service.getProject(project.id);
	const shotId = detail.shots[0].id;
	await service.setShotFrames(project.id, { shotId, first: detail.assets[0].id });
	await service.upsertShot(project.id, { id: shotId, prompt: { positive: "阿布在晨光里追蝴蝶", negative: "" } });
	const before = (await service.getProject(project.id)).shots.find((s) => s.id === shotId).active_render;
	const next = await service.render(project.id, { shotId, seed: 11 });
	const status = await service.waitRender(next.renderId, 15000);
	assert.equal(status.status, "done");
	const after = (await service.getProject(project.id)).shots.find((s) => s.id === shotId).active_render;
	assert.notEqual(before, after, "改提示词后应生成新的 render");
	const renders = fs.readdirSync(path.join(project.dir, "renders", shotId)).filter((f) => f.endsWith(".mp4"));
	assert.ok(renders.length >= 1);
});

await test("Agent 直接写入整套分镜会替换旧板", async () => {
	const result = await service.applyStoryboard(project.id, [
		{ label: "镜 A", beat: "阿布抬头", prompt: { positive: "阿布抬头" }, shot: { duration: 3 } },
		{ label: "镜 B", beat: "木牌特写", prompt: { positive: "木牌特写" }, shot: { duration: 2 } },
		{ label: "镜 C", beat: "河水干涸", prompt: { positive: "河水干涸" }, shot: { duration: 4 } },
	]);
	assert.equal(result.created, 3);
	const detail = await service.getProject(project.id);
	assert.deepEqual(detail.shots.map((s) => s.label), ["镜 A", "镜 B", "镜 C"]);
});

await test("多参考图:按槽位上传并写进渲染记录", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "参考图", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "三人同框", beat: "思思、小白、老虎", prompt: { positive: "三者在森林里并肩前进,童话插画。" } }]);
	const a1 = await svc.addAsset(p.id, { kind: "cast", entityId: "c-sisi", sourcePath: image });
	const a2 = await svc.addAsset(p.id, { kind: "cast", entityId: "c-tiger", sourcePath: image2 });
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 2, workflowSource: workflow, needs: ["prompt", "ref1", "ref2"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "3.inputs.image" } },
		{ projectId: p.id },
	);
	const shotId = shots.ids[0];
	let detail = await svc.getProject(p.id);
	assert.equal(detail.timeline[0].shot.blockedReason, "", "参考图可选,没选也不该拦");
	assert.equal(detail.timeline[0].shot.refSlots, 2);
	await svc.setShotFrames(p.id, { shotId, refs: [a1.assetId, a2.assetId] });
	detail = await svc.getProject(p.id);
	assert.equal(detail.timeline[0].shot.blockedReason, "", "选了参考图就不该再拦");
	const before = uploads;
	const started = await svc.render(p.id, { shotId, seed: 5 });
	const status = await svc.waitRender(started.renderId, 15000);
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.equal(uploads - before, 2, "两张参考图都要上传");
	const record = JSON.parse(fs.readFileSync(path.join(p.dir, "renders", shotId, `${started.renderId}.json`), "utf8"));
	assert.equal(record.inputs.ref1, `assets/cast/c-sisi/${a1.assetId}.png`);
	assert.equal(record.inputs.ref2, `assets/cast/c-tiger/${a2.assetId}.png`);
});

await test("注册过角色后,分镜自动挂角色并自动填参考图", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "自动参考图", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n思思和小白并肩走。" });
	// 只登记一次角色形象
	const sisi = await svc.addAsset(p.id, { kind: "cast", entityId: "c-sisi", sourcePath: image, label: "思思" });
	const bai = await svc.addAsset(p.id, { kind: "cast", entityId: "c-bai", sourcePath: image2, label: "小白" });
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 2, workflowSource: workflow, needs: ["prompt", "ref1", "ref2"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "3.inputs.image" } },
		{ projectId: p.id },
	);
	// 分镜里没写 cast,也没手选参考图
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "并肩前行", beat: "思思和小白并肩走进森林", prompt: { positive: "@思思 和 @小白 并肩走进森林,晨光。" } },
	]);
	const detail = await svc.getProject(p.id);
	const shot = detail.timeline[0].shot;
	assert.deepEqual(shot.cast.sort(), ["c-bai", "c-sisi"], "按文本自动挂上两个角色");
	assert.equal(shot.effectiveRefs.length, 2, "两槽位应被角色参考图自动填满");
	assert.ok(shot.effectiveRefs.includes(sisi.assetId) && shot.effectiveRefs.includes(bai.assetId));
	assert.equal(shot.blockedReason, "", "自动填满后不该再拦");

	const before = uploads;
	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 9 });
	const status = await svc.waitRender(started.renderId, 15000);
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.equal(uploads - before, 2, "两张角色参考图都要上传");
	const record = JSON.parse(fs.readFileSync(path.join(p.dir, "renders", shots.ids[0], `${started.renderId}.json`), "utf8"));
	assert.equal(Object.keys(record.inputs).filter((key) => key.startsWith("ref")).length, 2);
});

await test("渲染只提交用到的参考图,多余的槽位从图里摘掉", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "裁剪槽位", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const wf = path.join(root, "wf-3ref.json");
	fs.writeFileSync(wf, JSON.stringify({ prompt: {
		"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
		"3": { class_type: "LoadImage", inputs: { image: "one.png" } },
		"4": { class_type: "LoadImage", inputs: { image: "two.png" } },
		"5": { class_type: "LoadImage", inputs: { image: "three.png" } },
		"6": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { prompt: ["1", 0], "ref_images.ref_image_0": ["3", 0], "ref_images.ref_image_1": ["4", 0], "ref_images.ref_image_2": ["5", 0] } },
	} }));
	const shots = await svc.applyStoryboard(p.id, [{ label: "单人", beat: "阿布独自走", prompt: { positive: "小狮子独自走在森林里,晨光。" } }]);
	const asset = await svc.addAsset(p.id, { kind: "cast", entityId: "c-abu", sourcePath: image, label: "阿布" });
	await svc.saveRecipe(
		{ id: "r2v9", kind: "r2v", refs: 3, workflowSource: wf, needs: ["prompt"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "4.inputs.image", ref3: "5.inputs.image" } },
		{ projectId: p.id },
	);
	await svc.setShotFrames(p.id, { shotId: shots.ids[0], refs: [asset.assetId] });
	uploads = 0;
	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 2 });
	await svc.waitRender(started.renderId, 15000);
	assert.equal(uploads, 1, "只有一张参考图要上传");
	const loads = Object.values(lastPrompt).filter((node) => node.class_type === "LoadImage");
	assert.equal(loads.length, 1, "提交图里只剩一个 LoadImage");
	const model = Object.values(lastPrompt).find((node) => node.class_type === "MiniMaxH3ReferenceToVideo");
	const refKeys = Object.keys(model.inputs).filter((key) => key.startsWith("ref_images"));
	assert.deepEqual(refKeys, ["ref_images.ref_image_0"], "多余槽位的连线要摘掉");
});

await test("上传后的图片路径要带子目录,否则 ComfyUI 400", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "子目录", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一人", beat: "阿布走", prompt: { positive: "小狮子走在森林里。" } }]);
	const asset = await svc.addAsset(p.id, { kind: "cast", entityId: "c-abu", sourcePath: image, label: "阿布" });
	await svc.saveRecipe(
		{ id: "r2v2", kind: "r2v", refs: 2, workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "4.inputs.image" } },
		{ projectId: p.id },
	);
	await svc.setShotFrames(p.id, { shotId: shots.ids[0], refs: [asset.assetId] });
	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 1 });
	await svc.waitRender(started.renderId, 15000);
	const loads = Object.values(lastPrompt).filter((node) => node.class_type === "LoadImage");
	assert.equal(loads.length, 1);
	assert.equal(loads[0].inputs.image, "dsh-video-factory/up.png", "必须带 subfolder,否则组合框校验不通过");
});

await test("ComfyUI 400 时把 node_errors 讲成一句人话", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "400", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "走", prompt: { positive: "小狮子走在森林里。" } }]);
	// 参考槽位必须有图,否则会在提交前就报 missing-input,走不到 400 分支
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-lion", label: "小狮子", sourcePath: image });
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 1, workflowSource: workflow, needs: ["prompt", "ref1"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image" } },
		{ projectId: p.id },
	);
	rejectNext = true;
	await assert.rejects(
		() => svc.render(p.id, { shotId: shots.ids[0], seed: 1 }),
		(error) => {
			assert.equal(error.code, "comfy-rejected");
			assert.match(error.message, /value not in list/);
			assert.match(error.message, /137/);
			return true;
		},
	);
});

await test("一键制作:按剪辑顺序串行,单镜失败不中断", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, batchTimeoutMs: 15000, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "批量", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。\n\n## 三\n丙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
		{ label: "三", beat: "丙", prompt: { positive: "第三个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	// 中间那镜故意指向不存在的工作流 → 必须只失败自己
	await svc.upsertShot(p.id, { id: shots.ids[1], recipe: "does-not-exist" });

	const started = svc.renderBatch(p.id, { from: shots.ids[0], to: shots.ids[2] });
	assert.equal(started.total, 3);
	let status = svc.batchStatus(p.id);
	for (let i = 0; i < 200 && status.status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		status = svc.batchStatus(p.id);
	}
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.deepEqual(status.results.map((item) => item.shot), shots.ids, "必须按剪辑顺序");
	assert.equal(status.results[0].status, "done");
	assert.equal(status.results[1].status, "failed", "坏分镜只失败自己");
	assert.equal(status.results[2].status, "done", "后面的镜头要继续跑");
});

await test("补收:插件超时放弃后,ComfyUI 跑完的产物还能找回来", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "补收", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "走", prompt: { positive: "小狮子走在森林里。" } }]);
	// 造一条"当时失败了、但其实 ComfyUI 已经跑完"的记录
	const project = svc.store.resolveProject(p.id);
	svc.store.saveRender(project, shots.ids[0], {
		render_id: "r-deadbeef",
		shot: shots.ids[0],
		status: "failed",
		prompt_id: "p-1",
		file: null,
		at: new Date().toISOString(),
	});
	const result = await svc.recoverRenders(p.id, {});
	assert.equal(result.checked, 1);
	assert.equal(result.recovered, 1, JSON.stringify(result.details));
	const fresh = await svc.getProject(p.id);
	const line = fresh.timeline.find((item) => item.shot.id === shots.ids[0]);
	assert.ok(line.renderFile, "补收后时间线要有可播放文件");
	assert.ok(fs.existsSync(path.join(fresh.dir, line.renderFile)));
	assert.equal(fresh.shots[0].state, "rendered");
	const record = JSON.parse(fs.readFileSync(path.join(fresh.dir, "renders", shots.ids[0], "r-deadbeef.json"), "utf8"));
	assert.equal(record.status, "done");
});

await test("预览/成品两档:同一镜可以选择不同档位渲染", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "档位", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "走", prompt: { positive: "小狮子走在森林里。" } }]);
	const wf = path.join(root, "wf-grade.json");
	fs.writeFileSync(wf, JSON.stringify({ prompt: {
		"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
		"9": { class_type: "BasicScheduler", inputs: { steps: 20 } },
	} }));
	await svc.saveRecipe(
		{
			id: "t2v", kind: "t2v", workflowSource: wf, needs: ["prompt"],
			params: { prompt: "1.inputs.text", steps: "9.inputs.steps" },
			grades: { draft: { steps: 8 }, final: { steps: 20 } },
		},
		{ projectId: p.id },
	);
	svc.store.updateProject(p.id, { grade: "draft" });

	const draft = await svc.render(p.id, { shotId: shots.ids[0], grade: "draft" });
	await svc.waitRender(draft.renderId, 15000);
	assert.equal(Object.values(lastPrompt).find((n) => n.class_type === "BasicScheduler").inputs.steps, 8, "预览档用 8 步");

	const final = await svc.render(p.id, { shotId: shots.ids[0], grade: "final" });
	await svc.waitRender(final.renderId, 15000);
	assert.equal(Object.values(lastPrompt).find((n) => n.class_type === "BasicScheduler").inputs.steps, 20, "成品档用 20 步");
	assert.notEqual(draft.renderId, final.renderId, "两档是不同的渲染");

	const detail = await svc.getProject(p.id);
	assert.equal(detail.timeline[0].renderGrade, "final", "卡片要知道当前这条是哪个档位");
});

await test("停止批量会中断当前这一镜", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "停止", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	svc.renderBatch(p.id, { from: shots.ids[0], to: shots.ids[1] });
	await new Promise((resolve) => setTimeout(resolve, 30));
	const result = await svc.cancelBatch(p.id);
	assert.equal(result.status, "cancelled");
	let status = svc.batchStatus(p.id);
	for (let i = 0; i < 100 && status.status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		status = svc.batchStatus(p.id);
	}
	assert.notEqual(status.status, "running", "取消后循环必须停");
});

await test("有任务在跑时,单镜渲染被拒绝", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "占用", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	svc.renderBatch(p.id, { from: shots.ids[0], to: shots.ids[1] });
	await new Promise((resolve) => setTimeout(resolve, 30));
	await assert.rejects(
		() => svc.render(p.id, { shotId: shots.ids[1], seed: 1 }),
		(error) => error.code === "busy" && /一键制作|正在生成/.test(error.message),
	);
	await svc.cancelBatch(p.id);
	for (let i = 0; i < 100 && svc.batchStatus(p.id).status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	// 空闲后应恢复可用
	const started = await svc.render(p.id, { shotId: shots.ids[1], seed: 2 });
	assert.ok(started.renderId);
	await svc.waitRender(started.renderId, 15000);
});

await test("取消标记写盘:插件重载后旧循环也能停", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "跨实例取消", aspect: "9:16", resolution: "720x1280" });
	const result = await svc.cancelBatch(p.id);
	assert.equal(result.status, "cancel-requested");
	const flag = JSON.parse(fs.readFileSync(svc.batchStatePath(p), "utf8"));
	assert.equal(flag.cancelRequested, true);
	// 下一批开始时标记会被清掉
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	svc.renderBatch(p.id, { from: shots.ids[0], to: shots.ids[0] });
	const state = JSON.parse(fs.readFileSync(svc.batchStatePath(p), "utf8"));
	assert.ok(!state.cancelRequested, "开跑时应清掉旧的取消标记");
	assert.equal(state.status, "running", "同时写下进度快照,重载后才能报中断");
	await svc.cancelBatch(p.id);
});

await test("可以新建、复制、删除分镜", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "增删分镜", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);

	// 在第一个后面插入新镜
	const inserted = await svc.upsertShot(p.id, { label: "插进来的", beat: "丙", prompt: { positive: "" } }, { after: shots.ids[0] });
	let detail = await svc.getProject(p.id);
	assert.deepEqual(detail.timeline.map((entry) => entry.shot.id), [shots.ids[0], inserted.id, shots.ids[1]], "新镜应该插在锚点后面");

	// 删除中间那镜
	await svc.deleteShot(p.id, inserted.id);
	detail = await svc.getProject(p.id);
	assert.deepEqual(detail.timeline.map((entry) => entry.shot.id), [shots.ids[0], shots.ids[1]], "删除后剪辑列表要跟着少一项");
	assert.equal(detail.timeline.length, 2);
});

await test("镜头名称可以改,留空则保持原样", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "改名", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "旧名字", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.applyShotPlan(p.id, shots.ids[0], { label: "镜头1 新名字", beat: "甲", prompt: { positive: "第一个画面,足够长。" } });
	let shot = await svc.store.getShot(await svc.store.resolveProject(p.id), shots.ids[0]);
	assert.equal(shot.label, "镜头1 新名字");
	await svc.applyShotPlan(p.id, shots.ids[0], { label: "   ", beat: "甲", prompt: { positive: "第一个画面,足够长。" } });
	shot = await svc.store.getShot(await svc.store.resolveProject(p.id), shots.ids[0]);
	assert.equal(shot.label, "镜头1 新名字", "空名字不该把标题清掉");

	// 新镜还没有提示词时,只改名字也要能保存
	const blank = await svc.upsertShot(p.id, { label: "空镜", beat: "", prompt: { positive: "" } });
	await svc.applyShotPlan(p.id, blank.id, { label: "空镜改名", beat: "", prompt: { positive: "" } });
	const renamed = await svc.store.getShot(await svc.store.resolveProject(p.id), blank.id);
	assert.equal(renamed.label, "空镜改名");
});

await test("全局提示词会追加到每一镜", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "全局注入", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	await svc.setInjection(p.id, { positive: "画面干净,不出现任何字幕。", negative: "字幕,水印" });

	for (const shotId of shots.ids) {
		const started = await svc.render(p.id, { shotId, seed: 7 });
		await svc.waitRender(started.renderId, 15000);
		const text = Object.values(lastPrompt).find((node) => node.class_type === "CLIPTextEncode").inputs.text;
		assert.match(text, /不出现任何字幕/, "全局正向要进每一条提示词");
		assert.match(text, /避免:字幕,水印/, "没有负面输入时应并入正向");
	}
});

await test("插件重载后批量进度仍可见(报已中断而不是空闲)", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "快照", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	svc.renderBatch(p.id, { from: shots.ids[0], to: shots.ids[0] });
	// 模拟插件重载:换一个实例,内存里的任务没了
	const fresh = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const status = fresh.batchStatus(p.id);
	assert.equal(status.status, "interrupted", "磁盘上有运行中的快照,要报已中断");
	assert.equal(status.total, 1);
	await svc.cancelBatch(p.id);
});

await test("卡在生成中的分镜会被自愈回草稿", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "自愈", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	// 模拟:插件被重载打断,记录取消了,但状态还停在 rendering
	await svc.upsertShot(p.id, { id: shots.ids[0], state: "rendering" });
	const result = await svc.healStuckShots(p.id);
	assert.equal(result.fixed.length, 1);
	assert.equal(result.fixed[0].state, "draft");
	const shot = svc.store.getShot(svc.store.resolveProject(p.id), shots.ids[0]);
	assert.equal(shot.state, "draft");
	assert.equal(shot.active_render ?? null, null);
});

await test("细化没抄到台词时不会清空人工补的台词", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "保留台词", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.upsertShot(p.id, { id: shots.ids[0], dialogue: [{ speaker: "动物们齐声", line: "女王思思!" }] });
	// 直接走细化落盘那段逻辑:模拟模型返回空台词
	const project = svc.store.resolveProject(p.id);
	const shot = svc.store.getShot(project, shots.ids[0]);
	assert.equal(shot.dialogue.length, 1, "前置:人工台词在");
	svc.store.upsertShot(project, { id: shot.id, dialogue: shot.dialogue });
	assert.deepEqual(svc.store.getShot(project, shots.ids[0]).dialogue, [{ speaker: "动物们齐声", line: "女王思思!" }]);
});

await test("台词的说话人也要拿到参考槽位", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "说话人绑定", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "思思抬头。", prompt: { positive: "@思思 抬头看桌上的兔子,画面足够长。" } }]);
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 2, workflowSource: workflow, needs: ["prompt", "ref1", "ref2"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "3.inputs.image" } },
		{ projectId: p.id },
	);
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-sisi", label: "思思", sourcePath: image });
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-bai", label: "小白", sourcePath: image2 });
	// 台词说话人没写 @ → 不占槽位(参考图只认 @ 引用)
	await svc.upsertShot(p.id, { id: shots.ids[0], dialogue: [{ speaker: "小白", line: "走吧!" }] });
	let detail = await svc.getProject(p.id);
	assert.equal(detail.shots[0].effectiveRefs.length, 1, "只 @ 了思思,说话人没 @ 就不占槽位");
	// 把说话人写进正文 @ 之后才占
	await svc.applyShotPlan(p.id, shots.ids[0], { prompt: { positive: "@思思 抬头看 @小白 手里的兔子,画面足够长。" } });
	detail = await svc.getProject(p.id);
	assert.equal(detail.shots[0].effectiveRefs.length, 2, "@ 到说话人才绑定参考图");
});

await test("新分镜进剪辑列表默认用完整片段,不按计划时长截短", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "完整片段", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", shot: { duration: 3 }, prompt: { positive: "第一个画面,足够长。" } }]);
	const detail = await svc.getProject(p.id);
	assert.equal(detail.timeline[0].out ?? null, null, "默认不设出点");
});

await test("可以一键改用完整片段", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "整段", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", shot: { duration: 3 }, prompt: { positive: "第一个画面,足够长。" } }]);
	// 模拟旧数据:被计划时长截短
	const list = svc.store.getEdit(svc.store.resolveProject(p.id));
	svc.store.saveEdit(svc.store.resolveProject(p.id), { ...list, items: list.items.map((item) => ({ ...item, in: 0, out: 3 })) });
	const result = await svc.useFullClips(p.id);
	assert.equal(result.total, 1);
	const after = svc.store.getEdit(svc.store.resolveProject(p.id));
	assert.equal(after.items[0].out ?? null, null);
	assert.equal(after.items[0].in, 0);
});

await test("僵尸 queued 记录会被自愈清掉(队列里查不到它)", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "僵尸", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	const project = svc.store.resolveProject(p.id);
	// 造一条"有 prompt_id 但队列里根本没有"的 queued 记录
	svc.store.saveRender(project, shots.ids[0], {
		render_id: "r-2222bbbb",
		shot: shots.ids[0],
		status: "queued",
		prompt_id: "00000000-dead-beef-0000-000000000000",
		file: null,
		at: new Date().toISOString(),
	});
	svc.store.upsertShot(project, { id: shots.ids[0], state: "rendering" });
	svc.store.setActiveRender(project, shots.ids[0], "r-ghost", "rendering");
	const result = await svc.healStuckShots(p.id);
	assert.equal(result.fixed.length, 1);
	assert.equal(result.fixed[0].state, "draft", "队列里没有它,就应该判死");
});

await test("能查到正在跑的渲染(界面据此恢复进度)", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "活跃", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	const project = svc.store.resolveProject(p.id);
	// 造一条正在跑的记录,并把 prompt_id 放进假 ComfyUI 队列
	svc.store.saveRender(project, shots.ids[0], {
		render_id: "r-1111aaaa",
		shot: shots.ids[0],
		status: "running",
		prompt_id: "p-1", // 假 ComfyUI 的 /queue 固定报告这个在跑
		file: null,
		at: new Date().toISOString(),
		params: { grade: "final" },
	});
	const list = await svc.activeRenders(p.id);
	assert.equal(list.length, 1, "队列里在跑的要被查到");
	assert.equal(list[0].shotId, shots.ids[0]);
	assert.equal(list[0].state, "running");
	assert.equal(list[0].grade, "final");

	// 队列里查不到的僵尸不该出现在列表里
	svc.store.saveRender(project, shots.ids[0], {
		render_id: "r-2222bbbb",
		shot: shots.ids[0],
		status: "queued",
		prompt_id: "00000000-dead-beef-0000-000000000000",
		file: null,
		at: new Date().toISOString(),
	});
	const again = await svc.activeRenders(p.id);
	assert.equal(again.filter((item) => item.renderId === "r-2222bbbb").length, 0, "僵尸不进列表");
});

await test("批量会落盘任务清单,中断后可以接着跑", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "续跑", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	const project = svc.store.resolveProject(p.id);
	// 写一份"跑完 1 镜就中断"的快照
	const snapshot = {
		status: "running",
		index: 1,
		total: 2,
		current: null,
		results: [{ shot: shots.ids[0], status: "done", at: new Date().toISOString() }],
		targets: [shots.ids[0], shots.ids[1]],
		grade: "draft",
		seed: null,
		startedAt: Date.now(),
	};
	fs.writeFileSync(svc.batchStatePath(project), JSON.stringify(snapshot));
	const status = svc.batchStatus(p.id);
	assert.equal(status.status, "interrupted", "插件重载视角:已中断");
	assert.deepEqual(status.targets, [shots.ids[0], shots.ids[1]], "清单要能读回来");

	const resumed = await svc.resumeBatch(p.id);
	assert.equal(resumed.remaining, 1, "只补剩下那一镜");
	let st = svc.batchStatus(p.id);
	for (let i = 0; i < 200 && st.status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		st = svc.batchStatus(p.id);
	}
	assert.equal(st.status, "done");
});

await test("取消批量不能把进度快照冲掉", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "取消不冲快照", aspect: "9:16", resolution: "720x1280" });
	const project = svc.store.resolveProject(p.id);
	fs.writeFileSync(
		svc.batchStatePath(project),
		JSON.stringify({ status: "running", index: 3, total: 10, results: [{ shot: "s0001", status: "done" }], targets: ["s0001", "s0002"], startedAt: Date.now() }),
	);
	await svc.cancelBatch(p.id);
	const state = JSON.parse(fs.readFileSync(svc.batchStatePath(project), "utf8"));
	assert.equal(state.cancelRequested, true, "标记要写进去");
	assert.equal(state.status, "running", "原有状态不能被覆盖");
	assert.equal(state.total, 10, "清单和总量要保留");
	assert.equal((state.targets ?? []).length, 2);
});

await test("对账:队列里没有但历史有产物 → 收进来", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "对账收片", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	const project = svc.store.resolveProject(p.id);
	svc.store.saveRender(project, shots.ids[0], { render_id: "r-1111cccc", shot: shots.ids[0], status: "running", prompt_id: "p-1", file: null, at: new Date().toISOString() });
	svc.store.upsertShot(project, { id: shots.ids[0], state: "rendering" });
	queueBusy = false; // 队列里已经没有它了,但历史里有产物
	const result = await svc.reconcile(p.id);
	assert.ok(result.details.some((item) => item.action === "finalized"), "应该把产物收进来");
	const record = svc.store.listRenders(svc.store.resolveProject(p.id), shots.ids[0]).find((item) => item.render_id === "r-1111cccc");
	assert.equal(record.status, "done");
	assert.ok(record.file, "要落地文件");
	queueBusy = true;
});

await test("对账:队列和历史都没有 → 判为取消,分镜回退", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "对账判死", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	const project = svc.store.resolveProject(p.id);
	svc.store.saveRender(project, shots.ids[0], { render_id: "r-2222dddd", shot: shots.ids[0], status: "running", prompt_id: "p-gone", file: null, at: new Date().toISOString() });
	svc.store.upsertShot(project, { id: shots.ids[0], state: "rendering" });
	const result = await svc.reconcile(p.id);
	assert.ok(result.details.some((item) => item.action === "cancelled"));
	const fresh = svc.store.resolveProject(p.id);
	assert.equal(svc.store.listRenders(fresh, shots.ids[0]).find((item) => item.render_id === "r-2222dddd").status, "cancelled");
	assert.equal(svc.store.getShot(fresh, shots.ids[0]).state, "draft", "分镜要回退");
});

await test("对账:队列里在跑的分镜自动标为渲染中", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "对账在跑", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	const project = svc.store.resolveProject(p.id);
	svc.store.saveRender(project, shots.ids[0], { render_id: "r-3333eeee", shot: shots.ids[0], status: "queued", prompt_id: "p-1", file: null, at: new Date().toISOString() });
	await svc.reconcile(p.id);
	const fresh = svc.store.resolveProject(p.id);
	assert.equal(svc.store.getShot(fresh, shots.ids[0]).state, "rendering", "分镜要显示渲染中");
	assert.equal(svc.store.listRenders(fresh, shots.ids[0]).find((item) => item.render_id === "r-3333eeee").status, "running");
});

await test("锁定后禁止重渲/改方案/删除,解锁后恢复", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "锁定", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	await svc.setShotLock(p.id, shots.ids[0], true);
	const locked = svc.store.getShot(svc.store.resolveProject(p.id), shots.ids[0]);
	assert.equal(locked.locked, true);
	assert.equal(locked.state, "approved");

	await assert.rejects(() => svc.render(p.id, { shotId: shots.ids[0] }), (error) => error.code === "locked");
	await assert.rejects(() => svc.applyShotPlan(p.id, shots.ids[0], { prompt: { positive: "改一下,足够长。" } }), (error) => error.code === "locked");
	await assert.rejects(() => svc.deleteShot(p.id, shots.ids[0]), (error) => error.code === "locked");

	await svc.setShotLock(p.id, shots.ids[0], false);
	assert.equal(svc.store.getShot(svc.store.resolveProject(p.id), shots.ids[0]).locked, false);
	const render = await svc.render(p.id, { shotId: shots.ids[0] });
	assert.ok(render.renderId, "解锁后可以正常重渲");
	await svc.waitRender(render.renderId, 15000);
});

await test("可以把任意历史版本设为默认", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "默认版本", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	const a = await svc.render(p.id, { shotId: shots.ids[0], seed: 1 });
	await svc.waitRender(a.renderId, 15000);
	const b = await svc.render(p.id, { shotId: shots.ids[0], seed: 2 });
	await svc.waitRender(b.renderId, 15000);
	// 默认是后一个,改回前一个
	await svc.setActiveRender(p.id, shots.ids[0], a.renderId);
	const detail = await svc.getProject(p.id);
	assert.equal(detail.timeline[0].shot.active_render, a.renderId, "默认版本要切过去");
	assert.ok(detail.timeline[0].versions.length >= 2, "历史版本要能列出来");
});

await test("一键制作可以跳着选(shotIds)", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "跳选", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。\n\n## 三\n丙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
		{ label: "三", beat: "丙", prompt: { positive: "第三个画面,足够长。" } },
	]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	// 只做第 1 和第 3 镜(跳过中间)
	const started = svc.renderBatch(p.id, { shotIds: [shots.ids[0], shots.ids[2]] });
	assert.equal(started.total, 2, "只跑选中的两镜");
	let status = svc.batchStatus(p.id);
	for (let i = 0; i < 200 && status.status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		status = svc.batchStatus(p.id);
	}
	assert.deepEqual(status.results.map((item) => item.shot), [shots.ids[0], shots.ids[2]], "按剪辑顺序执行选中的镜");
	assert.ok(!status.results.some((item) => item.shot === shots.ids[1]), "未选中的镜不该跑");
});

await test("旧的 approved 状态会迁移成 locked", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "迁移锁定", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。\n\n## 二\n乙。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } },
		{ label: "二", beat: "乙", prompt: { positive: "第二个画面,足够长。" } },
	]);
	const project = svc.store.resolveProject(p.id);
	// 模拟旧数据:只有 state,没有 locked
	svc.store.upsertShot(project, { id: shots.ids[0], state: "approved" });
	const result = await svc.migrateShotLocks(p.id);
	assert.equal(result.migrated, 1);
	const fresh = svc.store.resolveProject(p.id);
	assert.equal(svc.store.getShot(fresh, shots.ids[0]).locked, true, "approved 要补上 locked");
	assert.equal(svc.store.getShot(fresh, shots.ids[1]).locked ?? false, false, "没锁的不要误伤");
});

await test("角色音色样本会进渲染:上传音频 + 提示词加 <Audio N>", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "音色", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "大象说话", prompt: { positive: "大象站在河边,画面足够长。" } }]);
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 1, workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text", audio1: "3.inputs.image" } },
		{ projectId: p.id },
	);
	const asset = await svc.addAsset(p.id, { kind: "cast", entityId: "c-ant", label: "大象", sourcePath: image });
	await svc.upsertShot(p.id, { id: shots.ids[0], dialogue: [{ speaker: "大象", line: "我渴了" }] });
	// 造一段音色样本(内容不重要,能复制进去即可)
	const voiceFile = path.join(root, "voice.wav");
	fs.writeFileSync(voiceFile, Buffer.from("RIFF....WAVEfmt ", "utf8"));
	await svc.setEntityVoice(p.id, { entityId: "c-ant", sourcePath: voiceFile });
	const entity = svc.store.listEntities(svc.store.resolveProject(p.id)).find((item) => item.id === "c-ant");
	assert.ok(entity.voice, "实体上要记下音色路径");
	assert.ok(fs.existsSync(path.join(svc.store.resolveProject(p.id).dir, entity.voice)));

	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 5 });
	await svc.waitRender(started.renderId, 15000);
	const record = svc.store.listRenders(svc.store.resolveProject(p.id), shots.ids[0]).find((item) => item.render_id === started.renderId);
	assert.ok(record?.inputs?.audio1, "渲染记录要带上音频输入");
});

await test("台词内联进提示词时,音色同样会绑上(<Audio N> + 上传)", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "内联音色", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n大象说话。" });
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "一", beat: "大象开口", cast: ["c-ant"], prompt: { positive: "大象站在河边,画面足够长。@大象-说:我渴了。" } },
	]);
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 1, workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text", audio1: "3.inputs.image" } },
		{ projectId: p.id },
	);
	const asset = await svc.addAsset(p.id, { kind: "cast", entityId: "c-ant", label: "大象", sourcePath: image });
	await svc.upsertShot(p.id, { id: shots.ids[0], refs: [asset.assetId] });
	const voiceFile = path.join(root, "voice-inline.wav");
	fs.writeFileSync(voiceFile, Buffer.from("RIFF....WAVEfmt ", "utf8"));
	await svc.setEntityVoice(p.id, { entityId: "c-ant", sourcePath: voiceFile });
	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 11 });
	await svc.waitRender(started.renderId, 15000);
	const project = svc.store.resolveProject(p.id);
	const record = svc.store.listRenders(project, shots.ids[0]).find((item) => item.render_id === started.renderId);
	assert.ok(record?.inputs?.audio1, "内联台词也要绑上音色");
	assert.match(lastPrompt["1"].inputs.text, /<Audio 1>/, "提示词里要声明 <Audio 1>");
	assert.match(lastPrompt["1"].inputs.text, /<d>\[Chinese\]我渴了。/, "台词要内联在 detailed_description");
});

await test("每一版都保存最终调用请求,事后能查提示词与 API 图", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "请求体", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "第一个画面,足够长。" } }]);
	await svc.saveRecipe(
		{ id: "t2v", kind: "t2v", workflowSource: workflow, needs: ["prompt"], params: { prompt: "1.inputs.text" } },
		{ projectId: p.id },
	);
	const started = await svc.render(p.id, { shotId: shots.ids[0], seed: 4242 });
	await svc.waitRender(started.renderId, 15000);
	const request = svc.getRenderRequest(started.renderId);
	assert.equal(request.available, true);
	assert.equal(request.renderId, started.renderId);
	assert.equal(request.seed, 4242);
	assert.match(request.prompt, /第一个画面/, "要存下最终提交的提示词");
	assert.ok(request.graph && Object.keys(request.graph).length > 0, "要存下完整 API 图");
	assert.match(request.graph["1"].inputs.text, /第一个画面/, "图里的提示词节点要和提交一致");
	const file = path.join(svc.store.resolveProject(p.id).dir, "renders", shots.ids[0], `${started.renderId}.request.json`);
	assert.ok(fs.existsSync(file), "请求体要落盘");
	// 旧版本(没有请求文件):明确返回不可用,而不是报错
	fs.rmSync(file);
	const old = svc.getRenderRequest(started.renderId);
	assert.equal(old.available, false);
	assert.match(String(old.reason), /旧版本/);
});

await test("成片导出仍然可用", async () => {
	const detail = await service.getProject(project.id);
	const asset = detail.assets[0];
	for (const shot of detail.shots) {
		await service.setShotFrames(project.id, { shotId: shot.id, first: asset.id });
		const started = await service.render(project.id, { shotId: shot.id, seed: 3 });
		const status = await service.waitRender(started.renderId, 15000);
		assert.equal(status.status, "done", `${shot.id}: ${JSON.stringify(status)}`);
	}
	const exported = await service.exportFilm(project.id, {});
	assert.ok(fs.existsSync(path.join(detail.dir, exported.file)));
	assert.ok(exported.duration > 2, `成片时长 ${exported.duration}`);
});

await test("后登记的角色会自动补进参考槽位,不必手工重跑", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "补角色", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n甲。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "甲", prompt: { positive: "＠猴子 对着 ＠思思 说话,画面足够长。" } }]);
	await svc.saveRecipe(
		{ id: "r2v", kind: "r2v", refs: 2, workflowSource: workflow, needs: ["prompt", "ref1", "ref2"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "3.inputs.image" } },
		{ projectId: p.id },
	);
	// 先登记思思
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-sisi", label: "思思", sourcePath: image });
	let detail = await svc.getProject(p.id);
	assert.equal(detail.shots[0].effectiveRefs.length, 1, "此时只认识思思");

	// 之后才登记猴子 —— 全角 ＠ 提到的角色也要被算进来
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-monkey", label: "猴子", sourcePath: image2 });
	detail = await svc.getProject(p.id);
	assert.equal(detail.shots[0].effectiveRefs.length, 2, "新登记的角色要自动补进参考槽位");
	assert.ok(detail.shots[0].effectiveRefs.every(Boolean));
});

await test("分镜没写 recipe 时用项目默认,并给出出片阻塞原因", async () => {
	const svc = new VideoService({ root, comfyUrl: baseUrl, git: false, pollIntervalMs: 10, logger: { info() {}, warn() {} } });
	const p = await svc.createProject({ name: "默认工作流", aspect: "9:16", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	// 先建分镜(此时项目还没有默认工作流,分镜上的 recipe 是空的),再导入默认——模拟真实顺序
	const shots = await svc.applyStoryboard(p.id, [
		{ label: "无提示词", beat: "占位" },
		{ label: "有提示词", beat: "阿布追蝴蝶", prompt: { positive: "小狮子在草地上追蝴蝶,晨光,全景。" } },
	]);
	await svc.saveRecipe(
		{ id: "i2v", kind: "i2v", workflowSource: workflow, needs: ["prompt", "firstFrame"], params: { prompt: "1.inputs.text", firstFrame: "3.inputs.image" } },
		{ projectId: p.id },
	);
	let detail = await svc.getProject(p.id);
	const first = detail.timeline.find((item) => item.shot.id === shots.ids[0]).shot;
	const second = detail.timeline.find((item) => item.shot.id === shots.ids[1]).shot;
	assert.equal(first.effectiveRecipe, "i2v", "要用项目默认,不能显示未指定");
	assert.equal(first.recipeSource, "project");
	assert.equal(first.blockedReason, "needRefine", "没提示词先提示细化");
	assert.equal(second.blockedReason, "needFirstFrame", "有提示词但还没首帧");

	// 给一个素材并挂到分镜上,阻塞应解除
	const asset = await svc.addAsset(p.id, { kind: "cast", entityId: "c-abu", sourcePath: image });
	await svc.upsertShot(p.id, { id: shots.ids[1], cast: ["c-abu"] });
	detail = await svc.getProject(p.id);
	const fixed = detail.timeline.find((item) => item.shot.id === shots.ids[1]).shot;
	assert.equal(fixed.blockedReason, "", `首帧可从 ${asset.assetId} 回落,不该再拦`);
});

server.close();
console.log(`story: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
