import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG } from '../src/core/config';
import type { IGestureOutput } from '../src/core/engine';
import { TouchPadEngine } from '../src/core/engine';
import { findRootHostWindow, FrameRegistry, isOwnExtensionFrame } from '../src/frames';
import { NativeInput } from '../src/native';

/* ───────────── Fake DOM / Window Harness ───────────── */

class FakeElement extends EventTarget {
	public children: FakeElement[] = [];
	public shadowRoot: FakeShadowRoot | null = null;
	public clientLeft = 0;
	public clientTop = 0;
	public clientWidth = 0;
	public clientHeight = 0;
	public id = '';
	public className = '';
	public nodeType = 1;
	public isConnected = true;
	private attrs = new Map<string, string>();
	private rect = { left: 0, top: 0, width: 0, height: 0 };

	constructor(public tagName: string, public ownerDocument: FakeDocument) {
		super();
	}

	setRect(left: number, top: number, width: number, height: number, clientWidth = width, clientHeight = height): void {
		this.rect = { left, top, width, height };
		this.clientWidth = clientWidth;
		this.clientHeight = clientHeight;
	}

	getBoundingClientRect() {
		return {
			left: this.rect.left,
			top: this.rect.top,
			right: this.rect.left + this.rect.width,
			bottom: this.rect.top + this.rect.height,
			width: this.rect.width,
			height: this.rect.height,
		};
	}

	setAttribute(k: string, v: string): void {
		this.attrs.set(k, v);
		if (k === 'id') this.id = v;
		if (k === 'class') this.className = v;
	}

	getAttribute(k: string): string | null {
		return this.attrs.get(k) ?? null;
	}

	appendChild(child: FakeElement): FakeElement {
		this.children.push(child);
		return child;
	}

	removeChild(child: FakeElement): void {
		const idx = this.children.indexOf(child);
		if (idx >= 0) this.children.splice(idx, 1);
	}

	matches(selector: string): boolean {
		const tags = selector.split(',').map(s => s.trim().toUpperCase());
		return tags.includes(this.tagName.toUpperCase());
	}

	querySelectorAll(selector: string): FakeElement[] {
		const out: FakeElement[] = [];
		const visit = (node: FakeElement) => {
			for (const c of node.children) {
				if (selector === '*' || c.matches(selector)) out.push(c);
				visit(c);
			}
		};
		visit(this);
		return out;
	}

	querySelector(selector: string): FakeElement | null {
		return this.querySelectorAll(selector)[0] ?? null;
	}

	closest(selector: string): FakeElement | null {
		return this.matches(selector) ? this : null;
	}
}

class FakeIframeElement extends FakeElement {
	public title = '';
	public src = '';
	private _contentWindow: unknown = null;
	private _throwOnWindow = false;

	constructor(ownerDocument: FakeDocument) {
		super('IFRAME', ownerDocument);
	}

	setContentWindow(w: unknown, throwOnAccess = false): void {
		this._contentWindow = w;
		this._throwOnWindow = throwOnAccess;
	}

	get contentWindow(): unknown {
		if (this._throwOnWindow) {
			throw Object.assign(new Error('Blocked a frame with origin'), { name: 'SecurityError' });
		}
		return this._contentWindow;
	}
}

class FakeShadowRoot {
	public children: FakeElement[] = [];
	private hitFn: ((x: number, y: number) => FakeElement | null) | null = null;

	setElementFromPoint(fn: (x: number, y: number) => FakeElement | null): void {
		this.hitFn = fn;
	}

	elementFromPoint(x: number, y: number): FakeElement | null {
		return this.hitFn ? this.hitFn(x, y) : null;
	}

	appendChild(el: FakeElement): void {
		this.children.push(el);
	}

	querySelectorAll(selector: string): FakeElement[] {
		const out: FakeElement[] = [];
		const visit = (list: FakeElement[]) => {
			for (const c of list) {
				if (selector === '*' || c.matches(selector)) out.push(c);
				visit(c.children);
			}
		};
		visit(this.children);
		return out;
	}
}

