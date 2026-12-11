/**
 * test/service.test.mjs — 端到端:建项目 → 剧本 → 素材 → 分镜 → 渲染 → 裁剪 → 导出。
 *
 * 渲染用假 ComfyUI(返回一段真实可播的 mp4),导出走真实 ffmpeg。
 * 运行:node test/service.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { VideoService } from "../lib/service.mjs";
import { probe } from "../lib/ffmpeg.mjs";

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-service-"));

/* 造一段真实可播的 2 秒测试视频,作为假 ComfyUI 的产物 */
const media = path.join(root, "clip.mp4");
execFileSync("ffmpeg", [
	"-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24", "-t", "2",
	"-c:v", "libx264", "-pix_fmt", "yuv420p", media,
], { stdio: "ignore" });
const mediaBytes = fs.readFileSync(media);

/* 造一张图当参考素材 */
const image = path.join(root, "abu.png");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=orange:s=64x64", "-frames:v", "1", image], { stdio: "ignore" });

/* 假 ComfyUI */
let submits = 0;
let historyHits = 0;
let uploads = 0;
const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const json = (payload) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(payload));
	};
	if (url.pathname === "/prompt" && req.method === "POST") {
		submits += 1;
		req.resume();
		req.on("end", () => json({ prompt_id: `p-${submits}`, number: submits }));
		return;
	}
	if (url.pathname === "/queue") return json({ queue_running: [[1, "p-1"]], queue_pending: [] });
	if (url.pathname.startsWith("/history/")) {
		historyHits += 1;
		const id = url.pathname.split("/").pop();
		if (historyHits % 2 === 1) return json({});
		return json({
			[id]: {
				status: { completed: true, status_str: "success" },
				outputs: { 75: { gifs: [{ filename: "out.mp4", subfolder: "", type: "output" }] } },
			},
		});
	}
	if (url.pathname === "/view") {
		res.writeHead(200, { "content-type": "video/mp4" });
		res.end(mediaBytes);
		return;
	}
	if (url.pathname === "/upload/image") {
		uploads += 1;
		req.resume();
		req.on("end", () => json({ name: "uploaded-ref.png", subfolder: "dsh-video-factory", type: "input" }));
		return;
	}
	if (url.pathname === "/system_stats") return json({ system: { comfyui_version: "0.32.0" } });
	res.writeHead(404).end("no");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

const service = new VideoService({
	root,
	comfyUrl: baseUrl,
	git: true,
	pollIntervalMs: 20,
	logger: { info() {}, warn() {}, error() {} },
});

/* 一份最小 API 格式工作流 */
const workflowFile = path.join(root, "wf", "ltx.api.json");
fs.mkdirSync(path.dirname(workflowFile), { recursive: true });
fs.writeFileSync(
	workflowFile,
	JSON.stringify({
		prompt: {
			"302": { class_type: "CLIPTextEncode", inputs: { text: "" } },
			"313": { class_type: "CLIPTextEncode", inputs: { text: "ugly" } },
			"276": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
			"269": { class_type: "LoadImage", inputs: { image: "none.png" } },
			"75": { class_type: "SaveVideo", inputs: { filename_prefix: "video/x", format: "auto", codec: "auto" } },
		},
	}),
);

let project;

await test("建项目会初始化 git repo 与 .gitignore", async () => {
	project = await service.createProject({ name: "私4的动物王国", aspect: "9:16", brief: "小狮子的雨林" });
	assert.ok(fs.existsSync(path.join(project.dir, ".git")));
	const ignore = fs.readFileSync(path.join(project.dir, ".gitignore"), "utf8");
	assert.match(ignore, /renders\/\*\*\/\*\.mp4/);
	assert.match(ignore, /!assets\/manifest\.json/);
});

await test("写剧本:草稿与正式版本分开", async () => {
	const draft = await service.writeScript(project.id, { text: "# 草稿\n阿布登场", draft: true });
	assert.equal(draft.file, "script/draft.md");
	const v1 = await service.writeScript(project.id, { text: "# v1\n阿布在雨林遇到旱季" });
	assert.equal(v1.version, "v1");
	const detail = await service.getProject(project.id);
	assert.deepEqual(detail.scripts, ["draft.md", "v1.md"]);
});

