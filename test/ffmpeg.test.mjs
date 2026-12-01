/**
 * test/ffmpeg.test.mjs — 导出链路:裁段、补静音、拼接。
 * 运行:node test/ffmpeg.test.mjs
 *
 * 重点守住"声音":H3 的片子是音画一体的,导出时把音轨换成静音曾真实发生过。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { concatSegments, cutSegment, probe } from "../lib/ffmpeg.mjs";

const { test, summary } = (() => {
	const cases = [];
	return {
		test: (name, fn) => cases.push({ name, fn }),
		summary: async () => {
			let failed = 0;
			for (const item of cases) {
				try {
					await item.fn();
					console.log(`  ✓ ${item.name}`);
				} catch (error) {
					failed += 1;
					console.log(`  ✗ ${item.name}\n    ${error.message}`);
				}
			}
			console.log(`ffmpeg: ${cases.length} 项`);
			if (failed > 0) process.exitCode = 1;
		},
	};
})();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ffmpeg-"));
const ff = (args, bin = "ffmpeg") =>
	new Promise((resolve, reject) => {
		execFile(bin, args, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) =>
			error ? reject(new Error(String(stderr).slice(-500))) : resolve({ stdout, stderr }),
		);
	});

/** 用 ffmpeg 的 volumedetect 量一下音量(dB),静音会接近 -91。 */
async function meanVolume(file) {
	const { stderr } = await ff(["-hide_banner", "-i", file, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"]);
	const match = /mean_volume:\s*(-?[\d.]+) dB/.exec(stderr);
	return match ? Number(match[1]) : null;
}

// 1 秒、带 440Hz 正弦音的视频
const withSound = path.join(tmp, "sound.mp4");
// 1 秒、完全没有音轨的视频
const silent = path.join(tmp, "silent.mp4");

await ff(["-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1:r=24", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", withSound]);
await ff(["-y", "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=1:r=24", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", silent]);

await test("裁段保留原片声音,不会被静音替换", async () => {
	const out = path.join(tmp, "cut.mp4");
	await cutSegment({ src: withSound, start: 0, end: 1, out, width: 160, height: 120, fps: 24 });
	const info = await probe(out);
	assert.equal(info.hasAudio, true, "裁完必须有音轨");
	const level = await meanVolume(out);
	assert.ok(level !== null && level > -40, `声音应该还在,实测 ${level} dB`);
});

await test("没有音轨的片段会补静音", async () => {
	const out = path.join(tmp, "cut-silent.mp4");
	await cutSegment({ src: silent, start: 0, end: 1, out, width: 160, height: 120, fps: 24 });
	const info = await probe(out);
	assert.equal(info.hasAudio, true, "补静音后要有音轨,保证可拼接");
	const level = await meanVolume(out);
	assert.ok(level === null || level < -60, `补的应该是静音,实测 ${level} dB`);
});

await test("混拼后成片仍然有声音", async () => {
	const out = path.join(tmp, "film.mp4");
	const result = await concatSegments({
		clips: [
			{ file: withSound, start: 0, end: 1 },
			{ file: silent, start: 0, end: 1 },
		],
		out,
		width: 160,
		height: 120,
		fps: 24,
	});
	assert.equal(result.segments, 2);
	const info = await probe(out);
	assert.equal(info.hasAudio, true, "成片要有音轨");
	assert.ok(info.duration > 1.5, `两段应该拼起来,实测 ${info.duration}s`);
	const level = await meanVolume(out);
	assert.ok(level !== null && level > -40, `成片不能被静音,实测 ${level} dB`);
});

await summary();
fs.rmSync(tmp, { recursive: true, force: true });