class FakeMutationObserver {
	public static instances: FakeMutationObserver[] = [];
	public disconnected = false;
	public target: unknown = null;
	constructor(private cb: (mutations: Array<{ addedNodes: unknown[]; removedNodes: unknown[] }>) => void) {
		FakeMutationObserver.instances.push(this);
	}
	observe(target: unknown): void {
		this.target = target;
	}
	disconnect(): void {
		this.disconnected = true;
	}
	emit(addedNodes: unknown[], removedNodes: unknown[] = []): void {
		if (!this.disconnected) this.cb([{ addedNodes, removedNodes }]);
	}
}

class FakeDocument extends EventTarget {
	public title = '';
	public hidden = false;
	public focused = true;
	public documentElement: FakeElement;
	public body: FakeElement;
	public defaultView: FakeWindow | null = null;
	private hitFn: ((x: number, y: number) => FakeElement | null) | null = null;

	constructor() {
		super();
		this.documentElement = new FakeElement('HTML', this);
		this.body = new FakeElement('BODY', this);
		this.documentElement.appendChild(this.body);
	}

	hasFocus(): boolean {
		return this.focused;
	}

	setElementFromPoint(fn: (x: number, y: number) => FakeElement | null): void {
		this.hitFn = fn;
	}

	elementFromPoint(x: number, y: number): FakeElement | null {
		return this.hitFn ? this.hitFn(x, y) : null;
	}

	querySelectorAll(selector: string): FakeElement[] {
		return this.documentElement.querySelectorAll(selector);
	}
}

class FakeWindow extends EventTarget {
	public document: FakeDocument;
	public parent: FakeWindow;
	public top: FakeWindow;
	public location: { href: string; pathname: string };
	public frames: FakeWindow[] = [];
	public MutationObserver = FakeMutationObserver;
	public EventSource: unknown = undefined;
	public setTimeout = globalThis.setTimeout.bind(globalThis);
	public clearTimeout = globalThis.clearTimeout.bind(globalThis);
	public setInterval = globalThis.setInterval.bind(globalThis);
	public clearInterval = globalThis.clearInterval.bind(globalThis);

	constructor(pathname = '/editor', title = 'EDA') {
		super();
		this.document = new FakeDocument();
		this.document.defaultView = this;
		this.document.title = title;
		this.parent = this;
		this.top = this;
		this.location = { href: 'https://client' + pathname, pathname };
	}
}

function createCrossOriginWindow(throwOnParent = false): Window {
	const target: Record<string, unknown> = {};
	return new Proxy(target, {
		get(_t, prop) {
			if (prop === 'parent' && !throwOnParent) return target;
			throw Object.assign(new Error('Blocked cross-origin frame'), { name: 'SecurityError' });
		},
	}) as unknown as Window;
}

/* ───────────── Tests ───────────── */