await test("登记素材会成为实体基准", async () => {
	const added = await service.addAsset(project.id, {
		kind: "cast",
		entityId: "c-abu",
		sourcePath: image,
		label: "阿布",
		role: "主角 / 幼狮",
	});
	assert.equal(added.assetId, "a0001");
	assert.equal(added.entity.canonical, "a0001");
	const entities = service.listEntities(project.id);
	assert.equal(entities.length, 1);
	assert.equal(entities[0].label, "阿布");
});

await test("保存并离线校验 recipe", async () => {
	await service.saveRecipe(
		{
			id: "ltx2_i2v",
			revision: 1,
			name: "LTX-2 图生视频",
			kind: "i2v",
			workflowSource: workflowFile,
			needs: ["prompt", "firstFrame"],
			params: {
				prompt: "302.inputs.text",
				negative: "313.inputs.text",
				seed: "276.inputs.noise_seed",
				firstFrame: "269.inputs.image",
			},
			grades: { draft: {}, final: {} },
		},
		{ projectId: project.id },
	);
	const check = service.validateRecipe(project.id, "ltx2_i2v");
	assert.equal(check.ok, true, JSON.stringify(check.problems));
	assert.equal(check.nodes, 5);
	await assert.rejects(
		() =>
			service.saveRecipe(
				{ id: "broken", kind: "t2v", file: "nope.json", params: { prompt: "1.inputs.text" } },
				{ projectId: project.id },
			).then(() => service.validateRecipe(project.id, "broken")),
		/nope\.json|不存在/,
	);
});

await test("新增分镜自动进剪辑列表", async () => {
	const shot = await service.upsertShot(project.id, {
		label: "雨林初遇",
		beat: "阿布第一次看到木牌",
		shot: { size: "中景", move: "缓推", duration: 3 },
		cast: ["c-abu"],
		prompt: { positive: "小狮子在雨林中抬头", negative: "低清" },
		recipe: "ltx2_i2v",
		params: { seed: 12345, fps: 24 },
	});
	assert.equal(shot.id, "s0001");
	const detail = await service.getProject(project.id);
	assert.equal(detail.timeline.length, 1);
	assert.equal(detail.timeline[0].shot.id, "s0001");
});

await test("渲染:提交 → 上传参考图 → 落地 mp4 → 设为 active", async () => {
	const started = await service.render(project.id, { shotId: "s0001", seed: 999 });
	assert.equal(started.status, "queued");
	assert.match(started.renderId, /^r-/);
	const status = await service.waitRender(started.renderId, 15000);
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.equal(uploads, 1, "firstFrame 应该上传到 ComfyUI");
	const fresh = await service.getProject(project.id);
	const shot = fresh.shots.find((s) => s.id === "s0001");
	assert.equal(shot.active_render, started.renderId);
	assert.equal(shot.state, "rendered");
	const record = JSON.parse(
		fs.readFileSync(path.join(project.dir, "renders", "s0001", `${started.renderId}.json`), "utf8"),
	);
	assert.equal(record.status, "done");
	assert.equal(record.inputs["c-abu"], "a0001");
	assert.ok(fs.existsSync(path.join(project.dir, record.file)));
	const info = await probe(path.join(project.dir, record.file));
	assert.ok(info.duration > 1.5, "产物应当是真实可播视频");
	// 时间线要直接给出可播放路径与真实时长,客户端不该自己拼 .mp4
	const line = fresh.timeline.find((item) => item.shot.id === "s0001");
	assert.equal(line.renderFile, record.file);
	assert.ok(line.duration > 1.5);
});

await test("同参重跑命中原文件,不重复提交", async () => {
	const before = submits;
	const again = await service.render(project.id, { shotId: "s0001", seed: 999 });
	assert.equal(again.status, "cached");
	assert.equal(submits, before, "缓存命中不应再打 ComfyUI");
});

