/**
 * lib/recipe-import.mjs — 从 API 格式工作流自动推断 recipe 的形状。
 *
 * 只做"提出候选",不做"拍板":
 *  - 能从节点里认出来的(LoadImage → 首帧、RandomNoise → 种子)直接给定;
 *  - 认不准的(哪个 CLIPTextEncode 是正向)按内容猜,并在报告里标出来让人确认;
 *  - 一个都没认出来就老实说,不生成半截 recipe。
 */

// 负向提示词的常见写法;命中即认为是 negative,不拿它当正向
const TEXT_NEGATIVE_HINTS = /(low quality|worst quality|lowres|blurry|ugly|deformed|bad hands|nsfw|watermark|jpeg artifacts|ugly|cartoon|childish|video game|console game|低清|模糊|变形|丑陋|水印|畸形)/i;
const FRAME_KEYS = ["length", "frames", "num_frames", "frame_count", "video_length", "max_frames"];
const FPS_KEYS = ["fps", "frame_rate", "framerate"];

function num(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * @param {object} graph API 格式图:节点 id → {class_type, inputs}
 * @returns {{params: object, needs: string[], kind: string, notes: string[], unmatched: string[]}}
 */
export function detectRoles(graph) {
	const params = {};
	const notes = [];
	const texts = [];
	const loadImages = [];
	let hasReferenceNode = false;

	for (const [id, node] of Object.entries(graph ?? {})) {
		const inputs = node?.inputs ?? {};
		const cls = String(node?.class_type ?? "");

		if (/^LoadImage(Mask)?$/.test(cls) && typeof inputs.image === "string") {
			loadImages.push({ id, key: "image", value: inputs.image });
			continue;
		}
		if (/ReferenceToVideo|Ref2V|Ref2VA|ref2va|r2v/i.test(cls)) hasReferenceNode = true;

		// 文本编码节点:text 可能是字面量,也可能靠连线传入(此时 inputs 里没有 text)
		if (/Loader|Saver|Load|Save/i.test(cls)) {
			// 编码器/加载器不当作提示词节点(如 LTXAVTextEncoderLoader)
		} else if (/TextEncode/i.test(cls)) {
			texts.push({ id, text: typeof inputs.text === "string" ? inputs.text : null, cls });
			continue;
		}

		if (params.seed === undefined) {
			if (num(inputs.noise_seed) !== null) params.seed = `${id}.inputs.noise_seed`;
			else if (num(inputs.seed) !== null) params.seed = `${id}.inputs.seed`;
		}
		if (params.width === undefined && num(inputs.width) !== null) params.width = `${id}.inputs.width`;
		if (params.height === undefined && num(inputs.height) !== null) params.height = `${id}.inputs.height`;
		if (params.frames === undefined) {
			for (const key of FRAME_KEYS) {
				if (num(inputs[key]) !== null) {
					params.frames = `${id}.inputs.${key}`;
					break;
				}
			}
		}
		if (params.fps === undefined) {
			for (const key of FPS_KEYS) {
				if (num(inputs[key]) !== null) {
					params.fps = `${id}.inputs.${key}`;
					break;
				}
			}
		}
		// 提示词也可能挂在一个字符串节点上(H3 这类工作流就是这样)
		if (params.prompt === undefined && typeof inputs.value === "string" && inputs.value.trim().length >= 10 && /PrimitiveString|String$/i.test(cls)) {
			params.prompt = `${id}.inputs.value`;
			notes.push(`提示词取自字符串节点 ${id}(${cls})`);
		}
	}

	// 文本节点:先按内容挑出 negative,剩下的若只有一个才认作正向
	if (params.prompt === undefined) {
		const negative = texts.find((entry) => typeof entry.text === "string" && TEXT_NEGATIVE_HINTS.test(entry.text));
		if (negative) params.negative = `${negative.id}.inputs.text`;
		const rest = texts.filter((entry) => entry !== negative);
		if (rest.length === 1) {
			params.prompt = `${rest[0].id}.inputs.text`;
		} else if (rest.length === 0) {
			notes.push("没找到正向提示词节点,请手动指定");
		} else {
			notes.push(
				`有 ${rest.length} 个候选文本节点(${rest.map((entry) => `${entry.id}:${entry.cls}`).join(", ")}),没敢替你选;请在映射里指定 prompt`,
			);
		}
	}

	// 参考生视频:每张 LoadImage 是一个参考槽位(模型支持多张,插件按需展开)
	let refs = 0;
	if (hasReferenceNode && loadImages.length > 0) {
		for (let index = 0; index < loadImages.length; index += 1) {
			params[`ref${index + 1}`] = `${loadImages[index].id}.inputs.${loadImages[index].key}`;
		}
		refs = loadImages.length;
		notes.push(`识别为参考生视频:${refs} 个参考图槽位(${loadImages.map((item) => item.id).join(", ")})`);
	} else if (loadImages.length > 0) {
		params.firstFrame = `${loadImages[0].id}.inputs.${loadImages[0].key}`;
		notes.push(`首帧取自 LoadImage ${loadImages[0].id}(当前文件:${loadImages[0].value})`);
		if (loadImages.length > 1) {
			params.lastFrame = `${loadImages[1].id}.inputs.${loadImages[1].key}`;
			notes.push(`第二个 LoadImage ${loadImages[1].id} 当作尾帧`);
		}
	}

	const needs = [];
	if (params.prompt) needs.push("prompt");
	if (params.firstFrame) needs.push("firstFrame");
	// 参考图槽位是可选的:用几张填几张,用不满的提交前会被摘掉

	const kind = refs > 0 ? "r2v" : params.firstFrame ? "i2v" : params.prompt ? "t2v" : "t2i";
	const unmatched = [];
	if (!params.prompt) unmatched.push("prompt");
	if (!params.seed) unmatched.push("seed");
	if (!params.frames && kind !== "t2i") unmatched.push("frames");

	return { params, needs, kind, notes, unmatched, refs };
}

/** 把检测结果整理成一份可保存的 recipe(不含 id/name/file)。 */
export function buildRecipeFromGraph(graph, { id, name, file, sha256, kind } = {}) {
	const detected = detectRoles(graph);
	const recipe = {
		id,
		name: name ?? id,
		kind: kind ?? detected.kind,
		file,
		revision: 1,
		needs: detected.needs,
		params: detected.params,
		...(detected.refs > 0 ? { refs: detected.refs } : {}),
		notes: detected.notes.join(";"),
		verified: false,
	};
	if (sha256) recipe.sha256 = sha256;
	return { recipe, report: detected };
}
