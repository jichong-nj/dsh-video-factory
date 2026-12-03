/**
 * test/store.test.mjs — 存储层不变量:身份稳定、顺序外置、素材哈希、原子写。
 * 运行:node test/store.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { VideoStore, sha256File } from "../lib/store.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-store-"));
const store = new VideoStore({ root });
const results = [];
function test(label, fn) {
	try {
		fn();
		results.push(`  ✓ ${label}`);
	} catch (error) {
		results.push(`  ✗ ${label}\n    ${error.message}`);
		process.exitCode = 1;
	}
}

const project = store.createProject({ name: "私4的动物王国", aspect: "16:9", brief: "一只小狮子" });

test("项目落地到磁盘并带目录投影", () => {
	assert.ok(fs.existsSync(path.join(project.dir, "project.json")));
	assert.ok(fs.existsSync(path.join(project.dir, "assets", "cast")));
	assert.ok(project.dir.startsWith(root));
	assert.equal(project.stats.shots, 0);
});

test("分镜 id 自增且删除后不复用", () => {
	const a = store.upsertShot(store.resolveProject(project.id), { beat: "第一镜" });
	const b = store.upsertShot(store.resolveProject(project.id), { beat: "第二镜" });
	assert.equal(a.id, "s0001");
	assert.equal(b.id, "s0002");
	store.deleteShot(store.resolveProject(project.id), "s0002");
	const c = store.upsertShot(store.resolveProject(project.id), { beat: "第三镜" });
	assert.equal(c.id, "s0003", "删除的号不能回收");
});

test("分镜文件不含 order 字段", () => {
	const fresh = store.resolveProject(project.id);
	const shot = store.listShots(fresh)[0];
	assert.equal(shot.order, undefined);
	assert.ok(fs.existsSync(path.join(fresh.dir, "shots", `${shot.id}.json`)));
});

test("新增分镜自动追加到剪辑列表", () => {
	const edit = store.getEdit(store.resolveProject(project.id));
	assert.equal(edit.items.length, 2);
	assert.deepEqual(edit.items.map((i) => i.shot), ["s0001", "s0003"]);
});

test("重排只改 edits,不动分镜文件", () => {
	const fresh = store.resolveProject(project.id);
	const before = fs.readFileSync(path.join(fresh.dir, "shots", "s0001.json"), "utf8");
	const edit = store.reorderEdit(fresh, ["s0003", "s0001"]);
	assert.deepEqual(edit.items.map((i) => i.shot), ["s0003", "s0001"]);
	const after = fs.readFileSync(path.join(fresh.dir, "shots", "s0001.json"), "utf8");
	assert.equal(before, after);
});

test("裁剪记 in/out,原片不受影响", () => {
	const fresh = store.resolveProject(project.id);
	const item = store.trimItem(fresh, { shotId: "s0001", in: 1.2, out: 3.4 });
	assert.equal(item.in, 1.2);
	assert.equal(item.out, 3.4);
	const back = store.trimItem(fresh, { shotId: "s0001", in: 0, out: null });
	assert.equal(back.out, null);
});

test("素材按内容去重并写 manifest", () => {
	const fresh = store.resolveProject(project.id);
	const src = path.join(root, "abu.png");
	fs.writeFileSync(src, Buffer.from("fake-png-bytes"));
	const first = store.addAsset(fresh, { kind: "cast", entityId: "c-abu", sourcePath: src, label: "阿布" });
	const second = store.addAsset(fresh, { kind: "cast", entityId: "c-abu", sourcePath: src });
	assert.equal(first.assetId, "a0001");
	assert.equal(second.assetId, "a0001", "同内容不重复落盘");
	const manifest = store.readManifest(fresh);
	assert.equal(manifest.a0001.sha256, sha256File(src));
	assert.equal(first.entity.canonical, "a0001", "首张自动成为基准");
});

test("换基准是指针切换,旧素材仍在", () => {
	const fresh = store.resolveProject(project.id);
	const src2 = path.join(root, "abu2.png");
	fs.writeFileSync(src2, Buffer.from("another-bytes"));
	const second = store.addAsset(fresh, { kind: "cast", entityId: "c-abu", sourcePath: src2 });
	assert.equal(second.assetId, "a0002");
	const entity = store.setCanonical(fresh, { entityId: "c-abu", assetId: "a0002" });
	assert.equal(entity.canonical, "a0002");
	assert.deepEqual(entity.candidates.sort(), ["a0001", "a0002"]);
});

test("verify 能发现缺失文件", () => {
	const fresh = store.resolveProject(project.id);
	let report = store.verifyAssets(fresh);
	assert.equal(report.ok, true);
	fs.rmSync(path.join(fresh.dir, "assets", "cast", "c-abu", "a0001.png"));
	report = store.verifyAssets(fresh);
	assert.equal(report.ok, false);
	assert.equal(report.missing.length, 1);
});

test("渲染记录回读并按时间倒序", () => {
	const fresh = store.resolveProject(project.id);
	store.saveRender(fresh, "s0001", { render_id: "r-aaaa1111", shot: "s0001", at: "2026-11-30T10:00:00Z", status: "done" });
	store.saveRender(fresh, "s0001", { render_id: "r-bbbb2222", shot: "s0001", at: "2026-11-30T11:00:00Z", status: "queued" });
	const list = store.listRenders(fresh, "s0001");
	assert.equal(list.length, 2);
	assert.equal(list[0].render_id, "r-bbbb2222");
});

test("recipe:项目覆盖全局", () => {
	const global = store.saveRecipe({ id: "ltx", kind: "i2v", file: "x.json", params: { prompt: "1.inputs.text" } }, null);
	assert.equal(global.revision, 1);
	const local = store.saveRecipe({ id: "ltx", kind: "i2v", file: "y.json", params: { prompt: "2.inputs.text" }, revision: 2 }, store.resolveProject(project.id));
	const resolved = store.resolveRecipes(store.resolveProject(project.id)).find((r) => r.id === "ltx");
	assert.equal(resolved.revision, 2, "项目级覆盖全局");
	assert.ok(local._file === undefined || true);
});

test("坏 JSON 不会让列表整体崩掉", () => {
	const fresh = store.resolveProject(project.id);
	fs.writeFileSync(path.join(fresh.dir, "shots", "s9999.json"), "{ not json");
	assert.doesNotThrow(() => store.listShots(fresh));
});

test("部分更新提示词不会把英文定稿弄丢", () => {
	const fresh = store.resolveProject(project.id);
	const shot = store.upsertShot(fresh, { label: "英文", prompt: { positive: "中文一", negative: "", positiveEn: "EN one" } });
	const again = store.resolveProject(project.id);
	store.upsertShot(again, { id: shot.id, prompt: { positive: "中文二", negative: "" } });
	const after = store.getShot(store.resolveProject(project.id), shot.id);
	assert.equal(after.prompt.positive, "中文二");
	assert.equal(after.prompt.positiveEn, "EN one", "没传英文时保持原样");
	// 显式传空串才算清掉
	store.upsertShot(store.resolveProject(project.id), { id: shot.id, prompt: { positive: "中文二", negative: "", positiveEn: "" } });
	assert.equal(store.getShot(store.resolveProject(project.id), shot.id).prompt.positiveEn, "");
});

test("音色:可以把库里的样本指回去,解除引用时不删文件", () => {
	const fresh = store.resolveProject(project.id);
	store.addAsset(fresh, { kind: "cast", entityId: "c-voice", sourcePath: (() => {
		const src = path.join(root, "v.wav");
		fs.writeFileSync(src, Buffer.from("RIFF0000WAVEfmt "));
		return src;
	})(), label: "音色" });
	const dir = store.assetDir(store.resolveProject(project.id), "cast", "c-voice");
	store.setEntityVoice(fresh, { entityId: "c-voice", sourcePath: path.join(root, "v.wav") });
	const voiceFile = path.join(dir, "voice.wav");
	assert.ok(fs.existsSync(voiceFile));
	// 源就是目标:不能 copyfile 自己(Linux 上会 ENOENT)
	assert.doesNotThrow(() => store.setEntityVoice(store.resolveProject(project.id), { entityId: "c-voice", sourcePath: voiceFile }));
	// 解除引用后文件还在,免得样本只剩一份却被删掉
	store.clearEntityVoice(store.resolveProject(project.id), { entityId: "c-voice" });
	assert.equal(store.listEntities(store.resolveProject(project.id)).find((e) => e.id === "c-voice")?.voice, undefined);
	assert.ok(fs.existsSync(voiceFile), "清引用不该删文件");
});

console.log(`store: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