describe('findRootHostWindow & isOwnExtensionFrame', () => {
	it('沿 parent 链向上直达同源 window.top', () => {
		const topWin = new FakeWindow('/editor', 'JLCEDA');
		const midWin = new FakeWindow('/dialog-wrap', 'Dialog');
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');
		midWin.parent = topWin;
		midWin.top = topWin;
		selfWin.parent = midWin;
		selfWin.top = topWin;

		const res = findRootHostWindow(selfWin as unknown as Window);
		assert.equal(res.win, topWin as unknown as Window);
		assert.equal(res.picked, 'top');
		assert.equal(res.error, '');
	});

	it('中间层跨域但 top 同源时回退到 top；均跨域时保留最高可达祖先', () => {
		const topWin = new FakeWindow('/editor');
		const midOpaque = createCrossOriginWindow(true);
		const parentWin = new FakeWindow('/wrapper');
		const selfWin = new FakeWindow('/iframe/hook.html');

		parentWin.parent = midOpaque as unknown as FakeWindow;
		parentWin.top = topWin;
		selfWin.parent = parentWin;
		selfWin.top = topWin;

		const reachedTop = findRootHostWindow(selfWin as unknown as Window);
		assert.equal(reachedTop.win, topWin as unknown as Window);
		assert.equal(reachedTop.picked, 'top');

		// top 也跨域时，保留同源 parent
		const opaqueTop = createCrossOriginWindow(true);
		parentWin.top = opaqueTop as unknown as FakeWindow;
		selfWin.top = opaqueTop as unknown as FakeWindow;
		const fallbackParent = findRootHostWindow(selfWin as unknown as Window);
		assert.equal(fallbackParent.win, parentWin as unknown as Window);
		assert.equal(fallbackParent.picked, 'parent');
	});

	it('无宿主或全部跨域时返回 null 与可读错误', () => {
		const standalone = new FakeWindow('/iframe/hook.html');
		const r1 = findRootHostWindow(standalone as unknown as Window);
		assert.equal(r1.win, null);
		assert.equal(r1.picked, 'none');
		assert.match(r1.error, /parent/);

		const opaque = createCrossOriginWindow(true);
		const trapped = new FakeWindow('/iframe/hook.html');
		trapped.parent = opaque as unknown as FakeWindow;
		trapped.top = opaque as unknown as FakeWindow;
		const r2 = findRootHostWindow(trapped as unknown as Window);
		assert.equal(r2.win, null);
		assert.match(r2.error, /SecurityError/);
	});

	it('isOwnExtensionFrame 准确识别自身与设置/诊断页面，放行 PCB/原理图', () => {
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');
		const rootDoc = new FakeDocument();

		const settingsFrame = new FakeIframeElement(rootDoc);
		settingsFrame.setAttribute('src', '/iframe/settings.html');
		const diagWin = new FakeWindow('/iframe/diagnostics.html', '触控板增强 · 诊断');
		const pcbFrame = new FakeIframeElement(rootDoc);
		pcbFrame.setAttribute('src', '/pcb/index.html');
		const pcbWin = new FakeWindow('/pcb/index.html', 'PCB1');
		pcbFrame.setContentWindow(pcbWin);

		assert.equal(isOwnExtensionFrame(null, selfWin as unknown as Window, selfWin as unknown as Window), true);
		assert.equal(isOwnExtensionFrame(settingsFrame as unknown as HTMLIFrameElement, null, selfWin as unknown as Window), true);
		assert.equal(isOwnExtensionFrame(null, diagWin as unknown as Window, selfWin as unknown as Window), true);
		assert.equal(isOwnExtensionFrame(pcbFrame as unknown as HTMLIFrameElement, pcbWin as unknown as Window, selfWin as unknown as Window), false);
	});
});

