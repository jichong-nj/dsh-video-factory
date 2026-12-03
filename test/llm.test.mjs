/**
 * test/llm.test.mjs — 用模型拆分镜/改剧本的路径(不联网,注入假 stream)。
 * 运行:node test/llm.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	appendPictureBindings,
	assembleText,
	buildShotPrompt,
	buildTranslatePrompt,
	cleanTranslated,
	extractJson,
	extractJsonSafe,
	ensurePicturePrefix,
	hasPictureRefs,
	normalizeRefined,
	normalizeShots,
	verifyTranslation,
} from "../lib/llm.mjs";
import { VideoService, appendSceneClauses, checkDialogueSource, checkPrompt, expandMentions, injectionText, normalizeDialogueLines, toHumanDialogue } from "../lib/service.mjs";
import { cameraTag, hoistCameraTag } from "../lib/camera.mjs";
import { hasCharacterRefs } from "../lib/llm.mjs";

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

async function* streamOf(chunks) {
	for (const chunk of chunks) yield chunk;
}

const textStream = (text) =>
	streamOf([
		{ type: "text-delta", index: 0, text: text.slice(0, 10) },
		{ type: "text-delta", index: 0, text: text.slice(10) },
		{ type: "finish", reason: { kind: "stop" } },
	]);

/* ── 纯函数 ── */