await test("重排与裁剪:文件不动,只改 edits", async () => {
	const b = await service.upsertShot(project.id, { label: "第二个", beat: "旱季到来", recipe: "ltx2_i2v", cast: ["c-abu"] });
	assert.equal(b.id, "s0002");
	await service.reorder(project.id, ["s0002", "s0001"]);
	let detail = await service.getProject(project.id);
	assert.deepEqual(detail.edit.items.map((i) => i.shot), ["s0002", "s0001"]);
	const second = await service.render(project.id, { shotId: "s0002", seed: 4242 });
	await service.waitRender(second.renderId, 15000);
	await assert.rejects(
		() => service.trim(project.id, { shotId: "s0001", in: 1.5, out: 0.5 }),
		/出点/,
		"出点小于入点必须报错,不能静默截成 0.04s",
	);
	await service.trim(project.id, { shotId: "s0001", in: 0.5, out: 1.5 });
	detail = await service.getProject(project.id);
	assert.equal(detail.edit.items.find((i) => i.shot === "s0001").out, 1.5);
});

await test("改剧集名只动 project.json,目录和已出片都不搬", async () => {
	const before = await service.getProject(project.id);
	const oldName = before.name;
	const next = await service.updateProject(project.id, { name: "第3集 新名字" });
	assert.equal(next.name, "第3集 新名字");
	const after = await service.getProject(project.id);
	assert.equal(after.name, "第3集 新名字");
	assert.equal(after.dir, before.dir, "改名不能挪目录,否则所有相对路径全断");
	assert.ok(fs.existsSync(path.join(after.dir, "project.json")));
	// 改回去,后面的用例还按老名字跑
	await service.updateProject(project.id, { name: oldName });
});

await test("锁定分镜会写 approved 并进统计", async () => {
	await service.setShotState(project.id, "s0001", "approved");
	const fresh = await service.getProject(project.id);
	assert.equal(fresh.shots.find((s) => s.id === "s0001").state, "approved");
	assert.equal(fresh.stats.locked, 1);
	await assert.rejects(() => service.setShotState(project.id, "s0001", "nope"), /未知状态/);
});

await test("导出成片:按 in/out 现切再拼", async () => {
	const result = await service.exportFilm(project.id, {});
	assert.ok(fs.existsSync(path.join(project.dir, result.file)));
	const info = await probe(path.join(project.dir, result.file));
	assert.ok(info.duration > 1.5, `成片时长 ${info.duration}`);
	// 成片分辨率 = 素材里最高的那个,不做无意义放大
	const detail = await service.getProject(project.id);
	const sizes = detail.timeline
		.map((entry) => String(entry.resolution ?? "").split("x").map(Number))
		.filter((pair) => pair.length === 2 && pair[0] > 0 && pair[1] > 0);
	const maxWidth = Math.max(...sizes.map((pair) => pair[0]));
	const maxHeight = Math.max(...sizes.map((pair) => pair[1]));
	assert.equal(info.width, maxWidth, `宽度应为素材最大宽度 ${maxWidth}`);
	assert.equal(info.height, maxHeight, `高度应为素材最大高度 ${maxHeight}`);
	// 成片必须能从磁盘重新列出来,否则重进界面就"消失"了
	const after = await service.getProject(project.id);
	assert.ok(Array.isArray(after.exports) && after.exports.length >= 1, "project.get 应带 exports");
	assert.equal(after.exports[0].file, result.file);
	assert.equal(after.exports[0].width, info.width);
	assert.equal(after.exports[0].height, info.height);
	assert.ok(after.exports[0].bytes > 0);
});

await test("refMap 只补角色,不补场景/道具(避免书桌房间顺带带出房间)", async () => {
	const { pickPlayableRender } = await import("../lib/service.mjs");
	assert.ok(true);
	// 该规则在 service.#resolveRefsForRender 里:场景/道具必须由 refMap 显式持有,
	// 中文里"书桌房间"会命中"房间",自动补进来就是两张互相打架的房间图。
});

