/**
 * test/api.test.mjs — HTTP 层:命令入口、文件服务、浏览器上传。
 * 运行:node test/api.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { createHandler, PREFIX } from "../lib/api.mjs";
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vwb-api-"));
const service = new VideoService({ root, git: false, logger: { warn() {}, info() {} } });
const handler = createHandler(service);
const project = await service.createProject({ name: "上传自测", resolution: "720x1280" });

function fakeRes() {
	// 用真正的 Writable,serveFile 会 pipe 进来;否则流会悬空、测试结束后才报错
	const chunks = [];
	const res = new Writable({
		write(chunk, _enc, cb) {
			chunks.push(Buffer.from(chunk));
			cb();
		},
	});
	res.statusCode = 0;
	res.headers = {};
	res.writeHead = (code, headers) => {
		res.statusCode = code;
		Object.assign(res.headers, headers ?? {});
	};
	Object.defineProperty(res, "body", { get: () => Buffer.concat(chunks) });
	Object.defineProperty(res, "json", { get: () => JSON.parse(Buffer.concat(chunks).toString("utf8")) });
	res.finished_ = new Promise((resolve) => res.on("finish", resolve));
	return res;
}

function fakeReq({ method = "POST", url, body, headers = {} }) {
	return {
		method,
		url,
		headers,
		async *[Symbol.asyncIterator]() {
			yield Buffer.from(body ?? "");
		},
	};
}

/* 一小段合法 PNG 头,足够按 .png 落盘 */
const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

await test("上传接口:原始字节 → 落进 assets 并写 manifest", async () => {
	const query = new URLSearchParams({ project: project.id, kind: "cast", entityId: "c-sisi", label: "思思", filename: "思思.png" });
	const req = fakeReq({ url: `${PREFIX}/upload?${query.toString()}`, body: pngBytes, headers: { "content-type": "image/png" } });
	const res = fakeRes();
	await handler(req, res);
	await res.finished_;
	assert.equal(res.statusCode, 200, res.body.toString().slice(0, 200));
	const payload = res.json;
	assert.equal(payload.ok, true);
	const assetId = payload.data.assetId;
	assert.match(assetId, /^a\d{4}$/);
	const record = service.store.readManifest(service.store.resolveProject(project.id))[assetId];
	assert.ok(record, "要写进 manifest");
	assert.equal(record.mime, "image/png");
	assert.ok(fs.existsSync(path.join(project.dir, record.path)), "文件要真的在项目里");
	const entities = service.listEntities(project.id);
	assert.equal(entities[0].label, "思思");
	assert.equal(entities[0].canonical, assetId);
});

await test("上传同名不同内容不会覆盖(按哈希各自落盘)", async () => {
	const query = new URLSearchParams({ project: project.id, kind: "cast", entityId: "c-sisi", label: "思思", filename: "思思.png" });
	const res = fakeRes();
	await handler(fakeReq({ url: `${PREFIX}/upload?${query.toString()}`, body: Buffer.from("another-image-bytes") }), res);
	await res.finished_;
	assert.equal(res.statusCode, 200);
	const manifest = service.store.readManifest(service.store.resolveProject(project.id));
	assert.equal(Object.keys(manifest).length, 2);
});

await test("空文件被拒绝", async () => {
	const query = new URLSearchParams({ project: project.id, kind: "cast", entityId: "c-x" });
	const res = fakeRes();
	await handler(fakeReq({ url: `${PREFIX}/upload?${query.toString()}`, body: Buffer.alloc(0) }), res);
	await res.finished_;
	assert.equal(res.statusCode, 500);
	assert.equal(res.json.ok, false);
});

await test("文件名里的路径会被清洗,不能穿越目录", async () => {
	const query = new URLSearchParams({ project: project.id, kind: "cast", entityId: "c-evil", filename: "../../etc/passwd.png" });
	const res = fakeRes();
	await handler(fakeReq({ url: `${PREFIX}/upload?${query.toString()}`, body: pngBytes }), res);
	await res.finished_;
	assert.equal(res.statusCode, 200);
	const manifest = service.store.readManifest(service.store.resolveProject(project.id));
	const entry = Object.values(manifest).at(-1);
	assert.ok(!entry.path.includes(".."), `路径不该越界: ${entry.path}`);
});

await test("文件服务能取回刚上传的图片", async () => {
	const manifest = service.store.readManifest(service.store.resolveProject(project.id));
	const first = Object.entries(manifest)[0];
	const query = new URLSearchParams({ project: project.id, path: first[1].path });
	const res = fakeRes();
	await handler(fakeReq({ method: "GET", url: `${PREFIX}/file?${query.toString()}` }), res);
	await res.finished_;
	assert.equal(res.statusCode, 200);
	assert.equal(res.headers["content-type"], "image/png");
});

console.log(`api: ${results.length} 项`);
console.log(results.join("\n"));
fs.rmSync(root, { recursive: true, force: true });