describe('FrameRegistry 多层框架发现与动态追踪', () => {
	it('递归发现嵌套同源与 Shadow DOM 子框架，跳过自身与跨域，并汇总 webview', () => {
		FakeMutationObserver.instances = [];
		const root = new FakeWindow('/editor', 'Main');
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');

		// 1. 自有扩展 iframe（应跳过）
		const hookFrame = new FakeIframeElement(root.document);
		hookFrame.setAttribute('src', '/iframe/hook.html');
		hookFrame.setContentWindow(selfWin);
		hookFrame.setRect(0, 0, 1, 1);
		root.document.body.appendChild(hookFrame);

		// 2. 跨域 iframe（不可访问，不抛错）
		const xFrame = new FakeIframeElement(root.document);
		xFrame.setAttribute('src', 'https://other.example/widget');
		xFrame.setContentWindow(createCrossOriginWindow(true));
		xFrame.setRect(10, 10, 300, 200);
		root.document.body.appendChild(xFrame);

		// 3. webview（列在 describeFrames 中）
		const webview = new FakeElement('WEBVIEW', root.document);
		webview.setAttribute('src', 'https://client/pcb');
		webview.setRect(20, 40, 800, 600);
		root.document.body.appendChild(webview);

		// 4. Shadow DOM 内的同源 PCB iframe + 更深一层子 iframe
		const shadowHost = new FakeElement('DIV', root.document);
		const sr = new FakeShadowRoot();
		shadowHost.shadowRoot = sr;
		root.document.body.appendChild(shadowHost);

		const pcbFrame = new FakeIframeElement(root.document);
		pcbFrame.setAttribute('src', '/pcb/canvas.html');
		pcbFrame.setRect(50, 60, 1000, 700);
		const pcbWin = new FakeWindow('/pcb/canvas.html', 'PCB Editor');
		pcbWin.parent = root;
		pcbWin.top = root;
		const pcbCanvas = new FakeElement('CANVAS', pcbWin.document);
		pcbCanvas.setRect(0, 0, 1000, 700);
		pcbWin.document.body.appendChild(pcbCanvas);

		const subFrame = new FakeIframeElement(pcbWin.document);
		subFrame.setAttribute('src', '/pcb/overlay.html');
		subFrame.setRect(0, 0, 400, 400);
		const subWin = new FakeWindow('/pcb/overlay.html', 'Sub');
		subWin.parent = pcbWin;
		subWin.top = root;
		subFrame.setContentWindow(subWin);
		pcbWin.document.body.appendChild(subFrame);

		pcbFrame.setContentWindow(pcbWin);
		sr.appendChild(pcbFrame);

		const reg = new FrameRegistry(root as unknown as Window, selfWin as unknown as Window);
		const wins = reg.windows();
		assert.deepEqual(wins, [root, pcbWin, subWin] as unknown as Window[]);

		const desc = reg.describeFrames();
		assert.equal(desc.attachedWindows, 3);
		assert.equal(desc.frames.length, 5);
		assert.equal(desc.frames.find(f => f.note === 'own-extension')?.hooked, false);
		assert.equal(desc.frames.find(f => f.note === 'cross-origin')?.accessible, false);
		assert.equal(desc.frames.find(f => f.tag === 'webview')?.note, 'webview');
		const pcbDesc = desc.frames.find(f => f.src === '/pcb/canvas.html');
		assert.equal(pcbDesc?.hooked, true);
		assert.equal(pcbDesc?.canvases, 1);

		reg.dispose();
		assert.ok(FakeMutationObserver.instances.every(m => m.disconnected));
	});

	it('MutationObserver 动态新增/移除及 iframe load 重载（about:blank -> PCB）自动重挂', () => {
		FakeMutationObserver.instances = [];
		const root = new FakeWindow('/editor');
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');
		const reg = new FrameRegistry(root as unknown as Window, selfWin as unknown as Window);

		const events: Array<[string, Window]> = [];
		reg.onAdd(w => events.push(['add', w]));
		reg.onRemove(w => events.push(['remove', w]));

		// 无关节点变更不应触发重扫或异常
		const plainDiv = new FakeElement('DIV', root.document);
		root.document.body.appendChild(plainDiv);
		FakeMutationObserver.instances[0].emit([plainDiv]);
		assert.equal(events.length, 0);

		// 动态插入一个包裹在 div 里的 about:blank iframe
		const wrap = new FakeElement('DIV', root.document);
		const pcbFrame = new FakeIframeElement(root.document);
		const pcbWin = new FakeWindow('about:blank', '');
		pcbWin.parent = root;
		pcbWin.top = root;
		pcbFrame.setContentWindow(pcbWin);
		wrap.appendChild(pcbFrame);
		root.document.body.appendChild(wrap);
		FakeMutationObserver.instances[0].emit([wrap]);

		assert.deepEqual(events, [['add', pcbWin as unknown as Window]]);

		// iframe 导航到 PCB（同 WindowProxy 实例，更换新 document 并触发 load）
		const nextDoc = new FakeDocument();
		nextDoc.defaultView = pcbWin;
		pcbWin.document = nextDoc;
		pcbWin.location = { href: 'https://client/pcb', pathname: '/pcb' };
		pcbFrame.dispatchEvent(new Event('load'));

		assert.deepEqual(events, [
			['add', pcbWin as unknown as Window],
			['remove', pcbWin as unknown as Window],
			['add', pcbWin as unknown as Window],
		]);

		// 移除 iframe
		root.document.body.removeChild(wrap);
		FakeMutationObserver.instances[0].emit([], [wrap]);
		assert.equal(reg.windows().length, 1);
		assert.deepEqual(events.at(-1), ['remove', pcbWin as unknown as Window]);

		reg.dispose();
	});

	it('resolvePoint 穿透多层 iframe 坐标偏移、CSS 缩放与 Shadow DOM，阻断跨域/自有 iframe', () => {
		const root = new FakeWindow('/editor');
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');

		const pcbFrame = new FakeIframeElement(root.document);
		// CSS 缩放：视觉宽度 500，内部 clientWidth 1000，边框 2px
		pcbFrame.clientLeft = 2;
		pcbFrame.clientTop = 3;
		pcbFrame.setRect(100, 50, 504, 306, 1000, 600);

		const pcbWin = new FakeWindow('/pcb');
		pcbFrame.setContentWindow(pcbWin);
		root.document.body.appendChild(pcbFrame);

		// PCB 内部有一个带有 shadowRoot 的容器，里面是 WebGL canvas
		const hostEl = new FakeElement('PCB-VIEW', pcbWin.document);
		const sr = new FakeShadowRoot();
		hostEl.shadowRoot = sr;
		const innerCanvas = new FakeElement('CANVAS', pcbWin.document);
		innerCanvas.setRect(0, 0, 1000, 600);
		sr.appendChild(innerCanvas);
		pcbWin.document.body.appendChild(hostEl);

		// 跨域 iframe 区域
		const xFrame = new FakeIframeElement(root.document);
		xFrame.setContentWindow(createCrossOriginWindow(true));
		xFrame.setRect(700, 50, 200, 200);
		root.document.body.appendChild(xFrame);

		root.document.setElementFromPoint((x) => (x >= 700 ? xFrame : pcbFrame));
		pcbWin.document.setElementFromPoint(() => hostEl);
		sr.setElementFromPoint(() => innerCanvas);

		const reg = new FrameRegistry(root as unknown as Window, selfWin as unknown as Window);

		// 命中点在 root(202, 113) -> 减去 rect(100,50) 与边框(2,3) = (100, 60) -> 缩放 x2 = (200, 120)
		const ok = reg.resolvePoint(root as unknown as Window, { x: 202, y: 113 });
		assert.equal(ok.blockedIframe, false);
		assert.equal(ok.win, pcbWin as unknown as Window);
		assert.deepEqual(ok.point, { x: 200, y: 120 });
		assert.equal(ok.target, innerCanvas as unknown as Element);

		// 命中跨域 iframe
		const blocked = reg.resolvePoint(root as unknown as Window, { x: 750, y: 100 });
		assert.equal(blocked.blockedIframe, true);
		assert.equal(blocked.target, xFrame as unknown as Element);

		reg.dispose();
	});
});