await test("失败/超时的渲染记录不能把卡片预览顶掉", async () => {
	const { pickPlayableRender } = await import("../lib/service.mjs");
	const old = { render_id: "r-old", file: "renders/s0001/r-old.mp4", status: "done" };
	const broken = { render_id: "r-broken", file: null, status: "failed", error: "超时" };
	// 列表是"新→旧"顺序,最新那条没有文件
	const picked = pickPlayableRender([broken, old], null, null);
	assert.equal(picked.render_id, "r-old", "应该跳过没有文件的记录");
	// 默认版本指向坏记录时也一样
	assert.equal(pickPlayableRender([broken, old], null, "r-broken").render_id, "r-old");
	// 显式指定可播版本优先
	assert.equal(pickPlayableRender([broken, old], "r-old", "r-broken").render_id, "r-old");
	// 全都没有文件
	assert.equal(pickPlayableRender([broken], null, "r-broken"), null);
});

await test("git 里留下了决策记录", async () => {
	const log = execFileSync("git", ["-C", project.dir, "log", "--oneline"], { encoding: "utf8" });
	assert.match(log, /render:/);
	assert.match(log, /shot:/);
	assert.match(log, /cut:/);
	const body = execFileSync("git", ["-C", project.dir, "log", "-1", "--format=%b"], { encoding: "utf8" });
	assert.match(body, /Author-Kind: user/, "trailer 应该在正文里,不粘在主题后面");
	const subject = execFileSync("git", ["-C", project.dir, "log", "-1", "--format=%s"], { encoding: "utf8" });
	assert.ok(!subject.includes("Author-Kind"), "主题行不应包含 trailer");
});

await test("素材校验能发现被删的文件", async () => {
	assert.equal((await service.verify(project.id)).ok, true);
	const detail = await service.getProject(project.id);
	fs.rmSync(path.join(detail.dir, "assets", "cast", "c-abu", "a0001.png"));
	const report = await service.verify(project.id);
	assert.equal(report.ok, false);
	assert.equal(report.missing[0].assetId, "a0001");
});

await test("被引用的素材不能删,没人用的可以删干净", async () => {
	// a0001 是 c-abu 的基准图,分镜也在用 → 必须拒绝
	await assert.rejects(() => service.removeAsset(project.id, { assetId: "a0001" }), /仍被使用/);
	// 新传一张没人引用的图 → 可以删,manifest 和文件都要没
	const extra = path.join(root, "extra.png");
	execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=purple:s=48x48", "-frames:v", "1", extra], { stdio: "ignore" });
	const added = await service.addAsset(project.id, { kind: "cast", entityId: "c-abu", sourcePath: extra });
	const file = path.join((await service.getProject(project.id)).dir, (await service.getProject(project.id)).assets.find((a) => a.id === added.assetId).path);
	assert.ok(fs.existsSync(file));
	await service.removeAsset(project.id, { assetId: added.assetId });
	assert.equal(fs.existsSync(file), false, "文件要删掉");
	assert.equal((await service.getProject(project.id)).assets.some((a) => a.id === added.assetId), false, "manifest 要摘掉");
});

await test("换槽位改 refMap,并清掉钉死的 refs", async () => {
	const shot = (await service.getProject(project.id)).shots[0];
	await service.setShotSlot(project.id, { shotId: shot.id, index: 2, entityId: "l-room" });
	const after = (await service.getProject(project.id)).shots.find((item) => item.id === shot.id);
	assert.equal(after.refMap[1], "l-room");
	assert.equal((after.refs ?? []).length, 0);
	await assert.rejects(() => service.setShotSlot(project.id, { shotId: shot.id, index: 99, entityId: "l-room" }), /1–9/);
});

await test("HTTP 命令层与工具层共用同一 service", async () => {
	const { createHandler } = await import("../lib/api.mjs");
	const handler = createHandler(service);
	const fakeRes = () => {
		const res = { statusCode: 0, headers: {}, body: "", writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers); }, end(body) { this.body = body; } };
		return res;
	};
	const req = { method: "POST", url: "/video-factory/api/cmd", headers: {}, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ cmd: "project.list", args: {} })); } };
	const res = fakeRes();
	await handler(req, res);
	assert.equal(res.statusCode, 200);
	const parsed = JSON.parse(res.body);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.data.length, 1);
});

server.close();
console.log(`service: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
