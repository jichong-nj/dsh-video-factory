/**
 * test/recipe.test.mjs — 工作流导入与映射推断(不联网)。
 * 运行:node test/recipe.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectRoles } from "../lib/recipe-import.mjs";
import { countRefSlots, pruneUnusedRefSlots, pruneUnusedAudioSlots } from "../lib/service.mjs";
import { VideoService } from "../lib/service.mjs";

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

const graph = {
	"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
	"2": { class_type: "CLIPTextEncode", inputs: { text: "low quality, blurry, watermark" } },
	"3": { class_type: "RandomNoise", inputs: { noise_seed: 42 } },
	"4": { class_type: "LoadImage", inputs: { image: "ref.png" } },
	"5": { class_type: "EmptyLTXVLatentVideo", inputs: { width: 768, height: 1344, length: 121 } },
	"6": { class_type: "SaveVideo", inputs: { filename_prefix: "video/x" } },
};

await test("能识别 提示词/负向/种子/首帧/尺寸/帧数", async () => {
	const detected = detectRoles(graph);
	assert.equal(detected.kind, "i2v");
	assert.equal(detected.params.prompt, "1.inputs.text");
	assert.equal(detected.params.negative, "2.inputs.text");
	assert.equal(detected.params.seed, "3.inputs.noise_seed");
	assert.equal(detected.params.firstFrame, "4.inputs.image");
	assert.equal(detected.params.width, "5.inputs.width");
	assert.equal(detected.params.height, "5.inputs.height");
	assert.equal(detected.params.frames, "5.inputs.length");
	assert.deepEqual(detected.needs.sort(), ["firstFrame", "prompt"]);
	assert.deepEqual(detected.unmatched, []);
});

await test("多个正向候选时不替人选,并说明原因", async () => {
	const ambiguous = {
		"1": { class_type: "CLIPTextEncode", inputs: {} },
		"2": { class_type: "CLIPTextEncode", inputs: {} },
		"3": { class_type: "CLIPTextEncode", inputs: { text: "ugly, blurry" } },
	};
	const detected = detectRoles(ambiguous);
	assert.equal(detected.params.prompt, undefined, "有歧义就不能猜");
	assert.equal(detected.params.negative, "3.inputs.text");
	assert.ok(detected.unmatched.includes("prompt"));
	assert.match(detected.notes.join(" "), /候选文本节点/);
});

await test("参考生视频:每张 LoadImage 一个槽位", async () => {
	const r2v = {
		"1": { class_type: "PrimitiveStringMultiline", inputs: { value: "一位穿斗篷的女孩站在森林里,童话插画风格" } },
		"2": { class_type: "LoadImage", inputs: { image: "girl.png" } },
		"3": { class_type: "LoadImage", inputs: { image: "cat.png" } },
		"4": { class_type: "LoadImage", inputs: { image: "owl.png" } },
		"5": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { ref_image_size: "match" } },
		"6": { class_type: "SaveVideo", inputs: {} },
	};
	const detected = detectRoles(r2v);
	assert.equal(detected.kind, "r2v");
	assert.equal(detected.refs, 3, "三张参考图就是三个槽位");
	assert.equal(detected.params.ref1, "2.inputs.image");
	assert.equal(detected.params.ref2, "3.inputs.image");
	assert.equal(detected.params.ref3, "4.inputs.image");
	assert.equal(detected.params.prompt, "1.inputs.value");
	assert.deepEqual(detected.needs, ["prompt"], "参考图是可选槽位,不该进 needs");
});

await test("没有首帧时按文生视频归类", async () => {
	const t2v = { "1": { class_type: "CLIPTextEncode", inputs: { text: "a cat" } }, "2": { class_type: "SaveVideo", inputs: {} } };
	const detected = detectRoles(t2v);
	assert.equal(detected.kind, "t2v");
	assert.ok(!detected.needs.includes("firstFrame"));
});

await test("提交前摘掉没用到的参考图槽位", async () => {
	const graph = {
		"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
		"10": { class_type: "LoadImage", inputs: { image: "a.png" } },
		"11": { class_type: "LoadImage", inputs: { image: "b.png" } },
		"12": { class_type: "LoadImage", inputs: { image: "c.png" } },
		"20": {
			class_type: "MiniMaxH3ReferenceToVideo",
			inputs: {
				prompt: ["1", 0],
				"ref_images.ref_image_0": ["10", 0],
				"ref_images.ref_image_1": ["11", 0],
				"ref_images.ref_image_2": ["12", 0],
			},
		},
	};
	const recipe = { refs: 3, params: { prompt: "1.inputs.text", ref1: "10.inputs.image", ref2: "11.inputs.image", ref3: "12.inputs.image" } };
	assert.equal(countRefSlots(recipe), 3);
	const result = pruneUnusedRefSlots(graph, recipe, 1);
	assert.equal(result.removed, 2, "只留一个槽位,应摘掉另外两个");
	assert.equal(graph["11"], undefined);
	assert.equal(graph["12"], undefined);
	assert.deepEqual(Object.keys(graph["20"].inputs).filter((k) => k.startsWith("ref_images")), ["ref_images.ref_image_0"]);
	// 用满时不摘
	const full = pruneUnusedRefSlots(structuredClone(graph), recipe, 3);
	assert.equal(full.removed, 0);
});

await test("音频槽位:recipe 没登记也要摘干净,空的 LoadAudio 绝不能进图", async () => {
	// 事故:某集重新导入 recipe,params 里没有 audio1..3,
	// 三个 audio="" 的 LoadAudio 留在图里 → ComfyUI 报 av.error.IsADirectoryError: input
	const makeGraph = (audio0 = "") => ({
		"136": {
			class_type: "MiniMaxH3ReferenceToVideo",
			inputs: {
				prompt: ["138", 0],
				"ref_audios.ref_audio_0": ["200", 0],
				"ref_audios.ref_audio_1": ["201", 0],
				"ref_audios.ref_audio_2": ["202", 0],
			},
		},
		"138": { class_type: "PrimitiveStringMultiline", inputs: { value: "x" } },
		"200": { class_type: "LoadAudio", inputs: { audio: audio0 } },
		"201": { class_type: "LoadAudio", inputs: { audio: "" } },
		"202": { class_type: "LoadAudio", inputs: { audio: "" } },
	});
	const recipe = { refs: 0, params: { prompt: "138.inputs.value" } };

	// 没有音色:三个槽位全摘,连线一并断
	const g0 = makeGraph();
	assert.equal(pruneUnusedAudioSlots(g0, recipe, 0).removed, 3);
	assert.equal(g0["200"], undefined);
	assert.equal(g0["202"], undefined);
	assert.deepEqual(Object.keys(g0["136"].inputs).filter((key) => key.startsWith("ref_audios")), [], "悬空连线必须一起删");

	// 有 1 个音色(且已填入文件):只留第 1 槽
	const g1 = makeGraph("c-lirrvy-voice.wav");
	assert.equal(pruneUnusedAudioSlots(g1, recipe, 1).removed, 2);
	assert.notEqual(g1["200"], undefined, "已填音频的槽位要留");
	assert.deepEqual(Object.keys(g1["136"].inputs).filter((key) => key.startsWith("ref_audios")), ["ref_audios.ref_audio_0"]);

	// 说好留 1 个却没填文件:也要摘掉,否则又变成 IsADirectoryError
	const g2 = makeGraph("");
	pruneUnusedAudioSlots(g2, recipe, 1);
	assert.equal(g2["200"], undefined, "空路径的 LoadAudio 不能进图");
	assert.deepEqual(Object.keys(g2["136"].inputs).filter((key) => key.startsWith("ref_audios")), []);
});

/* ── 导入落盘 ── */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-recipe-"));
const service = new VideoService({ root, git: false, logger: { warn() {} } });
const project = await service.createProject({ name: "导入", resolution: "720x1280" });
const workflowFile = path.join(root, "ltx.api.json");
fs.writeFileSync(workflowFile, JSON.stringify({ prompt: graph }, null, 2));

