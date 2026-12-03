/**
 * lib/git.mjs — 一项目一 repo,只在"一次决策"时提交(设计文档 §8.6)。
 *
 * 不实现分支/rebase;只做三件事:初始化(含 .gitignore)、提交、读最近提交。
 * author 分 user / agent / system,写进 commit trailer,便于 UI 着色。
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const GITIGNORE = `# 字节不进 git(设计文档 §6.7)
assets/**/*.png
assets/**/*.jpg
assets/**/*.jpeg
assets/**/*.webp
renders/**/*.mp4
renders/**/*.webm
renders/**/*.png
# 引用与决策必须进
!assets/**/entity.json
!assets/manifest.json
!renders/**/r-*.json
# 最终调用请求:本地排查用,体积大且可从记录重建,不进 git
renders/**/*.request.json
node_modules/
# 批量渲染的临时状态
.batch-state.json
`;

function git(dir, args, { timeoutMs = 60000 } = {}) {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-C", dir, "-c", "user.name=DSH Video Factory", "-c", "user.email=video-factory@localhost", ...args],
			{ timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
			(error, stdout, stderr) => {
				resolve({ ok: !error, code: error?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			},
		);
	});
}

export async function ensureRepo(dir) {
	fs.mkdirSync(dir, { recursive: true });
	const ignoreFile = path.join(dir, ".gitignore");
	if (!fs.existsSync(ignoreFile)) fs.writeFileSync(ignoreFile, GITIGNORE);
	const probe = await git(dir, ["rev-parse", "--is-inside-work-tree"]);
	if (probe.ok && probe.stdout.trim() === "true") return { ok: true, created: false };
	const init = await git(dir, ["init", "-q"]);
	if (!init.ok) return { ok: false, error: init.stderr || init.stdout };
	await git(dir, ["add", "-A"]);
	await git(dir, ["commit", "-q", "-m", "chore: 初始化视频项目"]);
	return { ok: true, created: true };
}

/** 提交当前快照。没有改动时返回 {ok:true, committed:false}。 */
export async function commit(dir, message, { author = "agent", meta = {} } = {}) {
	const body = [
		`Author-Kind: ${author}`,
		meta.session ? `Session: ${meta.session}` : null,
		meta.turns ? `Turns: ${meta.turns}` : null,
		meta.decision ? `Decision: ${meta.decision}` : null,
	]
		.filter(Boolean)
		.join("\n");
	const add = await git(dir, ["add", "-A"]);
	if (!add.ok) return { ok: false, error: add.stderr };
	const status = await git(dir, ["status", "--porcelain"]);
	if (status.stdout.trim() === "") return { ok: true, committed: false };
	// 用两条 -m:git 会自己加空行,主题与 trailer 不会粘在一起
	const result = await git(dir, ["commit", "-q", "-m", message, "-m", body]);
	if (!result.ok) return { ok: false, error: result.stderr || result.stdout };
	const head = await git(dir, ["rev-parse", "--short", "HEAD"]);
	return { ok: true, committed: true, commit: head.stdout.trim() };
}

export async function recent(dir, limit = 20) {
	const result = await git(dir, [
		"log",
		`-${limit}`,
		"--date=iso",
		"--pretty=format:%h%x09%ad%x09%s",
	]);
	if (!result.ok) return [];
	return result.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [hash, date, subject] = line.split("\t");
			return { hash, date, subject };
		});
}
