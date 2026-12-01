/**
 * test/sidebar.test.mjs — 侧栏「最近视频」的 DOM 行为(自测用最小 DOM 桩)。
 *
 * 覆盖:注入位置(排在工作台「最近任务」之后)、列出最近 3 个、点击高亮、
 * 主面板广播后高亮跟随、卸载时清理。
 * 运行:node test/sidebar.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const results = [];
let cleanups = [];
const cleanup = () => {
	for (const fn of cleanups.splice(0)) {
		try {
			fn();
		} catch {
			/* 清理失败不影响结论 */
		}
	}
};
async function test(label, fn) {
	try {
		await fn();
		results.push(`  ✓ ${label}`);
	} catch (error) {
		results.push(`  ✗ ${label}\n    ${error.message}`);
		process.exitCode = 1;
	} finally {
		cleanup();
	}
}

/* ── 极简 DOM ── */

class El {
	constructor(tag) {
		this.tagName = tag;
		this.children = [];
		this.parent = null;
		this.attrs = {};
		this.dataset = {};
		this._text = "";
		this._classes = new Set();
		this._listeners = {};
	}
	// 和真实 DOM 一致:textContent 赋值会清空子节点
	get textContent() {
		return this._text;
	}
	set textContent(value) {
		this._text = String(value);
		if (this._text === "") this.children = [];
	}
	get className() {
		return [...this._classes].join(" ");
	}
	set className(value) {
		this._classes = new Set(String(value).split(/\s+/).filter(Boolean));
	}
	get classList() {
		const self = this;
		const set = this._classes;
		return {
			add: (c) => set.add(c),
			remove: (c) => set.delete(c),
			contains: (c) => set.has(c),
			toggle: (c, on) => (on ? set.add(c) : set.delete(c)),
		};
	}
	append(...kids) {
		for (const kid of kids) {
			if (typeof kid === "string") {
				this.textContent += kid;
				continue;
			}
			kid.parent = this;
			this.children.push(kid);
		}
	}
	appendChild(kid) {
		this.append(kid);
		return kid;
	}
	prepend(kid) {
		if (typeof kid === "string") return;
		kid.parent = this;
		this.children.unshift(kid);
	}
	// DOM 语义:element.after(node) 把 node 插到 element 后面
	after(...nodes) {
		if (!this.parent) return;
		const siblings = this.parent.children;
		let index = siblings.indexOf(this);
		for (const node of nodes) {
			if (typeof node === "string" || !node) continue;
			index += 1;
			node.parent = this.parent;
			siblings.splice(index, 0, node);
		}
	}
	get isConnected() {
		let node = this;
		while (node.parent) node = node.parent;
		return node === globalThis.document?.body;
	}
	get childElementCount() {
		return this.children.length;
	}
	querySelectorAll(selector) {
		const out = [];
		const match = (node) => {
			if (selector.startsWith(".")) return node._classes.has(selector.slice(1));
			const attr = /^\[data-([a-z-]+)="([^"]*)"\]$/.exec(selector);
			if (attr) {
				const key = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
				return node.dataset[key] === attr[2];
			}
			return false;
		};
		const walk = (node) => {
			for (const kid of node.children) {
				if (match(kid)) out.push(kid);
				walk(kid);
			}
		};
		walk(this);
		return out;
	}
	querySelector(selector) {
		return this.querySelectorAll(selector)[0] ?? null;
	}
	setAttribute(key, value) {
		this.attrs[key] = String(value);
	}
	removeAttribute(key) {
		delete this.attrs[key];
	}
	remove() {
		if (!this.parent) return;
		const index = this.parent.children.indexOf(this);
		if (index >= 0) this.parent.children.splice(index, 1);
		this.parent = null;
	}
	addEventListener(type, handler) {
		(this._listeners[type] ??= []).push(handler);
	}
	dispatchEvent(event) {
		for (const handler of this._listeners[event.type] ?? []) handler(event);
	}
	click() {
		this.dispatchEvent({ type: "click", detail: {} });
	}
}

function makeDom() {
	const body = new El("body");
	const region = new El("div");
	region.className = "regionArea-x";
	body.append(region);
	const documentStub = {
		body,
		createElement: (tag) => new El(tag),
		querySelector: (selector) => (selector.includes("regionArea") ? region : null),
		getElementById: () => null,
		head: { appendChild() {} },
	};
	return { body, region, documentStub };
}

/* ── 加载插件 ── */

const React = {
	createElement: (type, props, ...children) => ({ type, props, children }),
	useState: (initial) => [typeof initial === "function" ? initial() : initial, () => {}],
	useEffect: () => {},
	useCallback: (fn) => fn,
	useRef: (value) => ({ current: value }),
	Fragment: "Fragment",
};

const source = fs.readFileSync(path.join(import.meta.dirname, "..", "client.js"), "utf8");
let factory = null;
// 注意:模块里的 window 是函数参数,只绑定一次,所以这里造一个长期共用的
const listeners = new Map();
const win = {
	addEventListener(type, handler) {
		if (!listeners.has(type)) listeners.set(type, []);
		listeners.get(type).push(handler);
	},
	removeEventListener(type, handler) {
		const list = listeners.get(type) ?? [];
		const index = list.indexOf(handler);
		if (index >= 0) list.splice(index, 1);
	},
	dispatchEvent(event) {
		for (const handler of [...(listeners.get(event.type) ?? [])]) handler(event);
		return true;
	},
	__ModuleLoader__: { load: (options) => (factory = options.factory) },
};

