/**
 * test/comfy.test.mjs — ComfyUI 客户端与 recipe 映射的离线自测。
 * 起一个假 ComfyUI(本地 http),验证 submit → 轮询 history → 下载 的完整链路。
 * 运行:node test/comfy.test.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";

import {
	ComfyClient,
	applyRecipe,
	collectOutputs,
	measureQueue,
	renderFingerprint,
	splitTarget,
} from "../lib/comfy.mjs";

const results = [];
function test(label, fn) {
	return Promise.resolve()
		.then(fn)
		.then(() => results.push(`  ✓ ${label}`))
		.catch((error) => {
			results.push(`  ✗ ${label}\n    ${error.message}`);
			process.exitCode = 1;
		});
}

/* ───────────── 纯函数 ───────────── */

const graph = {
	"302": { class_type: "CLIPTextEncode", inputs: { text: "" } },
	"313": { class_type: "CLIPTextEncode", inputs: { text: "ugly" } },
	"276": { class_type: "RandomNoise", inputs: { noise_seed: 42 } },
	"269": { class_type: "LoadImage", inputs: { image: "none.png" } },
};
const recipe = {
	id: "ltx2_i2v",
	revision: 1,
	needs: ["prompt", "firstFrame"],
	params: {
		prompt: "302.inputs.text",
		negative: "313.inputs.text",
		seed: "276.inputs.noise_seed",
		firstFrame: "269.inputs.image",
	},
};

await test("applyRecipe 把逻辑值写进正确节点", () => {
	const { graph: next, applied, missing } = applyRecipe(graph, recipe, {
		prompt: "小狮子在雨林",
		negative: "低清",
		seed: 7,
		firstFrame: "abu.png",
	});
	assert.equal(next["302"].inputs.text, "小狮子在雨林");
	assert.equal(next["313"].inputs.text, "低清");
	assert.equal(next["276"].inputs.noise_seed, 7);
	assert.equal(next["269"].inputs.image, "abu.png");
	assert.equal(applied.length, 4);
	assert.deepEqual(missing, []);
	assert.equal(graph["302"].inputs.text, "", "原图不能被改写");
});

await test("缺 needs 时报告缺失,不静默跑默认值", () => {
	const { missing } = applyRecipe(graph, recipe, { prompt: "x", negative: "y", seed: 1 });
	assert.deepEqual(missing, ["firstFrame"]);
});

await test("映射到不存在的节点会被指出", () => {
	const bad = { ...recipe, params: { ...recipe.params, prompt: "999.inputs.text" } };
	const { ignored } = applyRecipe(graph, bad, { prompt: "x", firstFrame: "a.png" });
	assert.equal(ignored.length, 1);
	assert.match(ignored[0], /999/);
});

await test("splitTarget 接受两种写法", () => {
	assert.deepEqual(splitTarget("302.inputs.text"), ["302", "text"]);
	assert.deepEqual(splitTarget("302.text"), ["302", "text"]);
	assert.throws(() => splitTarget("bad"));
});

await test("指纹:同参同值,改种子/改 revision 都变", () => {
	const base = { recipeId: "ltx2_i2v", revision: 1, sha256: "abc", values: { seed: 1, prompt: "x" }, inputs: { "c-abu": "a0001" } };
	const a = renderFingerprint(base);
	const b = renderFingerprint({ ...base, values: { seed: 1, prompt: "x" } });
	const c = renderFingerprint({ ...base, values: { seed: 2, prompt: "x" } });
	const d = renderFingerprint({ ...base, revision: 2 });
	assert.equal(a, b);
	assert.notEqual(a, c);
	assert.notEqual(a, d);
	assert.match(a, /^r-[0-9a-f]{8}$/);
});

