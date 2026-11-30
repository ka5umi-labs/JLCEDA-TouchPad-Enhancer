/**
 * 多窗口 / 同源 iframe 发现、坐标解析与帧生命周期注册表
 *
 * 扩展运行在宿主 dialog iframe 中，可能与编辑器顶层窗口隔着多层包装，
 * PCB / 分屏编辑器也可能挂载在动态创建的同源子 <iframe> 内（或被 Shadow DOM 包裹）。
 * 本模块负责向上找到最高可达同源根窗口，向下递归追踪同源子框架并跳过扩展自身窗口。
 */

import type { IPoint } from './core/engine';

export interface IRootHostResult {
	win: Window | null;
	picked: string;
	error: string;
}

export interface IResolvedPoint {
	win: Window;
	point: IPoint;
	target: Element | null;
	blockedIframe: boolean;
}

export interface IFrameDescriptor {
	tag: string;
	id: string;
	cls: string;
	src: string;
	accessible: boolean;
	hooked: boolean;
	w: number;
	h: number;
	canvases: number;
	note?: string;
}

export interface IFramesSnapshot {
	attachedWindows: number;
	rootHasFocus: boolean;
	anyFrameHasFocus: boolean;
	frames: IFrameDescriptor[];
}

interface IWindowEntry {
	win: Window;
	doc: Document;
	observer: MutationObserver | null;
	unloadHandler: () => void;
}

interface IFrameElementEntry {
	el: HTMLIFrameElement;
	loadHandler: () => void;
}