const prev = { window: globalThis.window, document: globalThis.document };
globalThis.window = win;
globalThis.document = { getElementById: () => null, createElement: () => ({ textContent: "" }), head: { appendChild() {} } };
new Function("window", source)(win);
const plugin = factory((name) => {
	if (name === "react") return React;
	throw new Error(`unexpected require: ${name}`);
});

/* ── 测试 ── */

const PROJECTS = [
	{ id: "v-new", name: "最新项目", status: "making", updatedAt: new Date(Date.now() - 2 * 60000).toISOString() },
	{ id: "v-mid", name: "中间项目", status: "draft", updatedAt: new Date(Date.now() - 3 * 3600000).toISOString() },
	{ id: "v-old", name: "旧项目", status: "done", updatedAt: new Date(Date.now() - 5 * 86400000).toISOString() },
	{ id: "v-hidden", name: "第四个不该出现", status: "draft", updatedAt: new Date(Date.now() - 9 * 86400000).toISOString() },
];

await test("注入位置在工作台最近任务之后,只列最近 3 个", async () => {
	const dom = makeDom();
	globalThis.document = dom.documentStub;
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, data: { projects: PROJECTS } }) });

	// 工作台已经注入了自己的「最近任务」
	const workbench = new El("section");
	workbench.dataset.workbenchSidebarRecent = "true";
	dom.region.prepend(workbench);

	const dispose = plugin.__test.installSidebarRecentVideos({ get: () => null }, { poll: false });
	cleanups.push(dispose);
	await dispose.refresh();

	const section = dom.region.querySelector('[data-video-factory-recent="true"]');
	assert.ok(section, "应该注入最近视频区块");
	const index = dom.region.children.indexOf(section);
	const workbenchIndex = dom.region.children.indexOf(workbench);
	assert.equal(index, workbenchIndex + 1, "要排在工作台最近任务后面");

	const rows = section.querySelectorAll(".vf-side-item");
	assert.equal(rows.length, 3, "只列 3 个");
	assert.equal(rows[0].querySelectorAll(".vf-side-name")[0].textContent, "最新项目", "按更新时间倒序");
});

await test("点击项目行会高亮,并广播打开事件", async () => {
	const dom = makeDom();
	globalThis.document = dom.documentStub;
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, data: { projects: PROJECTS } }) });
	const opened = [];
	win.addEventListener("video-factory:open", (event) => opened.push(event.detail.projectId));

	const dispose = plugin.__test.installSidebarRecentVideos({ get: () => null }, { poll: false });
	cleanups.push(dispose);
	await dispose.refresh();
	const section = dom.region.querySelector('[data-video-factory-recent="true"]');
	const rows = section.querySelectorAll(".vf-side-item");
	rows[1].click();

	assert.ok(rows[1].classList.contains("active"), "被点的那行要有 active");
	assert.equal(rows[1].attrs["aria-current"], "page");
	assert.ok(!rows[0].classList.contains("active"), "其它行不该高亮");
	assert.deepEqual(opened, ["v-mid"], "要广播打开的项目 id");
});

await test("主面板广播当前项目时,高亮跟着移动", async () => {
	const dom = makeDom();
	globalThis.document = dom.documentStub;
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, data: { projects: PROJECTS } }) });
	const dispose = plugin.__test.installSidebarRecentVideos({ get: () => null }, { poll: false });
	cleanups.push(dispose);
	await dispose.refresh();
	const section = dom.region.querySelector('[data-video-factory-recent="true"]');
	const rows = section.querySelectorAll(".vf-side-item");

	win.dispatchEvent(new CustomEvent("video-factory:active", { detail: { projectId: "v-old" } }));
	assert.ok(rows[2].classList.contains("active"), "广播的项目应高亮");
	assert.ok(!rows[0].classList.contains("active"));

	win.dispatchEvent(new CustomEvent("video-factory:active", { detail: { projectId: "" } }));
	assert.ok(!rows[2].classList.contains("active"), "清空选中时高亮要撤掉");
});

await test("面板还没挂载时点击,挂载后也能打开该项目", async () => {
	const dom = makeDom();
	globalThis.document = dom.documentStub;
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, data: { projects: PROJECTS } }) });
	const dispose = plugin.__test.installSidebarRecentVideos({ get: () => null }, { poll: false });
	cleanups.push(dispose);
	await dispose.refresh();
	const rows = dom.region.querySelector('[data-video-factory-recent="true"]').querySelectorAll(".vf-side-item");

	// 此时面板尚未挂载,没人接 open 事件;先把目标记下来
	rows[0].click();
	assert.ok(rows[0].classList.contains("active"), "点击后侧栏先高亮");

	// 面板这时才挂载:应该直接打开刚才点的项目,并且高亮不被清掉
	const tree = plugin.__test.View();
	assert.equal(tree?.props?.projectId, "v-new", "挂载后要打开刚才点的项目");
	rows[0].dispatchEvent({ type: "click", detail: {} });
	assert.ok(rows[0].classList.contains("active"), "高亮要保持");
});

await test("卸载时清理区块与监听", async () => {
	const dom = makeDom();
	globalThis.document = dom.documentStub;
	globalThis.fetch = async () => ({ json: async () => ({ ok: true, data: { projects: PROJECTS } }) });
	const dispose = plugin.__test.installSidebarRecentVideos({ get: () => null }, { poll: false });
	cleanups.push(dispose);
	await dispose.refresh();
	assert.ok(dom.region.querySelector('[data-video-factory-recent="true"]'));
	cleanup();
	assert.equal(dom.region.querySelector('[data-video-factory-recent="true"]'), null, "区块要移除");
});

console.log(`sidebar: ${results.length} 项`);
for (const line of results) console.log(line);
globalThis.window = prev.window;
globalThis.document = prev.document;
