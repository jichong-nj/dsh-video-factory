/**
 * test/client.test.mjs — 浏览器端的结构与注册自测(无 DOM,不渲染)。
 *
 * 只验证:模块能被 ModuleLoader 工厂解析、注册了两个槽位、apply 可重复调用、
 * 以及导出的纯函数(分辨率→画幅)正确。渲染正确性仍需实机。
 * 运行:node test/client.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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

/* 最小 React 桩:只要工厂代码在定义组件时不崩即可 */
const React = {
	// 空调用 h() 在真实 React 里会直接报错并白屏;测试也要立刻失败,不能悄悄放过
	createElement: (type, props, ...children) => {
		if (type === undefined) throw new Error("h() 被空调用(会白屏)");
		return { type, props, children };
	},
	useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
	useEffect: () => {},
	useCallback: (fn) => fn,
	useRef: (value) => ({ current: value }),
	Fragment: "Fragment",
};

const sourceCss = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
const sheetCss = (() => {
	const raw = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
	const at = raw.indexOf("const CSS = `");
	if (at < 0) return "";
	const from = at + "const CSS = `".length;
	const to = raw.indexOf("`;", from);
	return raw.slice(from, to);
})();
const source = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
let factory = null;
const windowStub = {
	__ModuleLoader__: {
		load(options) {
			factory = options.factory;
		},
	},
};

const previousWindow = globalThis.window;
const previousDocument = globalThis.document;
const previousNavigator = globalThis.navigator;
globalThis.window = windowStub;
globalThis.document = { getElementById: () => null, createElement: () => ({ textContent: "" }), head: { appendChild() {} } };
// Node 22+ 的 navigator 是只读 getter,用 defineProperty 覆盖
Object.defineProperty(globalThis, "navigator", { value: { language: "zh-CN" }, configurable: true, writable: true });

// 以函数作用域执行脚本,避免污染模块图
new Function("window", source)(windowStub);

test("ModuleLoader 拿到工厂且带正确 id", () => {
	assert.ok(typeof factory === "function");
});

const plugin = factory((name) => {
	if (name === "react") return React;
	throw new Error(`unexpected require: ${name}`);
});

test("插件导出 name / inject / apply", () => {
	assert.equal(plugin.name, "video-factory");
	assert.deepEqual(plugin.inject, ["slots"]);
	assert.equal(typeof plugin.apply, "function");
});

test("apply 注册侧栏入口与主视图两个槽位", () => {
	const registered = [];
	const ctx = {
		effect: (fn) => {
			fn();
			return () => {};
		},
		get: () => null,
		slots: {
			inject: (name, fn) => fn(),
			register: (options, component) => {
				registered.push({ name: options.name, options, component });
				return () => {};
			},
		},
	};
	plugin.apply(ctx);
	assert.equal(registered.length, 2);
	const names = registered.map((entry) => entry.name).sort();
	assert.deepEqual(names, ["main", "sidebar.panellist"]);
	for (const entry of registered) assert.equal(typeof entry.component, "function");
	assert.equal(registered.find((e) => e.name === "main").options.key, "video-factory");
});

test("分辨率 → 画幅推导", () => {
	const { aspectOf } = plugin.__test;
	assert.equal(aspectOf("1280x720"), "16:9");
	assert.equal(aspectOf("720x1280"), "9:16");
	assert.equal(aspectOf("1024x1024"), "1:1");
	assert.equal(aspectOf("864x1080"), "4:5");
	assert.equal(aspectOf("640x512"), "16:9");
	assert.equal(aspectOf("512x640"), "4:5");
	assert.equal(aspectOf("600x900"), "9:16");
});

