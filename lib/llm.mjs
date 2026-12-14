/**
 * lib/llm.mjs — 用模型拆剧本 / 改剧本(而不是规则切分)。
 *
 * DSH 的 ctx.llm.stream(...) 产出 token 级 chunk,结束于一个 finish chunk;
 * 这里只做三件事:拼文本、给出可解析的提示词、把模型输出解析成分镜数组。
 * 全部是纯函数 + 一个注入的 stream 函数,便于离线测试。
 */

export class LlmError extends Error {
	constructor(code, message, detail) {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

/** 消费一次模型流,拼成文本。 */
export async function assembleText(stream) {
	let text = "";
	for await (const chunk of stream) {
		if (chunk?.type === "text-delta") text += chunk.text ?? "";
		else if (chunk?.type === "finish") {
			const kind = chunk.reason?.kind;
			if (kind === "error") {
				const failure = chunk.reason?.failure ?? {};
				throw new LlmError(failure.code ?? "llm-failed", `模型返回失败: ${failure.code ?? "unknown"}`, failure);
			}
			if (kind === "aborted") throw new LlmError("aborted", "模型调用被取消");
		}
	}
	return text;
}

/** 去围栏。 */
function unfence(text) {
	const raw = String(text ?? "").trim();
	const fenced = /```[a-z]*\s*([\s\S]*?)```/i.exec(raw);
	return fenced ? fenced[1].trim() : raw;
}

/** 尝试按括号配平解析出完整 JSON;不完整返回 null。 */
function parseBalanced(body) {
	const start = body.search(/[[{]/);
	if (start < 0) return null;
	const stack = [];
	let inString = false;
	let escape = false;
	for (let i = start; i < body.length; i += 1) {
		const ch = body[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === "\\") {
			escape = true;
			continue;
		}
		if (ch === '"') {
			inString = !inString;
			continue;
		}
		if (inString) continue;
		if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
		else if (ch === "}" || ch === "]") {
			const expected = stack.pop();
			if (expected !== ch) return null;
			if (stack.length === 0) {
				try {
					return JSON.parse(body.slice(start, i + 1));
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

/**
 * 输出被截断时的抢救:把数组截到最后一个完整元素,补上 `]` 再解析。
 * 宁可拿到 7 镜,也不要因为第 8 镜写了一半就整批失败。
 */
function salvageArray(body) {
	const start = body.indexOf("[");
	if (start < 0) return null;
	const stack = ["["];
	let inString = false;
	let escape = false;
	let lastCompleteElementEnd = -1;
	for (let i = start + 1; i < body.length; i += 1) {
		const ch = body[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (ch === "\\") {
			escape = true;
			continue;
		}
		if (ch === '"') {
			inString = !inString;
			continue;
		}
		if (inString) continue;
		if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
		else if (ch === "}" || ch === "]") {
			if (stack.at(-1) !== ch) return null;
			stack.pop();
			// 刚关掉数组里的一个完整对象
			if (stack.length === 1 && ch === "}") lastCompleteElementEnd = i;
			if (stack.length === 0) break;
		}
	}
	if (lastCompleteElementEnd < 0) return null;
	// 数组本身要补 `]`;外层若还包着 {"shots": …} 也要补齐
	const prefix = body.slice(0, start);
	const open = [];
	let inPrefixString = false;
	let prefixEscape = false;
	for (const ch of prefix) {
		if (prefixEscape) {
			prefixEscape = false;
			continue;
		}
		if (ch === "\\") {
			prefixEscape = true;
			continue;
		}
		if (ch === '"') {
			inPrefixString = !inPrefixString;
			continue;
		}
		if (inPrefixString) continue;
		if (ch === "{" || ch === "[") open.push(ch === "{" ? "}" : "]");
		else if (ch === "}" || ch === "]") open.pop();
	}
	const tail = `]${open.reverse().join("")}`;
	try {
		return JSON.parse(`${body.slice(0, lastCompleteElementEnd + 1)}${tail}`);
	} catch {
		return null;
	}
}

/**
 * 解析模型输出的 JSON。
 * 返回 { value, truncated }:truncated=true 表示原输出不完整,值是抢救出来的部分。
 */
export function extractJsonSafe(text) {
	const body = unfence(text);
	if (body.search(/[[{]/) < 0) throw new LlmError("parse", "模型输出里没有 JSON");
	const full = parseBalanced(body);
	if (full !== null) return { value: full, truncated: false };
	const salvaged = salvageArray(body);
	const count = Array.isArray(salvaged) ? salvaged.length : Array.isArray(salvaged?.shots) ? salvaged.shots.length : 0;
	if (count > 0) return { value: salvaged, truncated: true };
	throw new LlmError("parse", "JSON 不完整");
}

/** 严格版:只要不完整就抛。 */
export function extractJson(text) {
	return extractJsonSafe(text).value;
}

/** 把模型输出规整成分镜数组;缺字段的丢掉,不猜。 */
export function normalizeShots(value) {
	const list = Array.isArray(value) ? value : Array.isArray(value?.shots) ? value.shots : [];
	const shots = [];
	for (const item of list.slice(0, 60)) {
		if (!item || typeof item !== "object") continue;
		const label = String(item.label ?? item.title ?? "").trim();
		const beat = String(item.beat ?? item.action ?? item.description ?? "").trim();
		// prompt 既可能是对象,也可能被写成纯字符串
		const positive = String(
			typeof item.prompt === "string" ? item.prompt : item.prompt?.positive ?? item.prompt_positive ?? "",
		).trim();
		if (!beat && !positive) continue;
		const duration = Number(item.duration ?? item.seconds ?? item.shot?.duration);
		shots.push({
			label: label || `镜头 ${shots.length + 1}`,
			beat: beat || positive.slice(0, 60),
			// 结构阶段的条目通常没有提示词,留空等人工写;不拿 beat 冒充提示词
			prompt: {
				positive,
				negative: String(
					typeof item.prompt === "string" ? item.prompt_negative ?? "" : item.prompt?.negative ?? item.prompt_negative ?? "",
				).trim(),
			},
			detail: positive ? "refined" : "outline",
			shot: {
				size: String(item.size ?? item.shot?.size ?? "").trim(),
				move: String(item.move ?? item.camera ?? item.shot?.move ?? "").trim(),
				duration: Number.isFinite(duration) && duration > 0 ? duration : 5,
			},
			cast: Array.isArray(item.cast) ? item.cast.filter((id) => typeof id === "string") : [],
			loc: String(item.loc ?? "").trim(),
			props: Array.isArray(item.props) ? item.props.filter((id) => typeof id === "string") : [],
		});
	}
	if (shots.length === 0) throw new LlmError("empty", "模型没有给出可用的分镜");
	return shots;
}

/**
 * 第一步:只拆结构。
 * 每镜只要一句话画面 + 时长 + 景别运镜,不写提示词——输出短,不会因为镜数多被截断。
 */
export function buildOutlinePrompt({ script, aspect = "16:9", resolution = "", targetDuration = 60, style = "", entities = [] }) {
	const system = [
		"你是短片分镜师。这一步只做结构拆分,不写生成提示词。",
		"把剧本拆成 N 个镜头,每个 2–8 秒;每镜给一句话画面描述(说清谁在做什么)。",
		"镜头顺序与剧本一致,相邻镜要能接上。",
		"只输出 JSON,不要解释。格式:",
		'{"shots":[{"label":"镜头名","beat":"一句话画面","size":"景别","move":"运镜","duration":5,"cast":["实体id"],"loc":"实体id"}]}',
	].join("\n");
	const entityList = entities.length
		? entities.map((entity) => `${entity.id}(${entity.kind}${entity.label ? ` ${entity.label}` : ""})`).join("、")
		: "(暂无)";
	const user = [
		`项目规格:${aspect}${resolution ? ` / ${resolution}` : ""},目标成片约 ${targetDuration} 秒${style ? `,风格:${style}` : ""}。`,
		`可用实体(cast 与 loc 只能引用它们):${entityList}`,
		"剧本:",
		"---",
		script,
		"---",
		"拆成分镜,总时长接近目标时长。只输出 JSON。",
	].join("\n");
	return { system, user };
}

/**
 * 提交前的兜底:提示词里没有 <Picture N> 就把绑定关系放到最前面。
 * H3 靠这些标记把参考图和角色对上;漏了标记,参考图等于没用。
 */
export function ensurePicturePrefix(text, refs) {
	const source = String(text ?? "");
	if (refs.length === 0) return source;
	const missing = refs.filter((ref) => !source.includes(`<Picture ${ref.index}>`));
	if (missing.length === 0) return source;
	const head = `${missing.map((ref) => `<Picture ${ref.index}> 是${ref.label}的参考帧`).join(",")},原样使用。`;
	return `${head}${source}`;
}

/* ───────────────────── 中译英(英文定稿) ───────────────────── */

const OFFICIAL_SECTIONS = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];

/**
 * 把已经构建好的中文提示词译成英文。
 * 译文要能直接提交给 H3,所以标记、段落名、台词必须逐字保留;
 * 台词(含 [Chinese] 标签)不翻译——那是要念出来的原话。
 * @param {object} options
 * @param {string} options.prompt 已构建完的中文提示词(六段结构)
 * @param {string[]} [options.strict] 上一次翻译的报错,重试时逐条列出来
 */
/**
 * 把「我的提示词」(人话 + @素材)改写成 H3 官方六段结构的最终提示词。
 * 素材映射由服务端算好传进来,模型只负责组织语言,不许自己编号。
 */
export function buildFinalPrompt({ draft, pictures = [], audios = [], shot = {}, style = "", issues = [] }) {
	const picLines = pictures.map((item) => `- <Picture ${item.index}> = <Subject ${item.index}> = ${item.label}${item.kind ? `（${item.kind}）` : ""}`);
	const audioLines = audios.map((item) => `- <Audio ${item.index}> = ${item.label}${item.subject ? `（对应 <Subject ${item.subject}>）` : ""}`);
	const meta = [
		shot.size ? `景别:${shot.size}` : "",
		shot.move ? `运镜:${shot.move}` : "",
		shot.duration ? `时长:${shot.duration} 秒` : "",
	]
		.filter(Boolean)
		.join(" · ");
	const retry = issues.length
		? `\n\n上一次生成有这些问题,必须修掉:\n${issues.map((item) => `- [${item.code}] ${item.message}`).join("\n")}`
		: "";
	return `请把下面的「我的提示词」改写成 MiniMax H3 的最终提示词(中文),严格按官方六段结构输出。

## 输出格式(只输出这六段,不要解释、不要代码块)
subject_definitions:
<Subject 1> is …(用 <Picture N> 指代参考图,写清身份/外观/服装,带 (S1) 编号)
summary:
[reference generation] 一句话概括这一镜
retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - …
detailed_description:
风格一句话。然后 [Shot 1] 起头,写镜头、动作、光线、环境、表演;台词行写成 <Subject N> (S1) says … <d>[Chinese]台词</d>
overall_soundscape:
环境音、动作音效
non_diegetic_music:
N/A 或配乐说明

## 素材映射(编号必须一字不差地用这些,不要自己重排)
${picLines.length ? picLines.join("\n") : "(这一镜没有参考图)"}
${audioLines.length ? audioLines.join("\n") : "(这一镜没有音色)"}

## 镜头信息
${meta || "(未指定)"}
${style ? `\n## 项目风格\n${style}` : ""}

## 我的提示词
${draft}${retry}`;
}

/**
 * 按官方 Ref2VA 指南把草稿改写成英文六段提示词(真正提交给模型的那一份)。
 * guide 是 skill 的 references/ref-en.txt 原文,运行时读,不内嵌。
 */
export function buildFinalPromptEn({ draft, pictures = [], audios = [], shot = {}, style = "", issues = [], guide = "" }) {
	const picLines = pictures.map((item) => {
		const facts = [
			item.description ? `设定: ${item.description}` : "",
			item.role ? `定位: ${item.role}` : "",
			item.relation ? `关系: ${item.relation}` : "",
			item.notes ? `表演约束: ${item.notes}` : "",
			item.heightMeters ? `身高: ${item.heightMeters} m` : "",
		]
			.filter(Boolean)
			.join(";");
		return `- <Picture ${item.index}> = <Subject ${item.index}> = ${item.label}${item.kind ? ` (${item.kind})` : ""}${facts ? `\n    ${facts}` : ""}`;
	});
	const audioLines = audios.map((item) => `- <Audio ${item.index}> = ${item.label}${item.subject ? ` (voices <Subject ${item.subject}>)` : ""}`);
	const meta = [shot.size ? `shot size: ${shot.size}` : "", shot.move ? `camera: ${shot.move}` : "", shot.duration ? `duration: ${shot.duration}s` : ""]
		.filter(Boolean)
		.join(" · ");
	const retry = issues.length ? `\n\nFix these problems from the previous attempt:\n${issues.map((item) => `- [${item.code}] ${item.message}`).join("\n")}` : "";
	return `${guide ? `# Reference guide (follow it exactly)\n${guide}\n\n` : ""}# Task
Rewrite the user's Chinese draft into ONE MiniMax H3 full-reference (Ref2VA) prompt in English.
Output only the six sections in the official order; no explanations, no code fences.
Dialogue, lyrics and on-screen text keep their original language inside <d>…</d>.

# Reference mapping (use these indices verbatim; never renumber)
The facts below come from the character/location sheet and are authoritative.
Keep gender, age, height, personality and relationships exactly as given —
never infer or swap them (a 10-year-old boy must stay a boy).
${picLines.length ? picLines.join("\n") : "(no reference images for this shot)"}
${audioLines.length ? audioLines.join("\n") : "(no voice references for this shot)"}

# Shot facts
${meta || "(none given)"}
${style ? `\n# Project style\n${style}` : ""}

# User draft (Chinese)
${draft}${retry}`;
}

/**
 * 把英文六段成品翻成中文,供人核对。标记与台词一字不改。
 */
export function buildFinalPromptZh({ english }) {
	return `Translate the following MiniMax H3 prompt into Chinese so a Chinese-speaking editor can proofread it.

Hard rules:
- Keep every label exactly as-is: <Subject N>, <Picture N>, <Audio N>, (S1), [Shot N], [reference generation].
- Keep the six section names in English (subject_definitions:, summary:, retention_analysis:, detailed_description:, overall_soundscape:, non_diegetic_music:).
- Keep every <d>…</d> span byte-for-byte unchanged, including its language tag.
- Do not add, remove, summarize or reorder anything.
- Output the COMPLETE translation with all six sections; never stop early or summarize.
- Output only the translated prompt.

${english}`;
}

export function buildTranslatePrompt({ prompt, strict = [], voiceMap = [] }) {
	const system = [
		"You translate MiniMax H3 video-generation prompts from Chinese into English.",
		"Translate faithfully: same shots, same order, same level of detail. Do not summarize, do not add ideas, do not drop details.",
		"Hard rules:",
		"1. Copy these tokens unchanged: <Subject N>, <Picture N>, <Video N>, <Audio N>, (S1)/(S2), [Shot 1], [Shot 2], [reference generation ...], fully_preserved, weak_reference, fully_copy, and any camera tag in square brackets such as [Medium Shot + Slow Dolly In].",
		"2. Keep the section headers exactly, lowercase, each on its own line ending with a colon: subject_definitions:, summary:, retention_analysis:, detailed_description:, overall_soundscape:, non_diegetic_music:",
		"3. Dialogue inside <d>...</d> is NOT translated. Copy each <d>...</d> block byte for byte, including the language tag such as [Chinese].",
		"4. Never invent dialogue, never delete dialogue, never move it out of the <d> tags.",
		"5. A leading CUT 1(...) means one continuous shot. Translate it as: CUT 1(single continuous shot, one take, no cuts, no second scene).",
		"6. Describe visible things concretely in English. Write character names in English: 思思 → Sisi, 小白 → Xiaobai, 老虎 → Tiger, 大象 → Elephant, 猴子 → Monkey, 老鹰 → Eagle, 小灯笼 → Lantern. The <Subject N> markers are what bind the references, not the names.",
		"7. Dialogue lines: put the marker and speaker id together right before the verb, and move any action or expression after the verb as a comma clause. Format: `<Subject N> (S1) says, <translated action>: <d>[Chinese]…</d>`. Example: `<Subject 2> 耳朵一竖 (S1) 说:<d>[Chinese]你好。</d>` becomes `<Subject 2> (S1) says, ears pricked up: <d>[Chinese]你好。</d>`. With no action it is `<Subject N> (S1) says: <d>[Chinese]…</d>`.",
		"8. When a dialogue line's speaker has an audio reference (the mapping is given below), write it as `<Subject N> (Sx) says in the voice referenced from <Audio K>, <action>: <d>[Chinese]…</d>` so the voice reference is bound to that line.",
		"9. Output only the translated prompt. No preamble, no explanation, no code fence.",
	].join("\n");
	const fix = strict.length > 0 ? ["The previous attempt broke these rules, fix them:", ...strict.map((item) => `- ${item}`), ""] : [];
	const map = voiceMap.length > 0
		? ["Voice mapping (audio reference → speaking subject):", ...voiceMap.map((item) => `- <Audio ${item.audio}> → <Subject ${item.subject}>${item.sid ? ` (${item.sid})` : ""} (${item.label})`), ""]
		: [];
	const user = [...fix, ...map, "Chinese prompt:", "---", String(prompt ?? ""), "---", "Output the English prompt only."].join("\n");
	return { system, user };
}

/** 去掉围栏和模型爱加的开场白。 */
export function cleanTranslated(raw) {
	let text = unfence(raw);
	text = text
		.replace(/^(?:here(?:'s| is) (?:the )?(?:english )?(?:translation|prompt)[^\n]*|(?:english )?(?:translation|prompt)\s*[:：][^\n]*)\n+/i, "")
		.trim();
	return text;
}

/**
 * 译文验收:标记、段落、台词有没有被模型"顺手优化"掉。
 * 只报错不修——偷偷补回去不如让人看见。
 */
export function verifyTranslation(source, out, { mustKeep = [] } = {}) {
	const src = String(source ?? "");
	const dst = String(out ?? "");
	const issues = [];
	// 交给模型的"必须原样保留"清单(比如镜头标签 [Medium Shot + Slow Dolly In])
	for (const token of mustKeep.filter(Boolean)) {
		if (!dst.includes(token)) issues.push({ level: "error", code: "tag-lost", message: `译文丢了镜头标签 ${token}` });
	}
	if (dst.trim() === "") {
		issues.push({ level: "error", code: "empty", message: "译文为空" });
		return { ok: false, issues };
	}
	for (const name of OFFICIAL_SECTIONS) {
		if (!new RegExp(`${name}\\s*[:：]`, "m").test(src)) continue;
		if (!new RegExp(`${name}\\s*[:：]`, "m").test(dst)) issues.push({ level: "error", code: "section-missing", message: `译文缺段落:${name}` });
	}
	const markers = (text) => [...new Set([...String(text).matchAll(/<(Subject|Picture|Video|Audio) \d+>/g)].map((match) => match[0]))];
	for (const marker of markers(src)) {
		if (!dst.includes(marker)) issues.push({ level: "error", code: "marker-missing", message: `译文丢了标记 ${marker}` });
	}
	for (const sid of [...new Set([...src.matchAll(/\(S\d+\)/g)].map((match) => match[0]))]) {
		if (!dst.includes(sid)) issues.push({ level: "error", code: "speaker-missing", message: `译文丢了说话人编号 ${sid}` });
	}
	const quoted = (text) => [...String(text).matchAll(/<d>([\s\S]*?)<\/d>/g)].map((match) => match[1]);
	const srcLines = quoted(src);
	const dstLines = quoted(dst);
	if (srcLines.length !== dstLines.length) issues.push({ level: "error", code: "dialogue-count", message: `台词条数变了:${srcLines.length} → ${dstLines.length}` });
	for (const line of srcLines) {
		if (!dstLines.includes(line)) issues.push({ level: "error", code: "dialogue-changed", message: `台词被改动或漏掉:${line.slice(0, 24)}` });
	}
	for (const line of dstLines) {
		if (!srcLines.includes(line)) issues.push({ level: "error", code: "dialogue-invented", message: `译文多出原文没有的台词:${line.slice(0, 24)}` });
	}
	// 台词带动作/表情时,译文不能把它丢掉(实测「耳朵一竖」被整段吞掉)
	const bare = (line) =>
		String(line)
			.replace(/<d>[\s\S]*?<\/d>/g, "")
			.replace(/<\/?d>/g, "")
			.replace(/<(?:Subject|Picture|Video|Audio) \d+>/g, "")
			.replace(/\(S\d+\)/g, "")
			.replace(/\b(?:says|said|speaks|speaking)\b/gi, "")
			.replace(/[:：,，\s]/g, "");
	for (const line of src.split("\n").filter((item) => item.includes("<d>"))) {
		const payload = (/<d>([\s\S]*?)<\/d>/.exec(line) ?? [])[1];
		if (payload === undefined || bare(line).length < 2) continue;
		const match = dst.split("\n").find((candidate) => candidate.includes("<d>") && (/<d>([\s\S]*?)<\/d>/.exec(candidate) ?? [])[1] === payload);
		if (match && bare(match).length < 2) {
			issues.push({ level: "error", code: "action-lost", message: `台词的动作/表情被丢了:${payload.slice(0, 16)}` });
		}
	}
	// 台词本身保留中文是对的;台词之外还剩成片中文,说明没翻完
	const outside = dst.replace(/<d>[\s\S]*?<\/d>/g, "");
	if (/[\u4e00-\u9fa5]{2,}/.test(outside)) issues.push({ level: "warn", code: "chinese-left", message: "台词之外仍有中文,可能没翻完" });
	return { ok: issues.every((item) => item.level !== "error"), issues };
}

/** 改剧本的提示词:只改这一版,保持 Markdown 结构。 */
export function buildRevisePrompt({ script, instruction }) {
	const system = [
		"你是短片编剧。按用户要求修改剧本,保留原有的 Markdown 标题结构(## 场景),不要添加解释。",
		"只输出修改后的完整剧本正文。",
	].join("\n");
	const user = [`修改要求:${instruction}`, "", "当前剧本:", "---", script, "---"].join("\n");
	return { system, user };
}

/**
 * 调一次模型并拼文本。
 * @param {object} options
 * @param {(args: object) => AsyncIterable} options.stream ctx.llm.stream 的绑定
 */
export async function complete({ stream, provider, model, system, user, maxTokens = 4096, timeoutMs = 180000, reasoningEffort }) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const chunks = stream({
			provider,
			model,
			...(reasoningEffort ? { reasoningEffort } : {}),
			messages: [
				{ role: "system", content: [{ type: "text", text: system }] },
				{ role: "user", content: [{ type: "text", text: user }] },
			],
			maxTokens,
			signal: controller.signal,
		});
		const text = await assembleText(chunks);
		if (text.trim() === "") throw new LlmError("empty", "模型返回为空");
		return text;
	} finally {
		clearTimeout(timer);
	}
}

export const __internal = { salvageArray, parseBalanced, unfence };