const OWN_IFRAME_PATH_RE = /(?:^|\/)iframe\/(?:hook|settings|diagnostics)\.html(?:[?#]|$)/i;
const MAX_FRAME_DEPTH = 16;
const MAX_SNAPSHOT_FRAMES = 16;

function errName(err: unknown): string {
	return (err as Error)?.name || String(err);
}

function isUsableWindow(w: unknown): w is Window {
	if (!w || typeof w !== 'object') {
		return false;
	}
	try {
		const win = w as Window;
		return Boolean(win.document && typeof win.addEventListener === 'function');
	}
	catch {
		return false;
	}
}

/**
 * 从当前扩展 iframe 向上走到最高的可同源访问宿主窗口（尽量直达 window.top）。
 * 若中间某层跨域阻断，但 window.top 本身同源可达，仍尝试回退到 top。
 */
export function findRootHostWindow(selfWin: Window): IRootHostResult {
	const errors: string[] = [];
	const seen = new Set<Window>();
	let best: Window | null = null;
	let bestDepth = 0;

	let topWin: Window | null = null;
	try {
		topWin = selfWin.top;
	}
	catch (err) {
		errors.push(`top: ${errName(err)}`);
	}

	let directParent: Window | null = null;
	try {
		directParent = selfWin.parent;
	}
	catch (err) {
		errors.push(`parent: ${errName(err)}`);
	}

	let cur: Window | null = selfWin;
	let depth = 0;
	while (cur && depth < MAX_FRAME_DEPTH) {
		let next: Window | null = null;
		try {
			next = cur.parent;
		}
		catch (err) {
			errors.push(`parent[${depth}]: ${errName(err)}`);
			break;
		}
		if (!next || next === cur || seen.has(next)) {
			if (depth === 0 && !best) {
				errors.push('parent 不存在');
			}
			break;
		}
		seen.add(next);
		try {
			if (next.document && typeof next.addEventListener === 'function') {
				best = next;
				bestDepth = depth + 1;
			}
			else {
				errors.push(`ancestor[${depth + 1}].document 为空`);
				break;
			}
		}
		catch (err) {
			errors.push(`ancestor[${depth + 1}]: ${errName(err)}`);
			break;
		}
		cur = next;
		depth++;
	}

	if (topWin && topWin !== selfWin && topWin !== best) {
		try {
			if (topWin.document && typeof topWin.addEventListener === 'function') {
				best = topWin;
				bestDepth = -1;
			}
			else if (!best) {
				errors.push('top.document 为空');
			}
		}
		catch (err) {
			if (!best) {
				errors.push(`top: ${errName(err)}`);
			}
		}
	}

	if (!best) {
		return {
			win: null,
			picked: 'none',
			error: `iframe 无法访问 EDA 页面（${errors.join('；') || '未找到宿主窗口'}）`,
		};
	}

	let picked: string;
	if (topWin && best === topWin) {
		picked = 'top';
	}
	else if (directParent && best === directParent) {
		picked = 'parent';
	}
	else if (bestDepth > 1) {
		picked = `ancestor(${bestDepth})`;
	}
	else {
		picked = 'host';
	}
	return { win: best, picked, error: '' };
}

/** 判断某个 iframe 是否属于本扩展自身（hook / settings / diagnostics），避免递归挂载或拦截自身界面 */
export function isOwnExtensionFrame(
	frame: HTMLIFrameElement | null,
	win: Window | null,
	selfWin: Window,
): boolean {
	try {
		if (win && win === selfWin) {
			return true;
		}
	}
	catch {
		// ignore
	}
	if (frame) {
		try {
			const src = (frame.getAttribute?.('src') || (frame as unknown as { src?: string }).src || '').trim();
			if (src && OWN_IFRAME_PATH_RE.test(src)) {
				return true;
			}
			const title = (frame.getAttribute?.('title') || frame.title || '').trim();
			if (title.startsWith('触控板增强')) {
				return true;
			}
		}
		catch {
			// ignore
		}
	}
	if (win) {
		try {
			const pathname = win.location?.pathname || '';
			if (pathname && OWN_IFRAME_PATH_RE.test(pathname)) {
				return true;
			}
		}
		catch {
			// ignore
		}
		try {
			const title = (win.document?.title || '').trim();
			if (title.startsWith('触控板增强')) {
				return true;
			}
		}
		catch {
			// ignore
		}
	}
	return false;
}

function collectElementsDeep(
	root: Document | ShadowRoot,
	selector: string,
	out: Element[] = [],
	visited = new Set<object>(),
): Element[] {
	if (!root || visited.has(root)) {
		return out;
	}
	visited.add(root);
	const seenEls = new Set<Element>();
	try {
		const matched = root.querySelectorAll?.(selector);
		if (matched) {
			for (const el of Array.from(matched)) {
				if (!seenEls.has(el)) {
					seenEls.add(el);
					out.push(el);
				}
			}
		}
	}
	catch {
		// ignore
	}
	try {
		const all = root.querySelectorAll?.('*');
		if (all) {
			for (const el of Array.from(all)) {
				const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
				if (sr) {
					collectElementsDeep(sr, selector, out, visited);
				}
			}
		}
	}
	catch {
		// ignore
	}
	return out;
}

function nodeContainsFrame(node: Node): boolean {
	if (node.nodeType !== 1 && typeof (node as Element).tagName !== 'string') {
		return false;
	}
	const el = node as Element;
	const tag = el.tagName?.toUpperCase();
	if (tag === 'IFRAME' || tag === 'FRAME' || tag === 'WEBVIEW') {
		return true;
	}
	try {
		if (el.querySelector?.('iframe, frame, webview')) {
			return true;
		}
	}
	catch {
		// ignore
	}
	const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
	if (sr) {
		return collectElementsDeep(sr, 'iframe, frame, webview').length > 0;
	}
	return false;
}

function safeClassList(el: Element): string {
	try {
		return typeof el.className === 'string' && el.className.trim()
			? el.className.trim().split(/\s+/).slice(0, 3).join('.')
			: '';
	}
	catch {
		return '';
	}
}

function safeRect(el: Element): { left: number; top: number; width: number; height: number } {
	try {
		const r = el.getBoundingClientRect();
		return {
			left: Number.isFinite(r.left) ? r.left : 0,
			top: Number.isFinite(r.top) ? r.top : 0,
			width: Number.isFinite(r.width) ? r.width : 0,
			height: Number.isFinite(r.height) ? r.height : 0,
		};
	}
	catch {
		return { left: 0, top: 0, width: 0, height: 0 };
	}
}

function deepElementAt(doc: Document, at: IPoint): Element | null {
	let el: Element | null = null;
	try {
		el = doc.elementFromPoint?.(at.x, at.y) ?? null;
	}
	catch {
		return null;
	}
	let guard = 0;
	while (el && guard++ < MAX_FRAME_DEPTH) {
		const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
		if (!sr || typeof sr.elementFromPoint !== 'function') {
			break;
		}
		try {
			const inner = sr.elementFromPoint(at.x, at.y);
			if (!inner || inner === el) {
				break;
			}
			el = inner;
		}
		catch {
			break;
		}
	}
	return el;
}

export class FrameRegistry {
	private entries = new Map<Window, IWindowEntry>();
	private frameElements = new Map<HTMLIFrameElement, IFrameElementEntry>();
	private addCallbacks = new Set<(win: Window) => void>();
	private removeCallbacks = new Set<(win: Window) => void>();
	private disposed = false;

	constructor(private rootWin: Window, private selfWin: Window) {
		this.rescan();
	}

	public onAdd(cb: (win: Window) => void): () => void {
		this.addCallbacks.add(cb);
		return () => {
			this.addCallbacks.delete(cb);
		};
	}

	public onRemove(cb: (win: Window) => void): () => void {
		this.removeCallbacks.add(cb);
		return () => {
			this.removeCallbacks.delete(cb);
		};
	}

	public windows(): Window[] {
		return Array.from(this.entries.keys());
	}

	public hasFocus(): boolean {
		for (const w of this.entries.keys()) {
			try {
				if (!w.document.hidden && w.document.hasFocus()) {
					return true;
				}
			}
			catch {
				// ignore
			}
		}
		return false;
	}

	public rescan(): void {
		if (this.disposed) {
			return;
		}
		const discovered = new Map<Window, Document>();
		const activeFrameEls = new Set<HTMLIFrameElement>();
		const visitedWins = new Set<Window>();

		const walkWindow = (win: Window, depth: number): void => {
			if (depth >= MAX_FRAME_DEPTH || visitedWins.has(win) || !isUsableWindow(win)) {
				return;
			}
			visitedWins.add(win);
			let doc: Document;
			try {
				doc = win.document;
			}
			catch {
				return;
			}
			discovered.set(win, doc);

			const frameEls = collectElementsDeep(doc, 'iframe, frame');
			for (const rawEl of frameEls) {
				const frame = rawEl as HTMLIFrameElement;
				activeFrameEls.add(frame);
				this.watchFrameElement(frame);
				let childWin: Window | null = null;
				try {
					childWin = frame.contentWindow;
				}
				catch {
					childWin = null;
				}
				if (!childWin || isOwnExtensionFrame(frame, childWin, this.selfWin)) {
					continue;
				}
				walkWindow(childWin, depth + 1);
			}

			try {
				const framesLen = win.frames?.length ?? 0;
				for (let i = 0; i < framesLen; i++) {
					let childWin: Window | null = null;
					try {
						childWin = win.frames[i];
					}
					catch {
						childWin = null;
					}
					if (!childWin || visitedWins.has(childWin) || isOwnExtensionFrame(null, childWin, this.selfWin)) {
						continue;
					}
					walkWindow(childWin, depth + 1);
				}
			}
			catch {
				// ignore
			}
		};

		walkWindow(this.rootWin, 0);

		for (const [el, entry] of Array.from(this.frameElements.entries())) {
			if (!activeFrameEls.has(el)) {
				try {
					el.removeEventListener('load', entry.loadHandler);
				}
				catch {
					// ignore
				}
				this.frameElements.delete(el);
			}
		}

		for (const [win] of Array.from(this.entries.entries())) {
			const nextDoc = discovered.get(win);
			if (!nextDoc || nextDoc !== this.entries.get(win)!.doc) {
				this.untrackWindow(win);
			}
		}

		for (const [win, doc] of discovered.entries()) {
			if (!this.entries.has(win)) {
				this.trackWindow(win, doc);
			}
		}
	}

	private watchFrameElement(frame: HTMLIFrameElement): void {
		if (this.frameElements.has(frame)) {
			return;
		}
		const loadHandler = (): void => {
			if (this.disposed) {
				return;
			}
			let childWin: Window | null = null;
			try {
				childWin = frame.contentWindow;
			}
			catch {
				childWin = null;
			}
			// Same-origin navigation reuses the WindowProxy reference in browsers while
			// wiping its window event listeners and replacing document: force re-hook.
			if (childWin && this.entries.has(childWin)) {
				this.untrackWindow(childWin);
			}
			this.rescan();
		};
		try {
			frame.addEventListener('load', loadHandler);
			this.frameElements.set(frame, { el: frame, loadHandler });
		}
		catch {
			// ignore
		}
	}

	private trackWindow(win: Window, doc: Document): void {
		const observer = this.createObserver(win, doc);
		const unloadHandler = (): void => {
			if (win !== this.rootWin) {
				this.untrackWindow(win);
			}
		};
		if (win !== this.rootWin) {
			try {
				win.addEventListener('pagehide', unloadHandler);
				win.addEventListener('unload', unloadHandler);
			}
			catch {
				// ignore
			}
		}
		this.entries.set(win, { win, doc, observer, unloadHandler });
		for (const cb of Array.from(this.addCallbacks)) {
			try {
				cb(win);
			}
			catch {
				// ignore
			}
		}
	}

	private untrackWindow(win: Window): void {
		const entry = this.entries.get(win);
		if (!entry) {
			return;
		}
		this.entries.delete(win);
		try {
			entry.observer?.disconnect();
		}
		catch {
			// ignore
		}
		if (win !== this.rootWin) {
			try {
				win.removeEventListener('pagehide', entry.unloadHandler);
				win.removeEventListener('unload', entry.unloadHandler);
			}
			catch {
				// ignore
			}
		}
		for (const cb of Array.from(this.removeCallbacks)) {
			try {
				cb(win);
			}
			catch {
				// ignore
			}
		}
	}

	private createObserver(win: Window, doc: Document): MutationObserver | null {
		const Ctor = (win as unknown as { MutationObserver?: typeof MutationObserver }).MutationObserver
			?? (typeof MutationObserver === 'function' ? MutationObserver : null);
		if (!Ctor) {
			return null;
		}
		const target = doc.documentElement ?? doc.body ?? doc;
		if (!target) {
			return null;
		}
		try {
			const observer = new Ctor((mutations) => {
				if (this.disposed) {
					return;
				}
				let relevant = false;
				for (const m of mutations) {
					for (const node of Array.from(m.addedNodes)) {
						if (nodeContainsFrame(node)) {
							relevant = true;
							break;
						}
					}
					if (relevant) {
						break;
					}
					for (const node of Array.from(m.removedNodes)) {
						if (nodeContainsFrame(node)) {
							relevant = true;
							break;
						}
					}
					if (relevant) {
						break;
					}
				}
				if (relevant) {
					this.rescan();
				}
			});
			observer.observe(target, { childList: true, subtree: true });
			return observer;
		}
		catch {
			return null;
		}
	}

	public resolvePoint(win: Window, at: IPoint): IResolvedPoint {
		let curWin = win;
		let curPoint: IPoint = { x: at.x, y: at.y };
		let lastTarget: Element | null = null;
		const seen = new Set<Window>();

		for (let depth = 0; depth < MAX_FRAME_DEPTH; depth++) {
			seen.add(curWin);
			let doc: Document;
			try {
				doc = curWin.document;
			}
			catch {
				return { win: curWin, point: curPoint, target: lastTarget, blockedIframe: depth > 0 };
			}
			const el = deepElementAt(doc, curPoint);
			if (!el) {
				return { win: curWin, point: curPoint, target: lastTarget, blockedIframe: false };
			}
			lastTarget = el;
			const tag = el.tagName?.toUpperCase();
			if (tag !== 'IFRAME' && tag !== 'FRAME') {
				return { win: curWin, point: curPoint, target: el, blockedIframe: false };
			}

			const frame = el as HTMLIFrameElement;
			let childWin: Window | null = null;
			try {
				childWin = frame.contentWindow;
			}
			catch {
				childWin = null;
			}
			if (isOwnExtensionFrame(frame, childWin, this.selfWin) || !isUsableWindow(childWin) || seen.has(childWin)) {
				return { win: curWin, point: curPoint, target: el, blockedIframe: true };
			}

			const rect = safeRect(frame);
			const borderLeft = Number.isFinite(frame.clientLeft) ? frame.clientLeft : 0;
			const borderTop = Number.isFinite(frame.clientTop) ? frame.clientTop : 0;
			let localX = curPoint.x - rect.left - borderLeft;
			let localY = curPoint.y - rect.top - borderTop;
			const cw = frame.clientWidth;
			const ch = frame.clientHeight;
			const rw = rect.width - borderLeft * 2;
			const rh = rect.height - borderTop * 2;
			if (cw > 0 && rw > 0 && Math.abs(cw - rw) > 0.5) {
				localX = localX * (cw / rw);
			}
			if (ch > 0 && rh > 0 && Math.abs(ch - rh) > 0.5) {
				localY = localY * (ch / rh);
			}
			curWin = childWin;
			curPoint = { x: localX, y: localY };
		}

		return { win: curWin, point: curPoint, target: lastTarget, blockedIframe: false };
	}

	public describeFrames(): IFramesSnapshot {
		let rootHasFocus = false;
		try {
			rootHasFocus = !this.rootWin.document.hidden && this.rootWin.document.hasFocus();
		}
		catch {
			rootHasFocus = false;
		}
		const frames: IFrameDescriptor[] = [];
		const queue: Window[] = [this.rootWin];
		const visited = new Set<Window>();

		while (queue.length > 0 && frames.length < MAX_SNAPSHOT_FRAMES) {
			const w = queue.shift()!;
			if (visited.has(w)) {
				continue;
			}
			visited.add(w);
			let doc: Document;
			try {
				doc = w.document;
			}
			catch {
				continue;
			}
			const els = collectElementsDeep(doc, 'iframe, frame, webview');
			for (const el of els) {
				if (frames.length >= MAX_SNAPSHOT_FRAMES) {
					break;
				}
				const tag = el.tagName?.toLowerCase() || 'unknown';
				const rect = safeRect(el);
				let src = '';
				try {
					src = ((el.getAttribute?.('src') || (el as unknown as { src?: string }).src || '') + '').slice(0, 160);
				}
				catch {
					src = '';
				}
				if (tag === 'webview') {
					frames.push({
						tag,
						id: el.id || '',
						cls: safeClassList(el),
						src,
						accessible: false,
						hooked: false,
						w: Math.round(rect.width),
						h: Math.round(rect.height),
						canvases: 0,
						note: 'webview',
					});
					continue;
				}
				const frame = el as HTMLIFrameElement;
				let childWin: Window | null = null;
				try {
					childWin = frame.contentWindow;
				}
				catch {
					childWin = null;
				}
				const own = isOwnExtensionFrame(frame, childWin, this.selfWin);
				const accessible = !own && isUsableWindow(childWin);
				let canvases = 0;
				let note: string | undefined;
				if (own) {
					note = 'own-extension';
				}
				else if (!accessible) {
					note = 'cross-origin';
				}
				else if (childWin) {
					try {
						canvases = collectElementsDeep(childWin.document, 'canvas').length;
						if (childWin.location?.href === 'about:blank' && !src) {
							note = 'about:blank';
						}
					}
					catch {
						// ignore
					}
					queue.push(childWin);
				}
				frames.push({
					tag,
					id: el.id || '',
					cls: safeClassList(el),
					src,
					accessible,
					hooked: !!(childWin && this.entries.has(childWin)),
					w: Math.round(rect.width),
					h: Math.round(rect.height),
					canvases,
					...(note ? { note } : {}),
				});
			}
		}

		return {
			attachedWindows: this.entries.size,
			rootHasFocus,
			anyFrameHasFocus: this.hasFocus(),
			frames,
		};
	}

	public dispose(): void {
		this.disposed = true;
		for (const [el, entry] of Array.from(this.frameElements.entries())) {
			try {
				el.removeEventListener('load', entry.loadHandler);
			}
			catch {
				// ignore
			}
		}
		this.frameElements.clear();
		for (const win of Array.from(this.entries.keys())) {
			this.untrackWindow(win);
		}
		this.addCallbacks.clear();
		this.removeCallbacks.clear();
	}
}
