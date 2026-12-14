/**
 * test/prompt.test.mjs — 「生成最终提示词」的双语流程。
 *
 * 不连真模型:用假的 llm.stream 依次返回英文六段、中文回译,
 * 验证落盘的 finalEn / final、返回结构、以及渲染与检查优先用英文。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

const EN = `subject_definitions:
<Subject 1> is a beetle (<Picture 1>), dark brown with white spots (S1).
summary:
[reference generation] A follow shot follows the beetle onto the lamp shade.
retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - identity, shape and spots stay identical.
detailed_description:
Warm illustrated style. [Shot 1] Close-up from behind the beetle as it flies across the room and lands on the lamp shade.
overall_soundscape:
Wing buzz, room tone, paper rustle.
non_diegetic_music:
N/A`;

const ZH = `subject_definitions:
<Subject 1> 是一只甲虫(<Picture 1>),深褐色带白点(S1)。
summary:
[reference generation] 跟拍甲虫飞落到灯罩上。
retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - 外形与斑点保持不变。
detailed_description:
暖色插画风。[Shot 1] 从甲虫身后特写,它飞过房间落在灯罩上。
overall_soundscape:
翅膀嗡嗡声、房间底噪、纸张摩擦声。
non_diegetic_music:
N/A`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-"));
const calls = [];
const llm = {
	// 第一次给英文,第二次给中文回译
	stream({ messages }) {
		calls.push(messages[messages.length - 1].content[0].text);
		const text = calls.length === 1 ? EN : ZH;
		return (async function* () {
			yield { type: "text-delta", text };
			yield { type: "finish", reason: { kind: "stop" } };
		})();
	},
};
const service = new VideoService({
	root,
	git: false,
	llm,
	defaultModel: () => ({ provider: "fake", model: "fake-model" }),
	logger: { info() {}, warn() {}, error() {} },
});

const project = await service.createProject({ name: "双语提示词", aspect: "16:9" });
await service.upsertShot(project.id, {
	label: "镜头1",
	shot: { duration: 5 },
	prompt: { positive: "跟着天牛飞向台灯,它落灯罩上收翅。" },
});
const shotId = service.store.listShots(service.store.resolveProject(project.id))[0].id;

await test("生成一次会产生英文定稿 + 中文回译", async () => {
	const out = await service.buildShotPrompt(project.id, shotId);
	assert.equal(out.en, EN);
	assert.equal(out.zh, ZH);
	assert.equal(calls.length, 2, "应该调用两次模型(先英文,再回译)");
	assert.match(calls[0], /Ref2VA|reference guide|Reference guide/i, "第一次要把 skill 指南交给模型");
});

await test("中文回译被截断时会再要一次,补齐六段", async () => {
	const root3 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-cut-"));
	const TRUNCATED = ZH.slice(0, ZH.indexOf("detailed_description:"));
	let n = 0;
	const partial = {
		stream() {
			n += 1;
			const text = n === 1 ? EN : n === 2 ? TRUNCATED : ZH; // 英文 → 截断中文 → 完整中文
			return (async function* () {
				yield { type: "text-delta", text };
				yield { type: "finish", reason: { kind: "stop" } };
			})();
		},
	};
	const svc = new VideoService({ root: root3, git: false, llm: partial, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { info() {}, warn() {}, error() {} } });
	const proj = await svc.createProject({ name: "截断", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "草稿" } });
	const sid = svc.store.listShots(svc.store.resolveProject(proj.id))[0].id;
	const out = await svc.buildShotPrompt(proj.id, sid);
	assert.equal(n, 3, "应该调用三次:英文 + 截断的中文 + 补齐的中文");
	assert.match(out.zh, /non_diegetic_music/, "最终中文要有全部六段");
	assert.equal(out.zhError, "", "补齐后不应再报错");
});

await test("中文回译失败时:英文照样保存,并把原因带回来", async () => {
	const root2 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-fail-"));
	let n = 0;
	const flaky = {
		stream() {
			n += 1;
			const fail = n > 1; // 第一次英文成功,之后回译一律失败
			return (async function* () {
				if (fail) yield { type: "finish", reason: { kind: "error", failure: { code: "rate-limit" } } };
				else {
					yield { type: "text-delta", text: EN };
					yield { type: "finish", reason: { kind: "stop" } };
				}
			})();
		},
	};
	const svc = new VideoService({ root: root2, git: false, llm: flaky, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { info() {}, warn() {}, error() {} } });
	const proj = await svc.createProject({ name: "回译失败", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "草稿" } });
	const sid = svc.store.listShots(svc.store.resolveProject(proj.id))[0].id;
	const out = await svc.buildShotPrompt(proj.id, sid);
	assert.match(out.en, /subject_definitions:/, "英文要保住");
	assert.equal(out.zh, "", "中文为空");
	assert.match(out.zhError, /rate-limit|失败/, "要把失败原因带回来,而不是静默吞掉");
	const saved = svc.store.getShot(svc.store.resolveProject(proj.id), sid);
	assert.match(saved.prompt.finalEn, /subject_definitions:/);
});

await test("参考图只认 @ 引用:长名优先、按出现顺序、最多 9 张", async () => {
	const svc = new VideoService({ root, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const entities = [
		{ id: "l-room", label: "房间" },
		{ id: "l-deskroom", label: "书桌房间" },
		{ id: "p-lamp", label: "台灯" },
		{ id: "c-bug", label: "天牛" },
		{ id: "c-xixi", label: "希希" },
	];
	const ids = svc.syncRefsFromText({ prompt: { positive: "镜头跟着 @天牛 飞进 @书桌房间,落在 @台灯上。" }, beat: "跟拍天牛" }, entities);
	assert.deepEqual(ids, ["c-bug", "l-deskroom", "p-lamp"], "按出现顺序;长名优先,不会被「房间」抢");

	// 没写 @ 的名字不算:正文里的「房间里」不能把「房间」拉进来,beat 里的天牛也不算
	const bare = svc.syncRefsFromText({ prompt: { positive: "希希在书桌房间里跳舞" }, beat: "跟拍天牛飞向台灯" }, entities);
	assert.deepEqual(bare, [], "只有 @ 引用的才算参考图");

	// @希希-说 这种带后缀的写法要认得出「希希」
	const spoken = svc.syncRefsFromText({ prompt: { positive: "@希希-说:你好呀" } }, entities);
	assert.deepEqual(spoken, ["c-xixi"]);
});

await test("启动对账只动带 @ 的分镜,老分镜的参考槽不动", async () => {
	const root5 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-sync-"));
	const svc = new VideoService({ root: root5, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "对账", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "无引用", prompt: { positive: "没有 @ 的老提示词" }, refMap: ["c-old"] });
	await svc.upsertShot(proj.id, { label: "有引用", prompt: { positive: "@希希 在跳舞" }, refMap: ["c-old"] });
	await svc.syncRefsForProject(proj.id);
	const shots = svc.store.listShots(svc.store.resolveProject(proj.id));
	assert.deepEqual(shots[0].refMap, ["c-old"], "没 @ 的分镜不能被清空");
	assert.deepEqual(shots[1].refMap, ["c-old"], "带 @ 但一个实体都没认出来时也不动,免得把参考图清空");
});

await test("两份文稿都落盘", async () => {
	const saved = service.store.getShot(service.store.resolveProject(project.id), shotId);
	assert.equal(saved.prompt.finalEn, EN);
	assert.equal(saved.prompt.final, ZH);
});

await test("渲染与检查优先用英文", async () => {
	const check = service.checkShot(project.id, shotId);
	assert.match(check.text, /^subject_definitions:/);
	assert.match(check.text, /<Subject 1> is a beetle/, "提交给模型的是英文那份");
	assert.equal(check.ok, true);
});

await test("没有英文时退回中文", async () => {
	service.store.upsertShot(service.store.resolveProject(project.id), { id: shotId, prompt: { finalEn: "" } });
	const check = service.checkShot(project.id, shotId);
	assert.match(check.text, /<Subject 1> 是一只甲虫/, "英文为空时用中文");
});

await test("加/减参考素材改写 refMap 并清掉钉死的 refs", async () => {
	const svc = new VideoService({ root, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "参考槽", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "画面" }, refMap: ["c-a"], refs: ["a0001"] });
	const sid = svc.store.listShots(svc.store.resolveProject(proj.id))[0].id;
	const out = await svc.setShotRefMap(proj.id, { shotId: sid, refMap: ["c-a", "l-b", ""] });
	assert.deepEqual(out.refMap, ["c-a", "l-b"], "空 id 要被丢掉");
	const saved = svc.store.getShot(svc.store.resolveProject(proj.id), sid);
	assert.deepEqual(saved.refMap, ["c-a", "l-b"]);
	assert.deepEqual(saved.refs, [], "钉死的 refs 要清掉,否则新顺序不生效");
});

await test("生成时把角色设定(性别/年龄)交给模型", async () => {
	const root6 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-meta-"));
	const seen = [];
	const spy = {
		stream({ messages }) {
			seen.push(messages[messages.length - 1].content[0].text);
			const text = seen.length === 1 ? EN : ZH;
			return (async function* () {
				yield { type: "text-delta", text };
				yield { type: "finish", reason: { kind: "stop" } };
			})();
		},
	};
	const svc = new VideoService({ root: root6, git: false, llm: spy, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "设定", aspect: "16:9" });
	// 直接用 store 写一个带设定的角色 + 基准图,省去造图片文件
	const store = svc.store;
	const p = store.resolveProject(proj.id);
	const projectDir = store.projectDir(p);
	const dir = path.join(projectDir, "assets", "cast", "c-boy");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "a1.png"), "fake");
	fs.writeFileSync(
		path.join(dir, "entity.json"),
		JSON.stringify({ id: "c-boy", kind: "cast", label: "希希", description: "10 岁男孩,约 1.4 米高", heightMeters: 1.4, canonical: "a0001", candidates: ["a0001"], voice: "" }),
	);
	fs.writeFileSync(
		path.join(projectDir, "assets", "manifest.json"),
		JSON.stringify({ a0001: { path: "assets/cast/c-boy/a1.png", mime: "image/png" } }),
	);
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "@希希 在跳舞" }, refMap: ["c-boy"] });
	const sid = store.listShots(store.resolveProject(proj.id))[0].id;
	await svc.buildShotPrompt(proj.id, sid);
	assert.match(seen[0], /10 岁男孩/, "设定要出现在交给模型的映射里");
	assert.match(seen[0], /never infer or swap them/i, "要明确要求不得改写性别年龄");
});

await test("video_shot_patch:不传字段是读,传了只改这些字段并给 diff", async () => {
	const root7 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-prompt-patch-"));
	const svc = new VideoService({ root: root7, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "patch", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "旧草稿" }, shot: { duration: 5 } });
	const sid = svc.store.listShots(svc.store.resolveProject(proj.id))[0].id;

	// 读
	const read = await svc.patchShot(proj.id, { shot: sid });
	assert.equal(read.readOnly, true);
	assert.equal(read.shot.positive, "旧草稿");

	// 只改草稿 + 时长:其他字段不能被清掉
	const out = await svc.patchShot(proj.id, { shot: sid, positive: "新草稿", duration: 6 });
	assert.deepEqual(out.changed.map((item) => item.field).sort(), ["duration", "positive"]);
	assert.equal(out.shot.positive, "新草稿");
	assert.equal(out.shot.duration, 6);
	assert.equal(out.shot.finalEn, "", "没传的字段保持原样");
});

await test("小窗问答:模型可以调 video_shot_patch 改分镜,再给结论", async () => {
	const root8 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-chat-"));
	let round = 0;
	const llm2 = {
		stream({ messages }) {
			round += 1;
			const text =
				round === 1
					? JSON.stringify({ tool: "video_shot_patch", args: { shot: "s0001", positive: "他躲到椅子后面" } })
					: "已把草稿改成他躲到椅子后面。";
			return (async function* () {
				yield { type: "text-delta", text };
				yield { type: "finish", reason: { kind: "stop" } };
			})();
		},
	};
	const svc = new VideoService({ root: root8, git: false, llm: llm2, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "chat", aspect: "16:9" });
	await svc.upsertShot(proj.id, { label: "镜头1", prompt: { positive: "旧草稿" } });
	const sid = svc.store.listShots(svc.store.resolveProject(proj.id))[0].id;
	const out = await svc.askChat(proj.id, { messages: [{ role: "user", text: "让他躲起来" }] });
	assert.equal(out.toolCalls.length, 1, "应该调了一次工具");
	assert.deepEqual(out.toolCalls[0].result.changed.map((item) => item.field), ["positive"]);
	const saved = svc.store.getShot(svc.store.resolveProject(proj.id), sid);
	assert.equal(saved.prompt.positive, "他躲到椅子后面", "工具真的写进了数据");
	assert.match(out.text, /已把草稿改/);
});

await test("小窗要用的方法一个都不能少(防误删)", () => {
	const svc = new VideoService({ root, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	for (const name of ["chatOpen", "chatSend", "chatRead", "chatProbe", "patchShot", "notePanelTool", "syncRefsFromText"]) {
		assert.equal(typeof svc[name], "function", `缺方法:${name}`);
	}
});

await test("工作流:全局库可见、本集可启用、可提升到全局", async () => {
	const root9 = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-recipe-"));
	const svc = new VideoService({ root: root9, git: false, llm, defaultModel: () => ({ provider: "fake", model: "m" }), logger: { warn() {} } });
	const proj = await svc.createProject({ name: "工作流", aspect: "16:9" });
	const p = svc.store.resolveProject(proj.id);
	// 项目级一条 + 全局库一条
	const globalDir = svc.store.recipesDir(null);
	fs.mkdirSync(globalDir, { recursive: true });
	fs.mkdirSync(svc.store.recipesDir(p), { recursive: true });
	const recipe = (id, kind, promptKey) => ({ id, kind, name: id, revision: 1, file: "w.json", params: { prompt: promptKey }, needs: ["prompt"] });
	fs.writeFileSync(path.join(globalDir, "g1.json"), JSON.stringify(recipe("g1", "t2v", "1.inputs.text")));
	fs.writeFileSync(path.join(svc.store.recipesDir(p), "p1.json"), JSON.stringify(recipe("p1", "r2v", "1.inputs.text")));

	const list = svc.listRecipesForUI(proj.id);
	assert.deepEqual(list.map((item) => [item.id, item.scope]).sort(), [["g1", "global"], ["p1", "project"]]);

	await svc.useRecipe(proj.id, { recipeId: "g1" });
	const after = svc.store.resolveProject(proj.id);
	assert.ok((after.recipes?.enabled ?? []).includes("g1"), "要进启用列表");
	assert.equal(after.recipes?.default?.t2v, "g1", "要设成该类型的默认");

	await svc.promoteRecipe(proj.id, { recipeId: "p1" });
	assert.ok(fs.existsSync(path.join(globalDir, "p1.json")), "本集的要能提升到全局");
});

console.log("\nprompt:");
for (const line of results) console.log(line);
console.log(`prompt: ${results.filter((l) => l.startsWith("  ✓")).length} 项`);
