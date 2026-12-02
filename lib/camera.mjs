/**
 * lib/camera.mjs — 把中文「景别 / 运镜」变成 H3 认的方括号镜头标签。
 *
 * 依据:ToAPIs 的 H3 运镜提示词模板用 `[CAMERA] 主体+动作, 光线, 镜头, 风格` 开头,
 * 运镜词表是 Pan / Tilt / Dolly / Truck / Crane / Pedestal / Orbit / Hitchcoock Zoom…
 * 让模型自己意译成 "Shot size: medium shot" 这种散文,约束力弱且每镜写法不一;
 * 这里用固定词表生成 `[Medium Shot + Slow Dolly In]`,可组合、可测试、可复现。
 */

const SIZE_MAP = [
	["大特写", "Extreme Close-Up"],
	["中近景", "Medium Close-Up"],
	["群人全景", "Group Wide Shot"],
	["群像全景", "Group Wide Shot"],
	["特写", "Close-Up"],
	["近景", "Close Shot"],
	["中景", "Medium Shot"],
	["全景", "Wide Shot"],
	["远景", "Long Shot"],
	["大远景", "Extreme Long Shot"],
	["空镜", "Empty Shot"],
];

/** 修饰词:跟在运镜前面做前缀。 */
const MODIFIERS = [
	["极缓慢", "Very Slow"],
	["缓慢", "Slow"],
	["慢", "Slow"],
	["轻微", "Slight"],
	["微微", "Slight"],
	["轻", "Slight"],
	["微", "Slight"],
	["快速", "Fast"],
	["迅速", "Fast"],
	["快", "Fast"],
	["平稳", "Steady"],
	["缓缓", "Slow"],
];

/** 运镜词干。长的排前面,避免「推」把「推近」吃掉。 */
const MOVES = [
	["低角度", "Low Angle"],
	["低机位", "Low Angle"],
	["高角度", "High Angle"],
	["俯拍", "High Angle"],
	["仰拍", "Low Angle"],
	["推近", "Dolly In"],
	["前推", "Dolly In"],
	["后拉", "Dolly Out"],
	["后退", "Dolly Out"],
	["拉远", "Dolly Out"],
	["上摇", "Tilt Up"],
	["下摇", "Tilt Down"],
	["横移", "Truck"],
	["平移", "Truck"],
	["侧移", "Truck"],
	["跟随", "Tracking"],
	["跟拍", "Tracking"],
	["上移", "Pedestal Up"],
	["下移", "Pedestal Down"],
	["上升", "Pedestal Up"],
	["下降", "Pedestal Down"],
	["环绕", "Orbit 180"],
	["变焦", "Zoom"],
	["手持", "Handheld"],
	["旋转", "Roll"],
	["静止", "Static"],
	["固定", "Static"],
	["淡出", "Fade Out"],
	["淡入", "Fade In"],
	["跟", "Tracking"],
	["推", "Dolly In"],
	["拉", "Dolly Out"],
	["摇", "Pan"],
	["移", "Truck"],
];

/** 「里」类词汇只用于描述高度/角度,不进标签;放这里是为了先吃掉,避免误判成运镜。 */
const IGNORED = ["结尾", "落定", "并", "后", "再", "然后", "慢慢", "地"];

function splitSize(text) {
	const value = String(text ?? "").trim();
	if (value === "") return "";
	// 「中景转全景」这类转场:两头各自翻译
	const parts = value.split(/转|到|至/).map((part) => part.trim()).filter(Boolean);
	if (parts.length > 1) {
		const mapped = parts.map((part) => SIZE_MAP.find(([zh]) => value.includes(zh) && part.includes(zh))?.[1] ?? part);
		const uniq = mapped.filter((name, index) => index === 0 || name !== mapped[index - 1]);
		if (uniq.length > 1) return uniq.join(" to ");
	}
	// 长词优先:群像全景 要先于 全景
	const hit = [...SIZE_MAP].sort((a, b) => b[0].length - a[0].length).find(([zh]) => value.includes(zh));
	return hit ? hit[1] : value;
}

function parseMoves(text) {
	const source = String(text ?? "");
	const moves = [];
	let pending = null;
	let pendingDir = null;
	let index = 0;
	// 长词优先:否则「后」会把「后退」吃掉、「推」会把「推近」吃掉
	const movesByLength = [...MOVES].sort((a, b) => b[0].length - a[0].length);
	const modifiersByLength = [...MODIFIERS].sort((a, b) => b[0].length - a[0].length);
	while (index < source.length) {
		const rest = source.slice(index);
		const ignored = IGNORED.find((word) => rest.startsWith(word));
		const modifier = modifiersByLength.find(([word]) => rest.startsWith(word));
		const move = movesByLength.find(([word]) => rest.startsWith(word));
		if (move) {
			const needsDir = move[1] === "Truck" || move[1] === "Pan";
			const dir = needsDir && pendingDir ? ` ${pendingDir}` : "";
			const name = `${pending ? `${pending} ` : ""}${move[1]}${dir}`;
			moves.push({ base: move[1], name });
			pending = null;
			if (dir) pendingDir = null;
			index += move[0].length;
			continue;
		}
		if (modifier) {
			pending = modifier[1];
			index += modifier[0].length;
			continue;
		}
		if (ignored) {
			index += ignored.length;
			continue;
		}
		// 方向词:紧跟横移/摇之后才有意义
		const direction = /^[左右]/.exec(rest);
		if (direction) {
			const side = direction[0] === "左" ? "Left" : "Right";
			const last = moves.at(-1);
			if (last && (last.base === "Truck" || last.base === "Pan")) {
				if (!/ (Left|Right)$/.test(last.name)) last.name = `${last.name} ${side}`;
			} else {
				// 方向词在运镜前面(缓慢左移):记下来给下一个 Truck/Pan
				pendingDir = side;
			}
			index += 1;
			continue;
		}
		index += 1;
	}
	// 同一个运镜只留一次(缓慢横移跟拍 这类会重复)
	return moves.map((move) => move.name).filter((name, i, list) => list.indexOf(name) === i);
}

/**
 * 生成镜头标签:`[Medium Shot + Slow Dolly In]`。
 * 景别和运镜都没有时返回空串。
 */
export function cameraTag(size, move) {
	const sizeText = splitSize(size);
	const moves = parseMoves(move);
	const parts = [sizeText, ...moves].filter(Boolean);
	return parts.length > 0 ? `[${parts.join(" + ")}]` : "";
}

const TAG_LINE = /^\[(?=[^\]\n]*(?:Shot|Tilt|Dolly|Truck|Pan|Orbit|Crane|Pedestal|Tracking|Static|Zoom|Handheld|Roll|Fade|Angle))[^\]\n]+\]$/m;

/**
 * 把镜头标签提到 detailed_description 的第一行。
 * 音色定义(`<Audio N> 是 X 的声音。`)会抢在前面,而运镜按惯例该最先出现。
 */
export function hoistCameraTag(text) {
	const source = String(text ?? "");
	const match = TAG_LINE.exec(source);
	if (!match) return source;
	const without = source.replace(`${match[0]}\n`, "");
	return without.replace(/^([^\n]*detailed_description\s*[:：][^\n]*\n)/m, `$1${match[0]}\n`);
}

/** 从已经构建好的提示词里取出镜头标签(没有就返回空串)。 */
export function extractCameraTag(text) {
	const match = /^\[[^\]\n]*\]$/m.exec(String(text ?? ""));
	return match ? match[0] : "";
}

export const __internal = { SIZE_MAP, MODIFIERS, MOVES, parseMoves, splitSize, TAG_LINE };