function makeTrustedEvent(type: string, props: Record<string, unknown> = {}): Event {
	const ev = new Event(type);
	Object.defineProperty(ev, 'isTrusted', { value: true, configurable: true });
	for (const [k, v] of Object.entries(props)) {
		Object.defineProperty(ev, k, { value: v, configurable: true });
	}
	return ev;
}

describe('多窗口 NativeInput 光标追踪、防误取消与焦点保持', () => {
	it('父/子 iframe 间移动与切换焦点不断开 SSE，正确向子框内画布坐标发起 beginRaw', async () => {
		const streams: FakeSource[] = [];
		class FakeSource {
			onopen: (() => void) | null = null;
			onmessage: ((e: { data: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			closed = false;
			constructor() { streams.push(this); }
			close() { this.closed = true; }
			send(data: string) { this.onmessage?.({ data }); }
		}
		const origES = globalThis.EventSource;
		globalThis.EventSource = FakeSource as unknown as typeof EventSource;

		const root = new FakeWindow('/editor');
		root.EventSource = FakeSource;
		const selfWin = new FakeWindow('/iframe/hook.html', '触控板增强（后台）');
		const pcbFrame = new FakeIframeElement(root.document);
		pcbFrame.setRect(120, 80, 900, 600);
		const pcbWin = new FakeWindow('/pcb');
		pcbWin.parent = root;
		pcbWin.top = root;
		pcbFrame.setContentWindow(pcbWin);
		root.document.body.appendChild(pcbFrame);

		const pcbCanvas = new FakeElement('CANVAS', pcbWin.document);
		pcbCanvas.setRect(0, 0, 900, 600);
		pcbWin.document.body.appendChild(pcbCanvas);

		root.document.setElementFromPoint(() => pcbFrame);
		pcbWin.document.setElementFromPoint(() => pcbCanvas);

		const calls: Array<[string, number, number]> = [];
		const output: IGestureOutput = {
			panBy: (dx, dy) => calls.push(['pan', dx, dy]),
			endPan: () => calls.push(['end', 0, 0]),
			zoom: d => calls.push(['zoom', d, 0]),
		};
		let pending: (() => void) | null = null;
		const flushFrame = (): void => {
			const cb = pending;
			pending = null;
			cb?.();
		};
		const engine = new TouchPadEngine(
			{ ...DEFAULT_CONFIG, panSensitivity: 1 },
			output,
			{ request: cb => { pending = cb; }, cancel: () => { pending = null; }, now: () => 1000 },
		);
		let wheelListener: ((ev: any) => void) | null = null;
		engine.attach({
			add: (_t, l) => { wheelListener = l; return 'h'; },
			remove: () => {},
		});
		void wheelListener;

		const reg = new FrameRegistry(root as unknown as Window, selfWin as unknown as Window);
		const native = new NativeInput(root as unknown as Window, engine, '');
		native.setPointResolver((w, at) => reg.resolvePoint(w, at));
		native.attachWindow(pcbWin as unknown as Window);

		try {
			assert.equal(streams.length, 1);

			// 1. 先在父窗口移动，随后跨入子 iframe：父窗口 pointerout(relatedTarget: null) 紧接子窗口 pointerover
			root.dispatchEvent(makeTrustedEvent('pointermove', { buttons: 0, clientX: 50, clientY: 50 }));
			root.dispatchEvent(makeTrustedEvent('pointerout', { relatedTarget: null }));
			pcbWin.dispatchEvent(makeTrustedEvent('pointerover', { buttons: 0, clientX: 200, clientY: 150 }));
			await new Promise(r => setTimeout(r, 10));

			// 2. 焦点从父窗口切到子 PCB iframe：SSE 保持不关闭
			root.document.focused = false;
			pcbWin.document.focused = true;
			root.dispatchEvent(new Event('blur'));
			pcbWin.dispatchEvent(new Event('focus'));
			await new Promise(r => setTimeout(r, 10));
			assert.equal(streams[0].closed, false);

			// 3. 在子 iframe 上开始原始触点手势：target 应命中 pcbCanvas 并正常派发平移
			streams[0].send('b');
			streams[0].send('p 12 -8');
			flushFrame();
			assert.deepEqual(calls, [['pan', 12, -8]]);
			assert.equal(engine.getStats().lastTargetIsCanvas, true);

			// 4. 若双窗口均失焦，0ms 后关闭 SSE 并松开正在进行的拖动
			pcbWin.document.focused = false;
			pcbWin.dispatchEvent(new Event('blur'));
			await new Promise(r => setTimeout(r, 10));
			assert.equal(streams[0].closed, true);
			assert.deepEqual(calls, [['pan', 12, -8], ['end', 0, 0]]);

			// 5. 重新聚焦子 iframe 后恢复连接
			pcbWin.document.focused = true;
			pcbWin.dispatchEvent(new Event('focus'));
			assert.equal(streams.length, 2);

			// 6. 指针移出整个 EDA 窗口（无新进入的子框），0ms 后触发 cancelRaw
			streams[1].send('b');
			streams[1].send('p 5 5');
			pcbWin.dispatchEvent(makeTrustedEvent('pointerout', { relatedTarget: null }));
			await new Promise(r => setTimeout(r, 10));
			streams[1].send('p 9 9');
			flushFrame();
			// 被 cancelRaw 后不会继续累积新的 pan
			assert.deepEqual(calls, [['pan', 12, -8], ['end', 0, 0]]);

			// 7. 分离失焦子框后若父窗口仍无焦点，连接关闭
			native.detachWindow(pcbWin as unknown as Window);
			assert.equal(streams[1].closed, true);
		}
		finally {
			native.dispose();
			reg.dispose();
			engine.detach();
			if (origES) globalThis.EventSource = origES;
			else Reflect.deleteProperty(globalThis, 'EventSource');
		}
	});
});