await test("导入:复制进项目、保存 recipe、能通过离线校验", async () => {
	const result = await service.importRecipe(project.id, { filePath: workflowFile, id: "ltx2_i2v", name: "LTX-2 图生视频" });
	assert.equal(result.recipe.id, "ltx2_i2v");
	assert.equal(result.recipe.file, "api/ltx2_i2v.api.json");
	assert.ok(fs.existsSync(path.join(project.dir, "recipes", "api", "ltx2_i2v.api.json")));
	assert.ok(result.recipe.sha256, "要记工作流哈希");
	const check = service.validateRecipe(project.id, "ltx2_i2v");
	assert.equal(check.ok, true, JSON.stringify(check.problems));
	assert.equal(check.nodes, 6);
});

await test("导入后自动成为该类别默认 recipe", async () => {
	const fresh = await service.getProject(project.id);
	assert.equal(fresh.recipes.length, 1);
	assert.equal(fresh.recipes[0].id, "ltx2_i2v");
});

await test("UI 格式(非 API)会被拒绝并给出指引", async () => {
	const uiFile = path.join(root, "ui.json");
	fs.writeFileSync(uiFile, JSON.stringify({ nodes: [{ id: 1, type: "KSampler" }], links: [] }));
	await assert.rejects(
		() => service.importRecipe(project.id, { filePath: uiFile }),
		/API 格式|导出/,
	);
});

await test("路径不存在时明确报错", async () => {
	await assert.rejects(() => service.importRecipe(project.id, { filePath: path.join(root, "nope.json") }), /找不到/);
});

console.log(`recipe: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