await test("队列位置可读", () => {
	assert.deepEqual(measureQueue({ queue_running: [[1, "p1"]], queue_pending: [] }, "p1"), {
		position: 0,
		running: 1,
		pending: 0,
	});
	assert.deepEqual(measureQueue({ queue_running: [], queue_pending: [[1, "x"], [2, "p1"]] }, "p1"), {
		position: 2,
		running: 0,
		pending: 2,
	});
	assert.equal(measureQueue({ queue_running: [], queue_pending: [] }, "p1"), null);
});

await test("输出收集能区分视频与图片", () => {
	const files = collectOutputs({
		outputs: {
			75: { gifs: [{ filename: "a.mp4", subfolder: "video", type: "output" }] },
			9: { images: [{ filename: "b.png", subfolder: "", type: "output" }] },
		},
	});
	assert.equal(files.length, 2);
	assert.equal(files[0].kind, "video");
	assert.equal(files[1].kind, "images");
});

/* ───────────── 假 ComfyUI ───────────── */

const calls = { prompt: 0, history: 0, view: 0, upload: 0 };
let historyHits = 0;

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (url.pathname === "/system_stats") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ system: { comfyui_version: "0.32.0" } }));
		return;
	}
	if (url.pathname === "/userdata") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(["a.json", "b.txt", "c.json"]));
		return;
	}
	if (url.pathname === "/prompt" && req.method === "POST") {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			calls.prompt += 1;
			const parsed = JSON.parse(body);
			if (!parsed.prompt || !parsed.client_id) {
				res.writeHead(400).end("bad");
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ prompt_id: "p-1", number: 3 }));
		});
		return;
	}
	if (url.pathname === "/queue") {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
		return;
	}
	if (url.pathname === "/history/p-1") {
		historyHits += 1;
		calls.history += 1;
		if (historyHits < 2) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				"p-1": {
					status: { completed: true, status_str: "success" },
					outputs: { 75: { gifs: [{ filename: "out.mp4", subfolder: "", type: "output" }] } },
				},
			}),
		);
		return;
	}
	if (url.pathname === "/view") {
		calls.view += 1;
		res.writeHead(200, { "content-type": "video/mp4" });
		res.end(Buffer.from("MP4BYTES"));
		return;
	}
	if (url.pathname === "/upload/image") {
		calls.upload += 1;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ name: "uploaded-abu.png", subfolder: "dsh-video-factory", type: "input" }));
		return;
	}
	res.writeHead(404).end("no");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const client = new ComfyClient({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 5000 });

await test("stats 可达", async () => {
	const stats = await client.stats();
	assert.equal(stats.system.comfyui_version, "0.32.0");
});

await test("listWorkflows 只返回 json", async () => {
	const list = await client.listWorkflows();
	assert.deepEqual(list, ["a.json", "c.json"]);
});

await test("submit → 轮询 → 下载 全链路", async () => {
	const { promptId } = await client.submit(graph);
	assert.equal(promptId, "p-1");
	const ticks = [];
	const entry = await client.waitFor(promptId, { intervalMs: 10, onTick: (t) => ticks.push(t) });
	assert.equal(entry.status.completed, true);
	const [file] = collectOutputs(entry);
	const buffer = await client.download(file);
	assert.equal(buffer.toString(), "MP4BYTES");
	assert.ok(ticks.length >= 1, "至少回调一次进度");
	assert.equal(calls.view, 1);
});

await test("空工作流被拒绝", async () => {
	await assert.rejects(() => client.submit({}), /工作流为空/);
});

await test("上传参考图返回可用文件名", async () => {
	const result = await client.uploadImage(Buffer.from("img"), { filename: "abu.png" });
	assert.equal(result.name, "uploaded-abu.png");
	assert.equal(calls.upload, 1);
});

await test("连不上时报 unreachable 而不是抛底层错误", async () => {
	const dead = new ComfyClient({ baseUrl: "http://127.0.0.1:1", timeoutMs: 300 });
	await assert.rejects(() => dead.stats(), (error) => error.code === "unreachable" || error.code === "timeout");
});

server.close();

console.log(`comfy: ${results.length} 项`);
console.log(results.join("\n"));