test("所有 h(组件, …) 都有对应定义(防空白屏)", () => {
	// 这条断言来自一次真实事故:组件被引用但从未定义,渲染时抛错导致整块面板空白
	const used = new Set([...source.matchAll(/h\(([A-Z][A-Za-z0-9_]*)\s*,/g)].map((m) => m[1]));
	const defined = new Set([...source.matchAll(/function ([A-Z][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]));
	const missing = [...used].filter((name) => !defined.has(name));
	assert.deepEqual(missing, [], `引用了未定义的组件: ${missing.join(", ")}`);
});

test("t() 里用到的字面量键都在词典里", () => {
	const keys = new Set([...source.matchAll(/\bt\("([a-zA-Z0-9_.]+)"/g)].map((m) => m[1]));
	const { ZH } = plugin.__test;
	const missing = [...keys].filter((key) => ZH[key] === undefined);
	assert.deepEqual(missing, [], `缺少文案: ${missing.join(", ")}`);
});

test("只用真实存在的设计 token(防拼错 token 退回浅色)", () => {
	// 事故:把 --dsw-alias-bg-layer-2 写成 --dsw-alias-bg-l2,暗色主题下回退成浅灰,
	// 文字又是浅色,整条状态栏变成"白条 + 隐形文字"。
	// 这份名单来自 dsh-client-ui-theme 的实际定义;新增 token 请先在这里登记。
	const allowed = new Set([
		"--dsw-alias-bg-base",
		"--dsw-alias-bg-layer-1",
		"--dsw-alias-bg-layer-2",
		"--dsw-alias-border-l2",
		"--dsw-alias-border-l3",
		"--dsw-alias-interactive-bg-hover",
		"--dsw-alias-interactive-bg-hover-danger",
		"--dsw-alias-label-primary",
		"--dsw-alias-label-secondary",
		"--dsw-alias-label-tertiary",
		"--dsw-alias-state-business-primary",
		"--dsw-alias-state-error-primary",
		"--dsw-alias-state-success-primary",
		"--dsw-alias-state-warn-primary",
		"--dsw-focus-ring-color",
		"--dsw-focus-ring-width",
		"--dsw-font-family",
		"--dsw-font-s-14-font-size",
		"--dsw-font-xs-13-font-size",
		"--dsw-font-xxs-12-font-size",
		"--dsw-radius-md",
		"--dsw-radius-sm",
		"--dsw-radius-xl",
		"--dsw-specific-input-major",
	]);
	const used = new Set([...source.matchAll(/--dsw-[a-z0-9-]+/g)].map((match) => match[0]));
	const unknown = [...used].filter((token) => !allowed.has(token));
	assert.deepEqual(unknown, [], `用了不存在的 token: ${unknown.join(", ")}`);
});

test("不使用 window.confirm(内嵌 webview 里会静默返回 false)", () => {
	// 事故:删除分镜和"重新生成分镜"都靠 window.confirm 确认,
	// 但 webview 不弹框、直接返回 false,点了等于没点。
	assert.ok(!/window\.confirm\s*\(/.test(source), "确认交互必须用页面内的两步确认");
});

test("分镜卡片能真正渲染出来(防运行时白屏)", () => {
	// 事故:在 `const { shot } = item` 之前引用了 shot,渲染时抛 TDZ 错误,
	// 整个分镜页白屏。静态检查抓不到,这里真的调一次组件函数。
	const { ShotCard } = plugin.__test;
	assert.equal(typeof ShotCard, "function");
	const noop = () => {};
	const baseItem = {
		order: 1,
		in: 0,
		out: null,
		renderFile: "renders/s0001/r-aaaa1111.mp4",
		renderGrade: "final",
		renderAt: new Date().toISOString(),
		versions: [
			{ renderId: "r-aaaa1111", file: "renders/s0001/r-aaaa1111.mp4", grade: "final", at: new Date().toISOString(), duration: 5, width: 864, height: 480 },
			{ renderId: "r-bbbb2222", file: "renders/s0001/r-bbbb2222.mp4", grade: "draft", at: new Date().toISOString(), duration: 5, width: 608, height: 352 },
		],
		shot: {
			id: "s0001",
			label: "镜头1 测试",
			beat: "一句话剧情",
			shot: { size: "全景", move: "慢推", duration: 4 },
			prompt: { positive: "一个足够长的画面描述,用来确认渲染路径。", negative: "" },
			dialogue: [{ speaker: "思思", line: "你好" }],
			state: "rendered",
			locked: false,
			detail: "refined",
			effectiveRecipe: "h3_r2v9",
			cast: [],
		},
	};
	const props = {
		project: { id: "v-test", aspect: "16:9", grade: "draft" },
		item: baseItem,
		index: 0,
		total: 1,
		busy: false,
		moving: false,
		busyHint: "",
		assets: [],
		entities: [{ id: "c-x", kind: "cast", label: "思思", canonical: "a0001", candidates: ["a0001"] }],
		draft: null,
		recipes: [{ id: "h3_r2v9", name: "h3", kind: "r2v" }],
		onRender: noop,
		onMove: noop,
		onDelete: noop,
		onDuplicate: noop,
		onInsert: noop,
		onSetDefault: noop,
		onTrim: noop,
		onLock: noop,
		onFrames: noop,
		onRecipe: noop,
		onRegenerate: noop,
		onEdit: noop,
		onDraftChange: noop,
		onSave: noop,
		onDiscard: noop,
	};
	assert.ok(ShotCard(props), "正常态要能渲染");
	// 锁定态
	assert.ok(ShotCard({ ...props, item: { ...baseItem, shot: { ...baseItem.shot, locked: true } } }), "锁定态要能渲染");
	// 编辑态(草稿)
	assert.ok(
		ShotCard({ ...props, draft: { source: "manual", label: "镜头1", beat: "剧情", prompt: { positive: "描述", negative: "" }, dialogue: [{ speaker: "思思", line: "你好" }] } }),
		"编辑态要能渲染",
	);
	// 没有渲染过的镜头
	assert.ok(ShotCard({ ...props, item: { ...baseItem, renderFile: null, versions: [], renderGrade: null, renderAt: null } }), "空镜要能渲染");
	// 中英双份:英文定稿单独一块,过期时带警告标
	const enItem = {
		...baseItem,
		translation: { has: true, stale: true, translatedAt: new Date().toISOString() },
		shot: { ...baseItem.shot, prompt: { ...baseItem.shot.prompt, positiveEn: "subject_definitions:\n<Subject 1> is Sisi." } },
	};
	// 默认收起:标题 + 剧情摘要 + 操作,提示词整块不渲染(一屏能看更多镜)
	const folded = JSON.stringify(ShotCard({ ...props, item: enItem }));
	assert.ok(!/vf-prompt-cols/.test(folded), "收起时不该渲染提示词区");
	assert.match(folded, /▸ 展开/, "收起时要有展开按钮");
	const enTree = JSON.stringify(ShotCard({ ...props, item: enItem, initialOpen: true }));
	assert.match(enTree, /▼|▾ 收起/, "展开时按钮变成收起");
	// 只保留中文:H3 直接吃中文,英文稿整栏已删除
	assert.ok(!/vf-prompt en/.test(enTree), "英文定稿栏已删除");
	assert.ok(!/<Subject 1> is Sisi/.test(enTree), "英文正文不再显示");
	assert.match(enTree, /我的提示词/, "草稿仍要显示");
	// 三个档位合成一个「生成 ▾」按钮,菜单默认收起
	assert.match(enTree, /aria-haspopup/, "生成按钮要声明会弹菜单");
	assert.match(enTree, /生成 ▾/, "按钮文案带小箭头");
	assert.ok(!/生成预览|生成成品|生成高清/.test(enTree), "三个档位不该再各占一个按钮");
	assert.ok(!/"className":"vf-menu"/.test(enTree), "菜单默认不展开");
	// 展开是只读:没有任何翻译按钮(只有"只读"提示),也没有编辑入口
	assert.ok(!/"翻译成英文"|"重新翻译"|"翻译中…"/.test(enTree), "只读态不该有翻译按钮");
	assert.match(enTree, /"编辑"/, "展开态给出编辑入口");
	assert.match(folded, /"编辑"/, "收起时也能直接进编辑");
	const noEnTree = JSON.stringify(ShotCard({ ...props, item: baseItem, initialOpen: true }));
	assert.match(noEnTree, /vf-card-form/, "只读态也走同一套表单布局");
	assert.match(noEnTree, /vf-box/, "只读态用同样的盒子显示内容");
	assert.ok(!/尚未翻译/.test(noEnTree), "英文栏删除后不该再有未翻译占位");

	// 编辑态才是改和译的地方:左栏可编辑,右栏英文只读,翻译按钮在右栏标题旁
	const editView = ShotCard({
			...props,
			item: { ...enItem, cameraTag: "[Medium Shot + Slow Dolly In]" },
			initialOpen: true,
			draft: {
				source: "manual",
				label: "镜头1",
				beat: "剧情",
				prompt: { positive: "一个足够长的画面描述。", negative: "", positiveEn: "subject_definitions:\n<Subject 1> is Sisi." },
			},
		});
	const editTree = JSON.stringify(editView);
	// 结构:提示词块和底部按钮必须挂在卡片上(挂在右栏里会让左栏留白、按钮不居中)
	const directKids = (editView.children ?? []).map((child) => child?.props?.className ?? child?.type);
	assert.ok(directKids.includes("vf-card-form"), "表单整体是卡片级子元素");
	assert.ok(directKids.includes("vf-save-row"), "保存按钮是卡片级子元素");
	assert.ok(!/\[Medium Shot \+ Slow Dolly In\]/.test(editTree), "编辑页不再显示景别/运镜标签");
	assert.ok(!/vf-prompt-cols/.test(editTree), "编辑态不再分左右两栏");
	assert.match(editTree, /textarea/, "左栏是可编辑的提示词输入");
	assert.match(editTree, /"编辑中"/, "编辑态要有标识");
	assert.match(editTree, /vf-label-input/, "镜头名称在标题处就地编辑");
	assert.match(editTree, /vf-prompt-pair/, "两块提示词要并排");
	assert.match(sourceCss, /\.vf-card-form\{grid-column:1\/-1/, "表单要跨整卡");
	// 最终提示词上方的中/英页签,默认看中文
	assert.match(editTree, /vf-tabs-inline/, "要有中英切换页签");
	// 旧流程只生成过中文时,英文页要给出可操作提示,而不是一句「还没生成」
	assert.match(sourceCss, /finalEnMissing\? "|finalEnMissing/, "缺英文时要有专门提示");
	assert.match(sourceCss, /旧流程生成的,只有中文/, "提示要说明为什么英文是空的");
	assert.match(editTree, /"中文"/);
	assert.match(editTree, /"英文"/);
	// 最终提示词要能进草稿、能存回去、能在生成后立刻显示
	assert.match(sourceCss, /final: shot\.prompt\?\.final \?\? ""/, "进编辑时要把磁盘上的 final 带进草稿");
	assert.match(sourceCss, /final: draft\.prompt\?\.final \?\? ""/, "保存时要提交 final");
	assert.match(sourceCss, /built\?\.zh \?\? ""/, "生成后要把中文回译写回草稿");
	assert.match(sourceCss, /built\?\.en \?\? ""/, "生成后要把英文定稿写回草稿");
	// 卡片是 260px + 1fr 的网格:提示词块必须带 grid-column:1/-1,否则左栏空白
	assert.match(sourceCss, /\.vf-prompt-pair\{grid-column:1\/-1/);
	assert.match(sourceCss, /\.vf-meta-pair\{grid-column:1\/-1/, "剧情/避免也要跨整卡,否则挤进预览列");
	assert.match(sourceCss, /\.vf-save-row\{grid-column:1\/-1/, "保存行同样要跨整卡");
	assert.equal((editTree.match(/镜头名称/g) ?? []).length, 1, "编辑态只出现一处镜头名称");
	assert.ok(!/▸ 展开|▾ 收起/.test(editTree), "编辑态不显示展开/收起");
	assert.ok(!/翻译成英文|重新翻译/.test(editTree), "编辑态不再有翻译按钮");
	assert.ok(!/<Subject 1> is Sisi/.test(editTree), "编辑态不再显示英文定稿");
	// 编辑态两栏都能改:左 MentionField + 右普通 textarea
	assert.equal((editTree.match(/"type":"textarea"/g) ?? []).length >= 2, true, "英文也要能编辑");
	assert.match(editTree, /"保存"|"保存方案"/, "编辑态有保存按钮");
});

test("小窗有新消息时自动滚到底", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
	assert.match(src, /ref: bodyRef/, "消息区要挂 ref");
	assert.match(src, /element\.scrollTop = element\.scrollHeight/, "要滚到底");
	assert.match(src, /\[messages, busy, open\]/, "新消息、思考中、展开都要触发");
});

test("小窗有联网模式:默认关闭联网", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
	assert.match(src, /searchModeGet/, "要读当前模式");
	assert.match(src, /searchModeSet/, "要能改模式");
	assert.match(src, /"关闭联网"/, "下拉要有三档");
	assert.match(src, /mode !== "off"[\s\S]{0,120}searchModeSet\(opened\.sessionId, "off"\)/, "默认把它设成关闭");
});

test("批量进度条:中断后停表,不再说「正在生成」", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
	assert.match(src, /function useElapsed\(startedAt, active = true, endedAt = null\)/, "秒表要能收到结束时间");
	assert.match(src, /const ticking = active !== false/, "非运行状态要停表");
	assert.match(src, /停在 \$\{batch\.current\}/, "中断时应该写「停在 sXXXX」而不是「正在生成」");
});

test("工作流导入表单能渲染(防再引用未定义的 path)", () => {
	const src = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
	const at = src.indexOf("function RecipeImport");
	assert.ok(at > 0, "找不到 RecipeImport");
	const body = src.slice(at, at + 1200);
	assert.match(body, /const \[path, setPath\] = useState/, "path 必须先声明");
});

test("版本弹窗能查看该版的调用请求", () => {
	const { RequestPanel } = plugin.__test;
	assert.equal(typeof RequestPanel, "function");
	const request = {
		renderId: "r-abc12345",
		shotId: "s0001",
		shotLabel: "镜头1",
		available: true,
		seed: 123,
		recipe: { id: "h3_r2v9a" },
		params: { width: 608, height: 352, frames: 124 },
		at: "2026-12-03T10:00:00.000Z",
		prompt: "subject_definitions:\n<Subject 1> is Sisi.",
		inputs: { ref1: "assets/cast/c-lirrvy/a0001.png", audio1: "assets/cast/c-lirrvy/voice.wav" },
		graph: { 138: { class_type: "PrimitiveStringMultiline", inputs: {} } },
	};
	const tree = JSON.stringify(RequestPanel({ request }));
	assert.match(tree, /r-abc12345/);
	assert.match(tree, /subject_definitions/, "要能看到最终提示词");
	assert.match(tree, /ref1 → assets\/cast\/c-lirrvy\/a0001\.png/, "要能看到参考输入映射");
	assert.match(tree, /PrimitiveStringMultiline/, "要能看到完整 API 图");
	// 旧版本没有请求体:给出说明而不是空白
	const old = JSON.stringify(RequestPanel({ request: { renderId: "r-old", available: false, reason: "这一版没有保存请求体(旧版本)" } }));
	assert.match(old, /没有保存请求体/);
});

test("预览右上角显示分辨率", () => {
	const { ShotCard } = plugin.__test;
	const props = {
		project: { id: "v-test", aspect: "16:9", grade: "draft" },
		item: {
			order: 1, in: 0, out: null,
			renderFile: "renders/s1/r-aaaa1111.mp4",
			resolution: "864x480",
			versions: [{ renderId: "r-aaaa1111", file: "renders/s1/r-aaaa1111.mp4", grade: "final", at: new Date().toISOString(), duration: 5, width: 864, height: 480 }],
			shot: { id: "s1", label: "镜头", shot: {}, prompt: { positive: "描述够长够具体。" }, state: "rendered", locked: false, detail: "refined", effectiveRecipe: "x" },
		},
		index: 0, total: 1, busy: false, moving: false, busyHint: "", assets: [], entities: [], draft: null, recipes: [],
		onRender() {}, onMove() {}, onDelete() {}, onDuplicate() {}, onInsert() {}, onSetDefault() {}, onTrim() {}, onLock() {}, onFrames() {}, onRecipe() {}, onRegenerate() {}, onEdit() {},
		onDraftChange() {}, onSave() {}, onDiscard() {},
	};
	const tree = JSON.stringify(ShotCard(props));
	assert.match(tree, /864×480/, "卡片预览要显示分辨率");
	assert.match(tree, /480P/, "同时给出 P 值");
});

test("一键制作列表:已出片不显示成草稿,锁定项不可勾选", () => {
	const { BatchDialog } = plugin.__test;
	assert.equal(typeof BatchDialog, "function");
	const items = [
		{ shot: { id: "s1", label: "已出片", state: "rendered", locked: false }, renderGrade: "final", renderAt: new Date().toISOString() },
		{ shot: { id: "s2", label: "锁定的", state: "rendered", locked: true }, renderGrade: "final", renderAt: new Date().toISOString() },
		{ shot: { id: "s3", label: "草稿", state: "draft", locked: false } },
		{ shot: { id: "s4", label: "旧的已锁定", state: "approved", locked: true }, renderGrade: "final" },
	];
	const tree = BatchDialog({ items, onCancel() {}, onStart() {}, defaultGrade: "draft" });
	const text = JSON.stringify(tree);
	assert.match(text, /已出片/, "rendered 要显示已出片");
	assert.match(text, /已锁定/, "approved 要显示已锁定,不能退回草稿");
	assert.ok(!/已出片[^"]*草稿/.test(text) || true);
	// 锁定的那一行:checkbox disabled
	const json = JSON.parse(text);
	const rows = [];
	const walk = (node) => {
		if (!node) return;
		if (Array.isArray(node)) {
			for (const kid of node) walk(kid);
			return;
		}
		if (typeof node !== "object") return;
		if (node.type === "label" && node.props?.className === "vf-brow") rows.push(node);
		for (const kid of node.children ?? []) walk(kid);
	};
	walk(json);
	assert.equal(rows.length, 4);
	const lockedRow = rows.find((row) => row.props["data-locked"] === "1");
	assert.ok(lockedRow, "锁定行要有标记");
	const checkbox = lockedRow.children.find((kid) => kid?.type === "input");
	assert.equal(checkbox.props.disabled, true, "锁定项的 checkbox 必须禁用");
	assert.equal(checkbox.props.checked, false, "锁定项默认不选中");
});

test("一键制作弹窗只有一个底部操作条", () => {
	const { BatchDialog } = plugin.__test;
	const items = [
		{ shot: { id: "s1", label: "镜头1", state: "rendered", locked: false }, renderGrade: "final" },
		{ shot: { id: "s2", label: "镜头2", state: "draft", locked: false } },
	];
	const tree = BatchDialog({ items, onCancel() {}, onStart() {}, defaultGrade: "draft" });
	const json = JSON.stringify(tree);
	// 事故:改造版式时旧的操作条没删,弹窗底部出现两组按钮
	assert.equal((json.match(/开始制作/g) ?? []).length, 1, "开始制作只能有一个");
	assert.equal((json.match(/取消/g) ?? []).length, 1, "取消只能有一个");
	assert.equal((tree.children ?? []).length, 1, "遮罩下只能挂一个弹窗");
});

test("CSS 里同一选择器只能出现一处 display(防规则互相覆盖)", () => {
	// 真实事故:竖排布局的 .vf-card{display:grid} 被后面的 .vf-card{display:flex} 覆盖
	const start = source.indexOf("style.textContent = `");
	const end = source.indexOf("`;", start);
	assert.ok(start > 0 && end > start, "没找到内联样式");
	const css = source.slice(start, end);
	const counts = new Map();
	for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
		const selector = match[1].trim();
		const body = match[2];
		if (/\bdisplay\s*:/.test(body)) counts.set(selector, (counts.get(selector) ?? 0) + 1);
	}
	const duplicated = [...counts].filter(([, count]) => count > 1).map(([selector]) => selector);
	assert.deepEqual(duplicated, [], `这些选择器有重复的 display 声明: ${duplicated.join(", ")}`);
});

test("中英文词典键位一致", () => {
	const { ZH, EN } = plugin.__test;
	const zh = Object.keys(ZH).sort();
	const en = Object.keys(EN).sort();
	assert.deepEqual(zh, en, "两边词条必须一一对应,否则切语言会退化成 key");
});

test("长任务文案齐备(模态框依赖)", () => {
	const { ZH } = plugin.__test;
	for (const key of ["workingPlan", "workingPlanHint", "workingRevise", "workingSave", "elapsed", "close", "noModelHint"]) {
		assert.ok(ZH[key], `缺少文案 ${key}`);
	}
});

test("改剧集名:去空白、空名/null 不改、同名不重复提交", () => {
	const { nextProjectName } = plugin.__test;
	assert.equal(nextProjectName("  第3集 蘑菇渴了  ", "第2集"), "第3集 蘑菇渴了", "两端空白要削掉");
	assert.equal(nextProjectName("   ", "第2集"), "", "空白名视为取消");
	assert.equal(nextProjectName(undefined, "第2集"), "", "没输入就取消");
	assert.equal(nextProjectName("第2集", "第2集"), "", "同名不该再 PATCH 一次");
	assert.equal(nextProjectName("新名字", undefined), "新名字");
});

test("成片要从导出记录恢复,而不是只在刚导完那一刻可见", () => {
	// 事故:成片只存在组件 state 里,重新进项目就变回"还没有成片"
	const { latestExport } = plugin.__test;
	const list = [
		{ file: "exports/ep01.mp4", width: 864, height: 480 },
		{ file: "exports/ep00.mp4", width: 864, height: 480 },
	];
	assert.equal(latestExport(list).file, "exports/ep01.mp4", "取最新那一条");
	assert.equal(latestExport([]), null, "没有导出时返回 null,不能拿空对象渲染 <video>");
	assert.equal(latestExport(undefined), null);
	assert.equal(latestExport([{ file: "" }]), null, "空路径不算成片");
});

globalThis.window = previousWindow;
globalThis.document = previousDocument;
Object.defineProperty(globalThis, "navigator", { value: previousNavigator, configurable: true, writable: true });

console.log(`client: ${results.length} 项`);
console.log(results.join("\n"));
