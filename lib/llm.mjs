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
			// 结构阶段的条目通常没有提示词,留空等细化;不拿 beat 冒充提示词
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
 * 第二步:细化单镜。
 * 给模型这一镜的说明 + 前后镜 + 剧本原文,让它写出足够长的、能直接喂视频模型的提示词。
 */
export function buildShotPrompt({
	shot,
	prev = null,
	next = null,
	script = "",
	aspect = "16:9",
	resolution = "",
	style = "",
	entities = [],
	refs = [],
}) {
	const system = [
		"你是分镜提示词细化师。为一镜写出能直接用于文生视频/图生视频的提示词。",
		"提示词要求:80–200 字;写清主体(外观、材质)、动作、环境、光线、氛围、镜头语言;",
		"不要写台词,不要写镜头编号,不要重复上一镜已经说过的画面。",
		refs.length > 0
			? [
					`角色身份由参考图控制。指代角色时写成 @名字(例如 ${refs.map((ref) => `@${ref.label}`).join("、")}),不要写 <Picture 1> 这类编号。每个角色第一次出现时带一次 @名字。`,
					"不要写角色的外貌、发型、发色、服装、配饰——这些由参考图决定,写进去会与参考图冲突。只写动作、环境、光线、镜头语言。",
				].join("")
			: "",
		"只输出 JSON,不要解释。格式:",
		'{"prompt":{"positive":"画面提示词","negative":"要避免的"},"size":"景别","move":"运镜","duration":5,"dialogue":[{"speaker":"角色","line":"说出来的话"}]}',
		"dialogue:如果剧本里这一镜有台词,原样抄进来(不要改写、不要翻译、不要加旁白);没有台词就给空数组。谁说的话必须写清楚;群体台词要写明是哪些角色齐声说。",
		"提示词正文里不要写台词,也不要出现引号里的对话内容——台词一律放在 dialogue 字段。正文只写谁在说话的动作(张嘴、抬头、侧过脸),不要复述说了什么。",
		"台词字段只要纯文字,不要写 <d> 标签或 (S1) 编号——系统会在提交前按 H3 官方格式包好。",
	]
		.filter(Boolean)
		.join("\n");
	const entityList = entities.length
		? entities.map((entity) => `${entity.id}(${entity.kind}${entity.label ? ` ${entity.label}` : ""})`).join("、")
		: "(暂无)";
	const user = [
		`项目规格:${aspect}${resolution ? ` / ${resolution}` : ""}${style ? `,整体风格:${style}` : ""}。`,
		`可用实体:${entityList}`,
		`本镜:${shot.label ?? ""} — ${shot.beat ?? ""}(建议 ${shot.shot?.duration ?? 5} 秒)`,
		refs.length > 0 ? `可用角色:${refs.map((ref) => `@${ref.label}`).join("、")}` : null,
		prev ? `上一镜:${prev.beat ?? prev.label ?? ""}` : "这是第一个镜头。",
		next ? `下一镜:${next.beat ?? next.label ?? ""}` : "这是最后一个镜头。",
		"剧本原文(节选):",
		"---",
		String(script ?? "").slice(0, 2000),
		"---",
		"只输出这一镜的 JSON。",
	]
		.filter((line) => line !== null)
		.join("\n");
	return { system, user };
}

/** 提示词里是否给每张参考图都写了 <Picture N> 指代。 */
export function hasPictureRefs(text, refs) {
	return refs.length > 0 && refs.every((ref) => String(text ?? "").includes(`<Picture ${ref.index}>`));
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

/** 模型漏写指代时的兜底:补一句绑定关系,而不是丢掉整条提示词。 */
export function appendPictureBindings(text, refs) {
	if (refs.length === 0) return text;
	const missing = refs.filter((ref) => !String(text ?? "").includes(`<Picture ${ref.index}>`));
	if (missing.length === 0) return text;
	const clause = `参考图对应:${missing.map((ref) => `<Picture ${ref.index}> 是${ref.label}`).join(";")}。`;
	return `${text} ${clause}`.trim();
}

/** 提示词是否已经指代了每个角色(写 @名字 或 <Picture N> 都算)。 */
export function hasCharacterRefs(text, refs) {
	const source = String(text ?? "");
	return refs.every((ref) => source.includes(`<Picture ${ref.index}>`) || source.includes(`@${ref.label}`));
}

/** 细化结果校验:太短的提示词等于没细化,要报出来。 */
export function normalizeRefined(value) {
	const item = Array.isArray(value) ? value[0] : value?.shot ?? value;
	if (!item || typeof item !== "object") throw new LlmError("parse", "细化结果不是对象");
	const positive = String(item.prompt?.positive ?? item.positive ?? "").trim();
	const negative = String(item.prompt?.negative ?? item.negative ?? "").trim();
	if (positive.length < 20) throw new LlmError("too-short", `细化后的提示词太短(${positive.length} 字)`);
	const duration = Number(item.duration ?? item.seconds ?? item.shot?.duration);
	const dialogue = (Array.isArray(item.dialogue) ? item.dialogue : [])
		.map((entry) => ({
			speaker: String(entry?.speaker ?? entry?.role ?? entry?.character ?? "").trim(),
			line: String(entry?.line ?? entry?.text ?? entry?.content ?? "").trim(),
		}))
		.filter((entry) => entry.speaker !== "" && entry.line !== "");
	return {
		prompt: { positive, negative },
		dialogue,
		size: String(item.size ?? item.shot?.size ?? "").trim(),
		move: String(item.move ?? item.camera ?? item.shot?.move ?? "").trim(),
		duration: Number.isFinite(duration) && duration > 0 ? duration : null,
	};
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
export function buildTranslatePrompt({ prompt, strict = [] }) {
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
		"8. Output only the translated prompt. No preamble, no explanation, no code fence.",
	].join("\n");
	const fix = strict.length > 0 ? ["The previous attempt broke these rules, fix them:", ...strict.map((item) => `- ${item}`), ""] : [];
	const user = [...fix, "Chinese prompt:", "---", String(prompt ?? ""), "---", "Output the English prompt only."].join("\n");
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