await test("assembleText 拼 delta,遇 finish error 抛出", async () => {
	assert.equal(await assembleText(textStream("hello world")), "hello world");
	await assert.rejects(
		() => assembleText(streamOf([{ type: "text-delta", text: "x" }, { type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMIT" } } }])),
		/RATE_LIMIT/,
	);
});

await test("extractJson 容忍围栏与前后解释", async () => {
	assert.deepEqual(extractJson('这里是结果:\n```json\n{"shots":[{"beat":"a"}]}\n```\n完'), { shots: [{ beat: "a" }] });
	assert.deepEqual(extractJson('[{"beat":"x"}]'), [{ beat: "x" }]);
	assert.throws(() => extractJson("没有 JSON"), /没有 JSON/);
});

await test("截断的 JSON 能抢救出完整镜头", async () => {
	const full = JSON.stringify({ shots: [{ label: "一", beat: "a", prompt: "x" }, { label: "二", beat: "b", prompt: "y" }] });
	const cut = full.slice(0, full.length - 12);
	const parsed = extractJsonSafe(cut);
	assert.equal(parsed.truncated, true, "应标记为截断");
	assert.equal(parsed.value.shots.length, 1, "只保留完整的那一镜");
	// 连一个完整元素都没有时,必须老实报错
	assert.throws(() => extractJsonSafe('{"shots":[{"beat":"a"'), /不完整/);
});

await test("normalizeShots 丢掉没内容的条目,补默认时长", async () => {
	const shots = normalizeShots({
		shots: [
			{ label: "开场", beat: "阿布追蝴蝶", prompt: "晨光草地", duration: 4 },
			{ label: "空镜" },
			{ label: "旱季", beat: "河水退去", prompt: { positive: "干涸河床" }, size: "全景", move: "缓推" },
		],
	});
	assert.equal(shots.length, 2);
	assert.equal(shots[0].prompt.positive, "晨光草地");
	assert.equal(shots[0].shot.duration, 4);
	assert.equal(shots[1].shot.size, "全景");
	assert.equal(shots[1].shot.duration, 5);
	assert.throws(() => normalizeShots({ shots: [] }), /可用的分镜/);
});

/* ── service 集成(假模型) ── */

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-llm-"));
/** 素材只需要"文件存在",内容无所谓(这里不真的解码图片)。 */
const ballImg = path.join(root, "ball.png");
fs.writeFileSync(ballImg, "x");

const modelReply = {
	shots: [
		{ label: "开场", beat: "阿布在晨光里追蝴蝶", prompt: { positive: "晨光雨林,小狮子追蝴蝶,水彩绘本风", negative: "低清" }, size: "中景", move: "跟拍", duration: 4 },
		{ label: "旱季", beat: "河水退去,阿布看见木牌", prompt: { positive: "干涸河床,一块木牌,小狮子停住", negative: "低清" }, size: "全景", move: "缓推", duration: 6 },
	],
};

/** 依次返回不同的回复,模拟"先拆分镜、再逐镜细化"的多次调用。 */
function scriptedLlm(replies) {
	const calls = [];
	return {
		calls,
		async *stream(options) {
			calls.push(options);
			const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
			yield { type: "text-delta", index: 0, text: reply };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
}

function fakeLlm(reply = JSON.stringify(modelReply)) {
	const calls = [];
	return {
		calls,
		async *stream(options) {
			calls.push(options);
			yield { type: "text-delta", index: 0, text: reply };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
}

const llm = fakeLlm();
const service = new VideoService({
	root,
	git: true,
	pollIntervalMs: 10,
	logger: { info() {}, warn() {} },
	llm,
	defaultModel: () => ({ provider: "fake-provider", model: "fake-model" }),
});

const project = await service.createProject({ name: "模型拆分镜", aspect: "9:16", resolution: "720x1280", brief: "小狮子遇到旱季" });
await service.writeScript(project.id, { text: "# 剧本\n\n## 开场\n阿布追蝴蝶。\n\n## 旱季\n河水退去,阿布看见木牌。" });

await test("modelStatus 报告可用模型", async () => {
	const status = service.modelStatus();
	assert.equal(status.available, true);
	assert.equal(status.model, "fake-model");
});

await test("planStoryboard 用模型拆出分镜并整板替换", async () => {
	const result = await service.planStoryboard(project.id, {});
	assert.equal(result.created, 2);
	assert.equal(result.model, "fake-model");
	const detail = await service.getProject(project.id);
	assert.deepEqual(detail.shots.map((s) => s.label), ["开场", "旱季"]);
	assert.equal(detail.shots[0].shot.duration, 4);
	assert.match(detail.shots[0].prompt.positive, /水彩/);
	assert.equal(detail.status, "making");
	// 提示词里带上了项目规格与剧本
	const prompt = llm.calls.at(-1);
	assert.match(prompt.messages[1].content[0].text, /目标成片约 60 秒/);
	assert.match(prompt.messages[1].content[0].text, /## 旱季/);
	assert.ok(prompt.maxTokens >= 8192, `输出额度太小会截断,当前 ${prompt.maxTokens}`);
});

await test("截断的输出不会整批失败:救出多少算多少", async () => {
	const full = JSON.stringify(modelReply);
	const cut = full.slice(0, Math.floor(full.length * 0.72));
	const svc = new VideoService({ root, git: false, llm: fakeLlm(cut), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "截断", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 开场\n阿布追蝴蝶。\n\n## 旱季\n河水退去。" });
	const result = await svc.planStoryboard(p.id, {});
	assert.equal(result.truncated, true);
	assert.ok(result.created >= 1, "至少保留一镜");
});

await test("模型返回非 JSON 时重试一次,仍失败则报 parse", async () => {
	const bad = fakeLlm("我觉得这样更好,但我就是不给你 JSON。");
	const svc = new VideoService({ root, git: false, llm: bad, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	await svc.createProject({ name: "坏输出", resolution: "720x1280" }).then((p) => svc.writeScript(p.id, { text: "## 一\n内容。" }));
	const projects = svc.listProjects();
	await assert.rejects(() => svc.planStoryboard(projects[0].id, {}), /没有 JSON|JSON/);
	assert.equal(bad.calls.length, 2, "应当重试一次");
});

await test("第一步只拆结构:没有提示词,标记为待细化", async () => {
	const outline = JSON.stringify({
		shots: [
			{ label: "雨林晨雾", beat: "薄雾里露出树冠", size: "大远景", move: "缓慢横移", duration: 5 },
			{ label: "阿布探头", beat: "小狮子从草丛探出脑袋", size: "中近景", move: "固定", duration: 4 },
		],
	});
	const llm1 = scriptedLlm([outline]);
	const svc = new VideoService({ root, git: false, llm: llm1, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "结构", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n薄雾。\n\n## 二\n阿布探出头。" });
	const result = await svc.planStoryboard(p.id, {});
	assert.equal(result.created, 2);
	assert.equal(result.pending, 2, "两镜都应待细化");
	const detail = await svc.getProject(p.id);
	assert.equal(detail.shots[0].detail, "outline");
	assert.equal(detail.shots[0].prompt.positive, "", "不能拿 beat 冒充提示词");
	assert.match(llm1.calls[0].messages[0].content[0].text, /不写生成提示词|只做结构/);
});

await test("第二步逐镜细化:补上长提示词并校正景别运镜", async () => {
	const longPositive = "清晨的热带雨林,薄雾在树冠之间缓慢流动,金色晨光斜射成束,一只金棕色绒毛的小狮子从高高的草丛里探出圆脑袋,耳朵抖动,露珠从绒毛上滑落,大远景缓慢横移。";
	const reply = JSON.stringify({ prompt: { positive: longPositive, negative: "低清,畸形" }, size: "大远景", move: "缓慢横移至右", duration: 6 });
	const llm2 = scriptedLlm([reply]);
	const svc = new VideoService({ root, git: false, llm: llm2, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "细化", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n薄雾里露出树冠。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "雨林晨雾", beat: "薄雾里露出树冠", shot: { duration: 5 } }]);
	const refined = await svc.refineShot(p.id, shots.ids[0]);
	assert.equal(refined.detail, "refined");
	assert.equal(refined.prompt.positive.length, longPositive.length);
	assert.equal(refined.shot.duration, 6, "细化可以修正时长");
	assert.match(refined.shot.move, /横移/);
	// 喂给模型的是"这一镜 + 前后镜",不是整块分镜板
	const call = llm2.calls[0].messages[1].content[0].text;
	assert.match(call, /本镜/);
	assert.ok(call.length < 4000, "单镜提示词不该把整本剧本塞进去");
});

await test("细化结果太短会被拒,不静默接受", async () => {
	const llm3 = scriptedLlm([JSON.stringify({ prompt: { positive: "一个小狮子" } })]);
	const svc = new VideoService({ root, git: false, llm: llm3, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "短提示词", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "镜", beat: "内容" }]);
	await assert.rejects(() => svc.refineShot(p.id, shots.ids[0]), /太短/);
});

await test("预览模式:只交方案,不落盘", async () => {
	const longText = "画面里是热带雨林的清晨,薄雾缓慢流动,一只金棕色的小狮子从草丛探出圆脑袋,露珠从绒毛上滑落,中景缓慢推近。";
	const llm5 = scriptedLlm([JSON.stringify({ prompt: { positive: longText, negative: "低清" }, size: "中景", move: "推近", duration: 6 })]);
	const svc = new VideoService({ root, git: false, llm: llm5, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "预览", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n阿布探头。" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "阿布探头", prompt: { positive: "原始提示词内容足够长一些" } }]);
	const before = (await svc.getProject(p.id)).shots[0];
	const preview = await svc.refineShot(p.id, shots.ids[0], { preview: true });
	assert.equal(preview.applied, false);
	assert.equal(preview.prompt.positive, longText);
	assert.equal(preview.previous.prompt.positive, before.prompt.positive, "要带回旧值,卡片才能对比");
	const after = (await svc.getProject(p.id)).shots[0];
	assert.equal(after.prompt.positive, before.prompt.positive, "预览不能写盘");
	assert.equal(after.shot.duration, before.shot.duration);
});

await test("保存方案:写入提示词与景别运镜,并标记 refined", async () => {
	const svc = new VideoService({ root, git: false, logger: { warn() {} } });
	const p = await svc.createProject({ name: "保存方案", resolution: "720x1280" });
	const shots = await svc.applyStoryboard(p.id, [{ label: "一", beat: "阿布探头", shot: { duration: 5 } }]);
	const updated = await svc.applyShotPlan(p.id, shots.ids[0], {
		beat: "阿布从草丛里探出头",
		prompt: { positive: "手工改过的提示词,描述得足够长足够具体,包含主体动作环境光线和镜头语言。", negative: "低清" },
		size: "中近景",
		move: "固定",
		duration: 7,
	});
	assert.equal(updated.detail, "refined");
	assert.match(updated.prompt.positive, /手工改过/);
	assert.equal(updated.shot.size, "中近景");
	assert.equal(updated.shot.duration, 7);
	assert.equal(updated.beat, "阿布从草丛里探出头");
	await assert.rejects(() => svc.applyShotPlan(p.id, shots.ids[0], { prompt: { positive: "  " } }), /不能为空/);
	await assert.rejects(() => svc.applyShotPlan(p.id, shots.ids[0], { prompt: { positive: "x" }, duration: 0 }), /正数/);
});

await test("提示词建构:有参考图时把 <Picture N> 映射写进指令", async () => {
	const prompt = buildShotPrompt({
		shot: { label: "三人同框", beat: "思思、小白和老虎并肩走", shot: { duration: 4 } },
		refs: [
			{ index: 1, label: "思思" },
			{ index: 2, label: "小白" },
		],
	});
	assert.match(prompt.system, /@思思、@小白/, "要教模型写 @名字");
	assert.match(prompt.system, /不要写 <Picture 1>/);
	assert.match(prompt.user, /可用角色:@思思、@小白/);
	// 没有参考图时不应出现这些指令
	const plain = buildShotPrompt({ shot: { label: "空镜", beat: "树林" } });
	assert.ok(!plain.system.includes("<Picture"));
});

await test("hasPictureRefs / appendPictureBindings", async () => {
	assert.equal(hasPictureRefs("<Picture 1> 和 <Picture 2>", [{ index: 1 }, { index: 2 }]), true);
	assert.equal(hasPictureRefs("<Picture 1> 单独", [{ index: 1 }, { index: 2 }]), false);
	const text = appendPictureBindings("两个角色在森林里。", [{ index: 1, label: "思思" }]);
	assert.match(text, /<Picture 1> 是思思/);
	assert.equal(appendPictureBindings("<Picture 1> 在跑", [{ index: 1, label: "思思" }]), "<Picture 1> 在跑");
});

await test("细化时漏了 <Picture N> 会重试,仍漏则补绑定", async () => {
	const noMarker = JSON.stringify({ prompt: { positive: "两个角色并肩走在森林里,阳光斑驳,中景缓慢前移,童话插画风格。" }, size: "中景", move: "前移", duration: 4 });
	const withMarker = JSON.stringify({ prompt: { positive: "<Picture 1> 和 <Picture 2> 并肩走在森林里,阳光斑驳,中景缓慢前移。" }, size: "中景", move: "前移", duration: 4 });
	const images = {
		a: path.join(root, "a.png"),
		b: path.join(root, "b.png"),
	};
	fs.writeFileSync(images.a, "x");
	fs.writeFileSync(images.b, "y");

	const makeProject = async (svc) => {
		const p = await svc.createProject({ name: `ref-${Math.random().toString(36).slice(2, 6)}`, resolution: "720x1280" });
		await svc.writeScript(p.id, { text: "## 一\n三人同行。" });
		const shots = await svc.applyStoryboard(p.id, [{ label: "三人同框", beat: "思思、小白并肩", prompt: { positive: "三个角色在森林里并排走。" } }]);
		const a = await svc.addAsset(p.id, { kind: "cast", entityId: "c-sisi", sourcePath: images.a, label: "思思" });
		const b = await svc.addAsset(p.id, { kind: "cast", entityId: "c-bai", sourcePath: images.b, label: "小白" });
		await svc.setShotFrames(p.id, { shotId: shots.ids[0], refs: [a.assetId, b.assetId] });
		await svc.saveRecipe(
			{ id: "r2v", kind: "r2v", refs: 2, workflowSource: path.join(root, "wf-r2v.json"), needs: ["prompt", "ref1", "ref2"], params: { prompt: "1.inputs.text", ref1: "3.inputs.image", ref2: "3.inputs.image" } },
			{ projectId: p.id },
		);
		return { project: p, shotId: shots.ids[0] };
	};
	fs.writeFileSync(path.join(root, "wf-r2v.json"), JSON.stringify({ prompt: {
		"1": { class_type: "CLIPTextEncode", inputs: { text: "" } },
		"3": { class_type: "LoadImage", inputs: { image: "x.png" } },
	} }));

	// 两次都漏 → 重试一次后补绑定
	const llmMiss = scriptedLlm([noMarker, noMarker]);
	const svcMiss = new VideoService({ root, git: false, llm: llmMiss, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const missProject = await makeProject(svcMiss);
	const refinedMiss = await svcMiss.refineShot(missProject.project.id, missProject.shotId);
	assert.equal(llmMiss.calls.length, 2, "漏标记应该重试一次");
	assert.match(refinedMiss.prompt.positive, /<Picture 1>/);
	assert.match(refinedMiss.prompt.positive, /<Picture 2>/);
	assert.match(refinedMiss.prompt.positive, /思思/);

	// 一次就带标记 → 不重试
	const llmOk = scriptedLlm([withMarker]);
	const svcOk = new VideoService({ root, git: false, llm: llmOk, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const okProject = await makeProject(svcOk);
	const refinedOk = await svcOk.refineShot(okProject.project.id, okProject.shotId);
	assert.equal(llmOk.calls.length, 1, "带标记就不该重试");
	assert.match(refinedOk.prompt.positive, /<Picture 2>/);
});

await test("提交前兜底:没有 <Picture N> 就补在最前面", async () => {
	const refs = [{ index: 1, label: "思思" }, { index: 2, label: "小白" }];
	const injected = ensurePicturePrefix("小女孩趴在桌上画画,暖光房间。", refs);
	assert.ok(injected.includes("的参考帧"), "绑定关系要写清谁是谁的参考帧");
	assert.match(injected, /<Picture 1> 是思思/);
	assert.match(injected, /<Picture 2> 是小白/);
	assert.ok(injected.endsWith("小女孩趴在桌上画画,暖光房间。"));
	// 已经有标记就不动
	const already = "<Picture 1> 趴在桌上画画。";
	assert.equal(ensurePicturePrefix(already, [{ index: 1, label: "思思" }]), already);
	// 只缺一个时,补的也只是缺的那个
	const partial = ensurePicturePrefix(already, refs);
	assert.match(partial, /<Picture 2> 是小白/);
	assert.ok(!partial.includes("<Picture 1> 是思思"), "已有的标记不该重复补");
	// 没有参考图就不动
	assert.equal(ensurePicturePrefix("空镜。", []), "空镜。");
});

await test("@角色 会在提交前转义成 <Picture N>", async () => {
	const bindings = [{ index: 1, label: "思思" }, { index: 2, label: "老虎" }, { index: 3, label: "小猴" }, { index: 4, label: "猴" }];
	const out = expandMentions("@思思 帮 @老虎 解开荆棘;@小猴 在树上;@大象 看着。", bindings);
	assert.match(out, /^<Picture 1> 帮 <Picture 2> 解开荆棘/);
	assert.match(out, /<Picture 3> 在树上/, "长名字优先,别被'猴'抢走");
	assert.match(out, /大象 看着/, "没有参考图的角色只去掉 @");
	assert.ok(!out.includes("@"));
});

await test("@名字 已指代角色时不再补绑定声明", async () => {
	const refs = [{ index: 1, label: "老虎" }, { index: 2, label: "思思" }];
	assert.equal(hasCharacterRefs("@老虎 伏在地上,@思思 蹲着。", refs), true);
	assert.equal(hasCharacterRefs("<Picture 1> 伏在地上,<Picture 2> 蹲着。", refs), true);
	assert.equal(hasCharacterRefs("一只老虎伏在地上,小女孩蹲着。", refs), false, "只写名字不算指代");
});

await test("全角 ＠ 也能识别成角色指代", async () => {
	const bindings = [{ index: 1, label: "猴子" }, { index: 2, label: "思思" }];
	const out = expandMentions("＠猴子 说:谢谢你,思思。@思思 在旁边。", bindings);
	assert.match(out, /^<Picture 1> 说:谢谢你,思思。<Picture 2> 在旁边/);
	assert.ok(!out.includes("＠"));
});

await test("台词与尺寸会被追加进提示词", async () => {
	const entities = [
		{ id: "c-sisi", label: "思思", heightMeters: 1.1, role: "主角,6岁女孩", voice: "清脆童声" },
		{ id: "c-tiger", label: "老虎", heightMeters: 0.9, role: "先急躁后憨厚", voice: "低沉男声" },
		{ id: "c-ant", label: "蚂蚁", heightMeters: 0.01, role: "路人" },
	];
	const shot = {
		cast: ["c-sisi", "c-tiger"],
		prompt: { positive: "两个角色并肩走。" },
		dialogue: [{ speaker: "思思", line: "别害怕,我慢慢救你。" }],
	};
	const out = appendSceneClauses(shot.prompt.positive, shot, entities);
	assert.match(out, /思思 \(S1\) 说:<d>\[Chinese\]别害怕,我慢慢救你。<\/d>/, "台词必须用 H3 的 <d> 标签");
	assert.ok(out.includes("<d>"), "台词必须带 <d> 标签");
	assert.match(out, /思思约1.1米高/);
	assert.match(out, /角色:.*思思\(主角,6岁女孩;清脆童声\)/, "定位与音色要注入");
	assert.match(out, /老虎\(先急躁后憨厚;低沉男声\)/);
	assert.match(out, /老虎约0.9米高/);
	assert.ok(!out.includes("蚂蚁"), "没出现在这一镜的角色不该写进任何条款");
	// 没有台词也没身高时,原样返回
	assert.equal(appendSceneClauses("空镜。", { cast: [] }, entities), "空镜。");
});

await test("细化结果里的 dialogue 会被解析", async () => {
	const parsed = normalizeRefined({
		prompt: { positive: "清晨的雨林里,小狮子从草丛探出头,露珠从绒毛滑落,中景缓慢推近,光线柔和。" },
		dialogue: [{ speaker: "思思", line: "你好" }, { speaker: "", line: "丢弃" }],
	});
	assert.deepEqual(parsed.dialogue, [{ speaker: "思思", line: "你好" }]);
});

await test("批量细化:后台跑完,进度可查", async () => {
	const longText = "热带雨林的清晨,薄雾缓缓流动,阳光穿过树冠形成光柱,小狮子阿布站在开满野花的草地上抬头张望,绒毛被逆光勾出金边,中景缓慢推近。";
	const replies = [
		JSON.stringify({ shots: [
			{ label: "一", beat: "阿布抬头", duration: 4 },
			{ label: "二", beat: "蝴蝶飞过", duration: 5 },
		] }),
		JSON.stringify({ prompt: { positive: longText }, size: "中景", move: "推", duration: 4 }),
		JSON.stringify({ prompt: { positive: longText }, size: "近景", move: "跟", duration: 5 }),
	];
	const llm4 = scriptedLlm(replies);
	const svc = new VideoService({ root, git: false, llm: llm4, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "批量", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n阿布抬头。\n\n## 二\n蝴蝶飞过。" });
	await svc.planStoryboard(p.id, {});
	const started = svc.refineStoryboard(p.id, {});
	assert.equal(started.total, 2);
	let status = svc.refineStatus(p.id);
	for (let i = 0; i < 40 && status.status === "running"; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		status = svc.refineStatus(p.id);
	}
	assert.equal(status.status, "done", JSON.stringify(status));
	assert.equal(status.done, 2);
	const detail = await svc.getProject(p.id);
	for (const shot of detail.shots) {
		assert.equal(shot.detail, "refined");
		assert.ok(shot.prompt.positive.length > 40);
	}
});

await test("reviseScript 返回改后正文但不落盘", async () => {
	const reply = "# 剧本\n\n## 开场\n阿布在雨中追蝴蝶。\n";
	const svc = new VideoService({ root, git: false, llm: fakeLlm(reply), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const p = await svc.createProject({ name: "改剧本", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 开场\n阿布追蝴蝶。" });
	const revised = await svc.reviseScript(p.id, { instruction: "加一场雨" });
	assert.match(revised.after, /雨中/);
	assert.equal(revised.version, "v1");
	const onDisk = svc.readScript(p.id);
	assert.match(onDisk.text, /阿布追蝴蝶。/, "未确认前不能改磁盘上的剧本");
});

await test("没有模型时 planStoryboard 报 no-model,规则切分仍可用", async () => {
	const svc = new VideoService({ root, git: false, logger: { warn() {} } });
	const p = await svc.createProject({ name: "无模型", resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n内容一。\n\n## 二\n内容二。" });
	assert.equal(svc.modelStatus().available, false);
	await assert.rejects(() => svc.planStoryboard(p.id, {}), /no-model|没有可用/);
	const fallback = await svc.splitStoryboard(p.id, {});
	assert.equal(fallback.created, 2);
});

/* ── 中译英 ── */

const ZH_FINAL = `CUT 1(单镜头,一镜到底,不切镜,不出现第二个场景)。
subject_definitions:
<Subject 1> is 阿布, appearance follows <Picture 1>.
summary:
[reference generation + audio reference] 阿布的带音色参考的单镜头片段。
retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - appearance follows <Picture 1>.
<Audio 1>: reference - provides the vocal timbre for <Subject 1> (阿布).
detailed_description:
<Subject 1> 在草地上抬头。<Subject 1> (S1) 说:<d>[Chinese]我饿了。</d>
overall_soundscape:
仅自然环境声,无对白。
non_diegetic_music:
N/A`;

const EN_FINAL = `CUT 1(single continuous shot, one take, no cuts, no second scene).
subject_definitions:
<Subject 1> is Abu, appearance follows <Picture 1>.
summary:
[reference generation + audio reference] A single continuous shot of Abu with a voice reference.
retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - appearance follows <Picture 1>.
<Audio 1>: reference - provides the vocal timbre for <Subject 1> (Abu).
detailed_description:
<Subject 1> lifts his head in the grass. <Subject 1> (S1) says:<d>[Chinese]我饿了。</d>
overall_soundscape:
Only natural ambience, no dialogue.
non_diegetic_music:
N/A`;

await test("景别/运镜生成方括号镜头标签(固定词表,不靠模型意译)", async () => {
	assert.equal(cameraTag("中景", "缓慢推近"), "[Medium Shot + Slow Dolly In]");
	assert.equal(cameraTag("近景", "缓慢横移"), "[Close Shot + Slow Truck]");
	assert.equal(cameraTag("全景", "缓慢后退"), "[Wide Shot + Slow Dolly Out]");
	assert.equal(cameraTag("中景", "缓慢横移跟拍"), "[Medium Shot + Slow Truck + Tracking]");
	assert.equal(cameraTag("远景", "低角度缓慢横移"), "[Long Shot + Low Angle + Slow Truck]");
	assert.equal(cameraTag("中景转全景", "缓慢后拉并轻微上摇，结尾柔化淡出"), "[Medium Shot to Wide Shot + Slow Dolly Out + Slight Tilt Up + Fade Out]");
	assert.equal(cameraTag("群像全景", "慢摇上移"), "[Group Wide Shot + Slow Pan + Pedestal Up]");
	assert.equal(cameraTag("中景", "缓慢左移"), "[Medium Shot + Slow Truck Left]");
	assert.equal(cameraTag("", "静止"), "[Static]");
	assert.equal(cameraTag("中景", ""), "[Medium Shot]");
	assert.equal(cameraTag("", ""), "", "两样都没填就不生成标签");
});

await test("镜头标签提到 detailed_description 第一行(音色定义不抢位置)", async () => {
	const text = [
		"subject_definitions:",
		"<Subject 1> is Sisi.",
		"detailed_description:",
		"<Audio 1> is Sisi's voice.",
		"[Wide Shot + Slow Dolly In]",
		"CUT 1(single continuous shot).",
	].join("\n");
	const hoisted = hoistCameraTag(text);
	assert.equal(
		hoisted.split("detailed_description:")[1].trim().split("\n")[0],
		"[Wide Shot + Slow Dolly In]",
		"标签要排第一行",
	);
	assert.equal((hoisted.match(/\[Wide Shot \+ Slow Dolly In\]/g) ?? []).length, 1, "只能留一处");
	// 没有标签的文本原样返回
	const plain = "detailed_description:\n<Audio 1> is Sisi's voice.";
	assert.equal(hoistCameraTag(plain), plain);
});

await test("镜头标签放在 detailed_description 最前面,不是中文从句", async () => {
	const text = appendSceneClauses("跟拍镜头,@思思 迈步向前。", { shot: { size: "中景", move: "缓慢横移跟拍" }, prompt: { positive: "x" }, cast: [] }, [], []);
	assert.match(text, /^\[Medium Shot \+ Slow Truck \+ Tracking\]\nCUT 1/, "标签在最前,CUT 紧随");
	assert.ok(!/景别:|运镜:/.test(text), "不再写中文景别/运镜从句");
});

await test("项目注入跟着提示词语言走:英文配 Avoid:,中文配 避免:", async () => {
	const inject = { positive: "", negative: "text, subtitles, watermark" };
	assert.equal(injectionText({ inject, english: true }).append, "Avoid: text, subtitles, watermark");
	assert.equal(injectionText({ inject, english: false }).append, "避免:text, subtitles, watermark");
	// 有正向注入时两行都留
	const both = injectionText({ inject: { positive: "clean frame", negative: "no logo" }, english: true });
	assert.equal(both.append, "clean frame\nAvoid: no logo");
	// 工作流自带负面输入:不拼句子,直接写负面
	const wired = injectionText({ inject, english: true, hasNegativeInput: true });
	assert.equal(wired.append, "");
	assert.equal(wired.negative, "text, subtitles, watermark");
	// 什么都没配
	assert.deepEqual(injectionText({ inject: {} }), { append: "", negative: "" });
});

await test("台词格式体检:提到台词却没有台词行要报错", async () => {
	assert.deepEqual(checkDialogueSource("@小白-说:再玩一会儿嘛。"), [], "标准写法不报问题");
	// 昨晚的真实事故:正文说"有两句台词",但没有任何台词行
	const missing = checkDialogueSource("全景。本镜的两句台词必须用普通话(中文)说出,不要英文。");
	assert.ok(missing.some((item) => item.code === "dialogue-missing" && item.level === "error"), JSON.stringify(missing));
	// 渲染态标记不该存在提示词里
	const marked = checkDialogueSource("大象 (S3) 说:<d>[Chinese]你好。</d>");
	assert.ok(marked.some((item) => item.code === "stored-markup"));
	assert.ok(marked.some((item) => item.code === "dialogue-format"));
	// 明说"无对白"的空镜不该误报
	assert.deepEqual(checkDialogueSource("空镜,无对白。"), []);
});

await test("渲染态台词能改回「@角色-说:台词」", async () => {
	assert.equal(toHumanDialogue("大象 (S3) 说:<d>[Chinese]思思,你善良。</d>"), "@大象-说:思思,你善良。");
	assert.equal(
		toHumanDialogue("<Picture 1> (S1) 说:<d>[Chinese]你好。</d>"),
		"<Picture 1> (S1) 说:<d>[Chinese]你好。</d>",
		"认不出名字就原样留着,交给人处理",
	);
	// 已经是人话的原样返回
	assert.equal(toHumanDialogue("@小白-说:走吧。"), "@小白-说:走吧。");
});

await test("内联台词自愈:叠层 <d> 剥一层、旧 S 编号按本镜顺序重排", async () => {
	const bindings = [{ index: 1, label: "思思" }, { index: 2, label: "大象" }];
	// 二次转义套出来的两层 <d> 只留最内层,语言标签只留一个
	assert.equal(
		normalizeDialogueLines("<Picture 1> (S1) 说:<d>[Chinese]<d>[Chinese]你好。</d></d>", bindings),
		"<Picture 1> (S1) 说:<d>[Chinese]你好。</d>",
	);
	// 以前按项目顺序编号的 S3,在本镜只有一个人说话时应重排成 S1
	assert.equal(normalizeDialogueLines("大象 (S3) 说:<d>[Chinese]我渴了。</d>", bindings), "大象 (S1) 说:<d>[Chinese]我渴了。</d>");
	// 名字和 <Picture N> 指向同一个人时不能拿到两个 S 号
	const two = normalizeDialogueLines("大象 (S7) 说:<d>[Chinese]你好。</d>\n<Picture 2> (S2) 说:<d>[Chinese]您好。</d>", bindings);
	assert.match(two, /大象 \(S1\) 说:<d>\[Chinese\]你好。<\/d>\n<Picture 2> \(S1\) 说:/);
	// 已经规范的行再跑一遍不变(幂等)
	const once = normalizeDialogueLines("<Picture 1> (S1) 说:<d>[Chinese]你好。</d>", bindings);
	assert.equal(normalizeDialogueLines(once, bindings), once);
	// 英文台词不该被加上 [Chinese]
	assert.equal(normalizeDialogueLines("<Picture 1> (S1) 说:<d>Hello there.</d>", bindings), "<Picture 1> (S1) 说:<d>Hello there.</d>");
});

await test("翻译提示词:列清硬规则,重试时把报错逐条带上", async () => {
	const base = buildTranslatePrompt({ prompt: ZH_FINAL });
	assert.match(base.system, /<Subject N>/);
	assert.match(base.system, /<d>/);
	assert.ok(base.user.includes("<Subject 1>"), "原文要整段带给模型");
	assert.ok(!base.user.includes("previous attempt"), "首次不带重试说明");
	const retry = buildTranslatePrompt({ prompt: ZH_FINAL, strict: ["译文丢了标记 <Audio 1>"] });
	assert.match(retry.user, /译文丢了标记 <Audio 1>/);
});

await test("cleanTranslated 去掉围栏与开场白", async () => {
	assert.equal(cleanTranslated("```text\nsubject_definitions:\nX\n```"), "subject_definitions:\nX");
	assert.equal(cleanTranslated("Here is the translation:\nsubject_definitions:\nX"), "subject_definitions:\nX");
	assert.equal(cleanTranslated("Translation:\n  subject_definitions:\nX  "), "subject_definitions:\nX");
});

await test("verifyTranslation:合格的译文通过", async () => {
	const verdict = verifyTranslation(ZH_FINAL, EN_FINAL);
	assert.equal(verdict.ok, true, JSON.stringify(verdict.issues));
});

await test("verifyTranslation:丢标记/改台词/加台词/丢段落都要报错", async () => {
	const noMarker = verifyTranslation(ZH_FINAL, EN_FINAL.replaceAll("<Audio 1>", "<Audio>"));
	assert.equal(noMarker.ok, false);
	assert.ok(noMarker.issues.some((item) => item.code === "audio-def" || item.code === "marker-missing"));

	const changed = verifyTranslation(ZH_FINAL, EN_FINAL.replace("我饿了。", "I am hungry."));
	assert.equal(changed.ok, false);
	assert.ok(changed.issues.some((item) => item.code === "dialogue-changed"), JSON.stringify(changed.issues));

	const invented = verifyTranslation(ZH_FINAL, EN_FINAL.replace("<d>[Chinese]我饿了。</d>", "<d>[Chinese]我饿了。</d>\n<d>[Chinese]别走。</d>"));
	assert.equal(invented.ok, false);
	assert.ok(invented.issues.some((item) => item.code === "dialogue-count" || item.code === "dialogue-invented"));

	const noSection = verifyTranslation(ZH_FINAL, EN_FINAL.replace("overall_soundscape:", "soundscape:"));
	assert.equal(noSection.ok, false);
	assert.ok(noSection.issues.some((item) => item.code === "section-missing"));
});

await test("英文定稿也能通过官方检查(音色定义按英文写法识别)", async () => {
	const issues = checkPrompt(EN_FINAL);
	assert.deepEqual(issues.filter((item) => item.level === "error"), [], JSON.stringify(issues));
	const enVoice = EN_FINAL.replace("<Audio 1>: reference - provides the vocal timbre for <Subject 1> (Abu).", "<Audio 1> is the voice of Abu.");
	assert.equal(checkPrompt(enVoice).some((item) => item.code === "audio-def"), false, "「<Audio 1> is the voice of X」也要算定义");
});

await test("音色只在 retention_analysis 定义一次,details 里不重复", async () => {
	const { wrapOfficialSections } = await import("../lib/service.mjs");
	const voices = [{ index: 1, label: "思思", subject: 1 }];
	const text = wrapOfficialSections("森林里,<Picture 1> 抬头。<Picture 1> (S1) 说:<d>[Chinese]你好。</d>", [{ index: 1, label: "思思" }], voices, []);
	const refs = (text.match(/<Audio 1>/g) ?? []).length;
	assert.equal(refs, 1, "整份提示词里 <Audio 1> 只该出现一次");
	assert.match(text.split("detailed_description:")[1], /^[\s\S]*?(?!<Audio 1> is)/, "正文不再写「<Audio 1> is …」");
	assert.ok(!/<Audio 1> is/.test(text), "旧的「<Audio 1> 是…的声音」句子不该再出现");
});

await test("有台词时 soundscape 不再写「无对白」", async () => {
	const { wrapOfficialSections } = await import("../lib/service.mjs");
	const silent = wrapOfficialSections("森林里只有风声。", [], [], []);
	assert.match(silent, /overall_soundscape:\n仅自然环境声,无对白。/);
	const talking = wrapOfficialSections('森林里只有风声。<Picture 1> (S1) 说:<d>[Chinese]你好。</d>', [{ index: 1, label: "思思" }], [], []);
	assert.ok(!/无对白/.test(talking), "有台词就不能说无对白");
	assert.match(talking, /人声只有 <d> 里的那一句台词/, "一句台词就别提「两句之间」");
	assert.match(talking, /自然停顿/);
	const two = wrapOfficialSections(
		'<Picture 1> (S1) 说:<d>[Chinese]甲。</d>\n<Picture 2> (S2) 说:<d>[Chinese]乙。</d>',
		[{ index: 1, label: "思思" }, { index: 2, label: "小白" }],
		[],
		[],
	);
	assert.match(two, /两句之间/, "两句才说「两句之间」");
});

await test("verifyTranslation:台词的动作被吞掉要报错", async () => {
	const src = "detailed_description:\n<Subject 2> 耳朵一竖 (S1) 说:<d>[Chinese]再玩一会儿嘛。</d>";
	const good = "detailed_description:\n<Subject 2> (S1) says, ears pricked up: <d>[Chinese]再玩一会儿嘛。</d>";
	const bad = "detailed_description:\n<Subject 2> (S1) says: <d>[Chinese]再玩一会儿嘛。</d>";
	assert.equal(verifyTranslation(src, good).ok, true);
	const verdict = verifyTranslation(src, bad);
	assert.equal(verdict.ok, false);
	assert.ok(verdict.issues.some((item) => item.code === "action-lost"), JSON.stringify(verdict.issues));
});

await test("verifyTranslation:镜头标签必须原样保留", async () => {
	const src = "[Medium Shot + Slow Dolly In]\n" + ZH_FINAL;
	const ok = verifyTranslation(src, "[Medium Shot + Slow Dolly In]\n" + EN_FINAL, { mustKeep: ["[Medium Shot + Slow Dolly In]"] });
	assert.equal(ok.ok, true, JSON.stringify(ok.issues));
	const bad = verifyTranslation(src, EN_FINAL, { mustKeep: ["[Medium Shot + Slow Dolly In]"] });
	assert.equal(bad.ok, false);
	assert.ok(bad.issues.some((item) => item.code === "tag-lost"), JSON.stringify(bad.issues));
});

await test("verifyTranslation:台词之外还留中文只报警,不算错", async () => {
	const verdict = verifyTranslation(ZH_FINAL, EN_FINAL.replace("Only natural ambience, no dialogue.", "仅自然环境声。"));
	assert.equal(verdict.ok, true);
	assert.ok(verdict.issues.some((item) => item.code === "chinese-left" && item.level === "warn"));
});

/** 假模型:从请求里取出中文提示词,造一版"合格的英文",便于测落盘与重试。 */
function echoTranslate({ breakFirst = false } = {}) {
	const calls = [];
	return {
		calls,
		async *stream(options) {
			calls.push(options);
			const user = options.messages.find((m) => m.role === "user").content[0].text;
			const src = user.split("\n---\n")[1] ?? "";
			const dialogue = [...src.matchAll(/<d>[\s\S]*?<\/d>/g)].map((m) => m[0]);
			const markers = [...new Set([...src.matchAll(/<(?:Subject|Picture|Audio|Video) \d+>/g)].map((m) => m[0]))];
			const sids = [...new Set([...src.matchAll(/\(S\d+\)/g)].map((m) => m[0]))];
			const tag = (/^\[[^\]\n]+\]$/m.exec(src) ?? [""])[0];
			let out = [
				"subject_definitions:",
				...markers.map((m) => `${m} English definition.`),
				"summary:",
				"[reference generation] English summary.",
				"retention_analysis:",
				...markers.map((m) => `${m} (appears in [Shot 1]): fully_preserved - english.`),
				"detailed_description:",
				...(tag ? [tag] : []),
				`English body ${sids.join(" ")} ${dialogue.join(" ")}`,
				"overall_soundscape:",
				"Only ambience.",
				"non_diegetic_music:",
				"N/A",
			].join("\n");
			if (breakFirst && calls.length === 1) out = "subject_definitions:\nnothing else";
			yield { type: "text-delta", index: 0, text: out };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
}

const makeTranslateProject = async (svc) => {
	const p = await svc.createProject({ name: `译-${Math.random().toString(36).slice(2, 6)}`, resolution: "720x1280" });
	await svc.writeScript(p.id, { text: "## 一\n阿布开口。" });
	const shot = await svc.upsertShot(p.id, {
		label: "说话",
		beat: "阿布开口",
		cast: ["c-abu"],
		prompt: { positive: "小狮子在草地上抬头。@阿布-说:我饿了。" },
	});
	await svc.addAsset(p.id, { kind: "cast", entityId: "c-abu", sourcePath: ballImg, label: "阿布" });
	return { project: p, shotId: shot.id };
};

await test("translateShot 落盘英文定稿,中文原文不动", async () => {
	const svc = new VideoService({ root, git: false, llm: echoTranslate(), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	const out = await svc.translateShot(p.id, shotId, {});
	assert.match(out.positiveEn, /English body/);
	assert.equal(out.attempts, 1);
	const detail = await svc.getProject(p.id);
	const shot = detail.shots.find((item) => item.id === shotId);
	assert.match(shot.prompt.positiveEn, /English body/);
	assert.match(shot.prompt.positive, /我饿了/, "中文原文不能被覆盖");
	assert.equal(shot.prompt.translatedHash.length, 16);
	// 台词原样保留,标记都在
	assert.ok(shot.prompt.positiveEn.includes("<d>[Chinese]我饿了。</d>"));
	const check = svc.checkShot(p.id, shotId);
	assert.equal(check.translation.has, true);
	assert.equal(check.translation.stale, false);
	// 中文再改 → 英文定稿过期
	await svc.upsertShot(p.id, { id: shotId, prompt: { ...shot.prompt, positive: "小狮子在草地上低头。" } });
	assert.equal(svc.checkShot(p.id, shotId).translation.stale, true);
});

await test("重新翻译时景别/运镜跟着字段走,标签由词表生成", async () => {
	const svc = new VideoService({ root, git: false, llm: echoTranslate(), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	await svc.upsertShot(p.id, { id: shotId, shot: { size: "中景", move: "缓慢推近", duration: 5 } });
	const first = await svc.translateShot(p.id, shotId, {});
	assert.match(first.positiveEn, /\[Medium Shot \+ Slow Dolly In\]/, "第一次翻译要带标签");
	assert.equal(svc.checkShot(p.id, shotId).translation.stale, false);
	// 改了景别/运镜:英文定稿应过期,重译后标签跟着换
	await svc.upsertShot(p.id, { id: shotId, shot: { size: "远景", move: "低机位缓慢横移跟随", duration: 5 } });
	assert.equal(svc.checkShot(p.id, shotId).translation.stale, true, "字段变了英文定稿要过期");
	const second = await svc.translateShot(p.id, shotId, {});
	assert.match(second.positiveEn, /\[Long Shot \+ Low Angle \+ Slow Truck \+ Tracking\]/, "重译要用新字段");
	assert.ok(!/Medium Shot/.test(second.positiveEn), "旧标签不能残留");
});

await test("translateShot 校验不过会重试一次,仍不过则报错且不落盘", async () => {
	const llmOk = echoTranslate({ breakFirst: true });
	const svc = new VideoService({ root, git: false, llm: llmOk, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	const out = await svc.translateShot(p.id, shotId, {});
	assert.equal(out.attempts, 2, "第一次不合格应该重试");
	assert.equal(llmOk.calls.length, 2);
	assert.match(String(llmOk.calls[1].messages.find((m) => m.role === "user").content[0].text), /previous attempt|fix them/i);

	// 两次都不合格:必须报错,而且不能把半成品写进分镜
	const bad = {
		async *stream() {
			yield { type: "text-delta", index: 0, text: "subject_definitions:\n只有一句话,没有标记。" };
			yield { type: "finish", reason: { kind: "stop" } };
		},
	};
	const svcBad2 = new VideoService({ root, git: false, llm: bad, defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p3, shotId: shot3 } = await makeTranslateProject(svcBad2);
	await assert.rejects(() => svcBad2.translateShot(p3.id, shot3, {}), /没过校验|translate-invalid/);
	const after = (await svcBad2.getProject(p3.id)).shots.find((item) => item.id === shot3);
	assert.equal(after.prompt.positiveEn ?? "", "", "失败的翻译不能落盘");
});

await test("编辑页可以手改英文:保存才落盘,且不会被标成过期", async () => {
	const svc = new VideoService({ root, git: false, llm: echoTranslate(), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	await svc.translateShot(p.id, shotId, {});
	const before = (await svc.getProject(p.id)).shots.find((item) => item.id === shotId).prompt.positiveEn;
	assert.match(before, /English body/);
	// 手改英文:保存后落盘,并且按当前中文对齐指纹(不算过期)
	const hand = "subject_definitions:\n<Subject 1> is Sisi.\ndetailed_description:\nHand written by the author.";
	await svc.applyShotPlan(p.id, shotId, { prompt: { positive: "小狮子在草地上抬头。", negative: "", positiveEn: hand } });
	const after = (await svc.getProject(p.id)).shots.find((item) => item.id === shotId);
	assert.equal(after.prompt.positiveEn, hand, "手改的英文要保存");
	assert.equal(svc.checkShot(p.id, shotId).translation.stale, false, "手改过的不该立刻标过期");
	// 不带 positiveEn 保存(例如只改景别)不能把英文弄丢
	await svc.applyShotPlan(p.id, shotId, { prompt: { positive: "小狮子在草地上抬头。", negative: "" }, size: "近景" });
	const kept = (await svc.getProject(p.id)).shots.find((item) => item.id === shotId);
	assert.equal(kept.prompt.positiveEn, hand, "没传英文时保持原样");
	// 中文被 AI 改了但英文原样传回来:要标成过期,不能假装对齐
	await svc.applyShotPlan(p.id, shotId, { prompt: { positive: "小狮子在草地上低头吃草。", negative: "", positiveEn: hand } });
	assert.equal(svc.checkShot(p.id, shotId).translation.stale, true, "英文没改就该过期");
});

await test("锁定分镜默认拒绝翻译", async () => {
	const svc = new VideoService({ root, git: false, llm: echoTranslate(), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	await svc.setShotLock(p.id, shotId, true);
	await assert.rejects(() => svc.translateShot(p.id, shotId, {}), /锁定/);
	const forced = await svc.translateShot(p.id, shotId, { force: true });
	assert.match(forced.positiveEn, /English body/);
});

await test("渲染优先提交英文定稿,不再套中文骨架", async () => {
	const svc = new VideoService({ root, git: false, llm: echoTranslate(), defaultModel: () => ({ provider: "p", model: "m" }), logger: { warn() {} } });
	const { project: p, shotId } = await makeTranslateProject(svc);
	await svc.translateShot(p.id, shotId, {});
	// 用一份最小 t2v 工作流跑一次渲染,截下真正提交的提示词
	const wf = path.join(root, "wf-en.json");
	fs.writeFileSync(wf, JSON.stringify({ prompt: { "302": { class_type: "CLIPTextEncode", inputs: { text: "" } } } }));
	await svc.saveRecipe({ id: "t2v-en", kind: "t2v", workflowSource: wf, needs: ["prompt"], params: { prompt: "302.inputs.text" } }, { projectId: p.id });
	const captured = [];
	svc.comfy = { uploadImage: async () => null, submit: async (graph) => { captured.push(graph); return { promptId: "p-en" }; } };
	await svc.upsertShot(p.id, { id: shotId, recipe: "t2v-en" });
	await svc.render(p.id, { shotId, seed: 3 });
	const graph = captured.at(-1);
	assert.match(graph["302"].inputs.text, /English body/);
	assert.ok(!graph["302"].inputs.text.includes("单镜头"), "英文定稿不该再被塞进中文 CUT 从句");
	assert.ok(!graph["302"].inputs.text.includes("避免:"), "没有注入时不该出现中文后缀");
});

console.log(`llm: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
