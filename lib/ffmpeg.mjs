/**
 * lib/ffmpeg.mjs — 帧级裁剪与成片拼接(设计文档 §7.2 / §9)。
 *
 * 原则:永远不裁原片。in/out 只是"剪辑列表里的一段引用",导出时现算。
 * 每段先用同一组编码参数重渲一遍(保证可拼接),再用 concat demuxer 无损拼接。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class FfmpegError extends Error {
	constructor(message, detail) {
		super(message);
		this.code = "ffmpeg";
		this.detail = detail;
	}
}

export function run(bin, args, { timeoutMs = 30 * 60 * 1000 } = {}) {
	return new Promise((resolve, reject) => {
		execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) {
				reject(new FfmpegError(`${bin} 失败: ${error.message}`, String(stderr).slice(-2000)));
				return;
			}
			resolve({ stdout, stderr });
		});
	});
}

export async function hasFfmpeg(bin = "ffmpeg") {
	try {
		await run(bin, ["-version"], { timeoutMs: 5000 });
		return true;
	} catch {
		return false;
	}
}

/** ffprobe 取时长/尺寸/帧率/是否带音轨。 */
export async function probe(file, { ffprobe = "ffprobe" } = {}) {
	const { stdout } = await run(ffprobe, [
		"-v", "error",
		"-show_entries", "format=duration:stream=codec_type,width,height,r_frame_rate",
		"-of", "json",
		file,
	], { timeoutMs: 20000 });
	const info = JSON.parse(stdout || "{}");
	const streams = info.streams ?? [];
	const video = streams.find((s) => s.codec_type === "video");
	const audio = streams.find((s) => s.codec_type === "audio");
	const fpsRaw = video?.r_frame_rate ?? "0/1";
	const [num, den] = fpsRaw.split("/").map(Number);
	return {
		duration: Number(info.format?.duration) || 0,
		width: video?.width ?? 0,
		height: video?.height ?? 0,
		fps: den ? Math.round((num / den) * 1000) / 1000 : 0,
		hasVideo: Boolean(video),
		hasAudio: Boolean(audio),
	};
}

/** 按 in/out 把一段素材切成独立的规范片段(统一编码,便于拼接)。 */
export async function cutSegment({
	src,
	start = 0,
	end = null,
	out,
	width = 720,
	height = 1280,
	fps = 24,
	ffmpeg = "ffmpeg",
}) {
	const duration = end === null || end === undefined ? null : Math.max(0, end - start);
	const filters = [
		`scale=${width}:${height}:force_original_aspect_ratio=decrease`,
		`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
		"setsar=1",
	].join(",");
	const source = await probe(src).catch(() => null);
	const hasAudio = Boolean(source?.hasAudio);
	const args = ["-y", "-ss", String(start)];
	if (duration !== null) args.push("-t", String(Math.max(0.04, duration)));
	args.push("-i", src);
	if (hasAudio) {
		// 原片自带声音(H3 是音画一起生成的),原样保留
		args.push("-map", "0:v:0", "-map", "0:a:0", "-shortest");
	} else {
		// 只有真的没有音轨时才补静音,保证所有片段流结构一致
		args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000");
		args.push("-map", "0:v:0", "-map", "1:a:0", "-shortest");
	}
	// 生成音频常常"静音后突然满幅起音",直接拼接会听成开头毛刺 → 首尾各加 20ms 淡入淡出。
	// 注意:绝对不能用 areverse 那种"倒放两次"的技巧,它会把整段音频缓冲进内存,
	// 遇到长片段/无界输入会一路涨到几十 GB 把机器拖死(2026-12-01 实测踩过)。
	const segDuration = duration ?? Math.max(0, (source?.duration ?? 0) - start);
	const fadeOut = segDuration > 0.1 ? `afade=t=out:st=${Math.max(0, segDuration - 0.02).toFixed(3)}:d=0.02` : null;
	args.push("-af", ["afade=t=in:st=0:d=0.02", fadeOut].filter(Boolean).join(","));
	args.push("-vf", filters, "-r", String(fps));
	args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p");
	args.push("-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
	args.push(out);
	await run(ffmpeg, args);
	return out;
}

/**
 * 按剪辑列表导出成片。
 * @param {object} options
 * @param {Array<{file:string,start:number,end:number|null}>} options.clips
 * @param {string} options.out
 */
export async function concatSegments({ clips, out, width = 720, height = 1280, fps = 24, workDir, ffmpeg = "ffmpeg" }) {
	if (!Array.isArray(clips) || clips.length === 0) throw new FfmpegError("没有可导出的片段");
	const tempRoot = workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dsh-vwb-"));
	fs.mkdirSync(tempRoot, { recursive: true });
	const segments = [];
	for (let i = 0; i < clips.length; i += 1) {
		const clip = clips[i];
		if (!fs.existsSync(clip.file)) throw new FfmpegError(`片段文件不存在: ${clip.file}`);
		const segment = path.join(tempRoot, `seg-${String(i).padStart(3, "0")}.mp4`);
		await cutSegment({
			src: clip.file,
			start: clip.start ?? 0,
			end: clip.end ?? null,
			out: segment,
			width,
			height,
			fps,
			ffmpeg,
		});
		segments.push(segment);
	}
	const listFile = path.join(tempRoot, "concat.txt");
	fs.writeFileSync(listFile, segments.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join("\n"));
	fs.mkdirSync(path.dirname(out), { recursive: true });
	await run(ffmpeg, ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", out]);
	const info = await probe(out).catch(() => null);
	return { out, segments: segments.length, duration: info?.duration ?? null };
}
