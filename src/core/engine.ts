/**
 * 引擎：拦截触控板 wheel → 解析手势 → 转成 EDA 原生支持的鼠标操作
 *
 * 真机验证（EDA 4.1.71）：
 * - 视口接口 dmt_EditorControl.zoomTo() 在这个版本里会在 EDA 内部抛错，
 *   并可能把画布弄到连鼠标都不响应，所以完全不调用视口接口。
 * - 在画布上派发合成的中键拖动，EDA 会正常平移；派发合成的普通 wheel，EDA 会正常缩放。
 *
 * 所以：双指滑动 → 弹簧平滑 → 逐帧的中键拖动（像素级、连续）；
 *       捏合（ctrlKey wheel，EDA 会把它当成 Ctrl+滚轮去上下平移）→ 普通 wheel（EDA 的缩放）。
 * 具体怎么派发事件由 IGestureOutput 决定（见 src/synth.ts），引擎本身不碰 DOM 事件构造。
 */

import type { ITouchPadConfig } from './config';
import { GestureParser } from './gesture';
import { Smoother2D, smoothingToOmega } from './smoothing';

export interface IListenerHost<H> {
	add: (type: string, listener: (ev: any) => void, options: { capture: boolean; passive: boolean }) => H | undefined;
	remove: (handle: H) => void;
}

export interface IFrameScheduler {
	/** 下一帧调用一次 cb（再次调用会替换上一次） */
	request: (cb: () => void) => void;
	cancel: () => void;
	/** 当前时间（毫秒）；不提供时用 Date.now() */
	now?: () => number;
}

export interface IPoint {
	x: number;
	y: number;
}

/** 手势的输出端：把平移、缩放变成宿主能理解的输入 */
export interface IGestureOutput {
	/** 内容移动 (dx, dy) 个屏幕像素；未在拖动时先在 at 处按下 */
	panBy: (dx: number, dy: number, at: IPoint, target: unknown) => void;
	/** 松开拖动（没在拖动时什么也不做） */
	endPan: () => void;
	/** 在 at 处派发一次普通滚轮，deltaY < 0 表示放大 */
	zoom: (wheelDeltaY: number, at: IPoint, target: unknown) => void;
}

export interface IEngineStats {
	attached: boolean;
	/** 主窗口收到的触控板/鼠标 wheel 总数（不含自己派发的） */
	seenWheel: number;
	handledPan: number;
	handledZoom: number;
	rawMoves: number;
	duplicateWheels: number;
	/** 因不在画布、鼠标滚轮、手势关闭等原因放行的事件数 */
	passedThrough: number;
	passNotCanvas: number;
	passFormControl: number;
	passMouseWheel: number;
	passDisabled: number;
	rawBeginCount: number;
	rawRejectedIframe: number;
	rawRejectedNotCanvas: number;
	rawRejectedForm: number;
	interruptCount: number;
	lastInterruptType: string;
	/** 派发的拖动移动次数 */
	panMoves: number;
	/** 派发的缩放滚轮次数 */
	zoomEmits: number;
	dragging: boolean;
	lastDelta: { x: number; y: number; mode: number; ctrl: boolean } | null;
	lastTarget: string;
	lastTargetIsCanvas: boolean;
	lastCanvas: string;
	lastCanvasVia: string;
	lastStack: string[];
}

/** 平移输入停止这么久、且平滑器静止后，松开拖动 */
export const PAN_END_GAP_MS = 120;
/**
 * 缩放：每帧把累计的对数缩放量换成一次普通滚轮，deltaY = -zoomLog × 100。
 * 手势层已经乘过灵敏度；捏合 deltaY 原样传回（只去掉 Ctrl），由 EDA 自己的滚轮缩放处理。
 */
export const ZOOM_DELTA_PER_LOG = 100;
/** 分档缩放：累计的对数缩放量每到这个值发一次滚轮 */
export const ZOOM_STEP_LOG = 0.25;
/** 分档缩放时每次派发的 deltaY，与鼠标滚一格相同 */
export const ZOOM_STEP_DELTA = 100;

const MIN_CANVAS_SIZE = 200;

interface ICanvasHit {
	el: Element;
	dispatchTarget: Element;
	via: string;
}

function emptyStats(attached = false): IEngineStats {
	return {
		attached,
		seenWheel: 0,
		handledPan: 0,
		handledZoom: 0,
		rawMoves: 0,
		duplicateWheels: 0,
		passedThrough: 0,
		passNotCanvas: 0,
		passFormControl: 0,
		passMouseWheel: 0,
		passDisabled: 0,
		rawBeginCount: 0,
		rawRejectedIframe: 0,
		rawRejectedNotCanvas: 0,
		rawRejectedForm: 0,
		interruptCount: 0,
		lastInterruptType: '',
		panMoves: 0,
		zoomEmits: 0,
		dragging: false,
		lastDelta: null,
		lastTarget: '',
		lastTargetIsCanvas: false,
		lastCanvas: '',
		lastCanvasVia: '',
		lastStack: [],
	};
}

export class TouchPadEngine<H = unknown> {
	private cfg: ITouchPadConfig;
	private parser: GestureParser;
	private pan = new Smoother2D();
	private output: IGestureOutput;
	private scheduler: IFrameScheduler;

	private host: IListenerHost<H> | null = null;
	private handle: H | null = null;

	private looping = false;
	private lastFrame = 0;
	private lastPanAt = 0;

	/** 本次拖动里平滑器累计的浮点位移，以及已经派发出去的整数位移 */
	private total = { x: 0, y: 0 };
	private emitted = { x: 0, y: 0 };
	private dragging = false;

	private pointer: IPoint = { x: 0, y: 0 };
	private target: unknown = null;
	private zoomAcc = 0;
	private raw: 'idle' | 'waiting' | 'owned' | 'stale' = 'idle';
	private rawAt = -Infinity;
	private rawStart = -Infinity;
	private rawKind: 'pan' | 'zoom' = 'pan';
	private pendingRawX = 0;
	private pendingRawY = 0;
	private rawTailUntil = -Infinity;
	private rawTailLimit = -Infinity;

	private stats: IEngineStats = emptyStats();

	constructor(cfg: ITouchPadConfig, output: IGestureOutput, scheduler: IFrameScheduler) {
		this.cfg = cfg;
		this.parser = new GestureParser(cfg);
		this.output = output;
		this.scheduler = scheduler;
		this.applyTuning();
	}
	public updateConfig(cfg: ITouchPadConfig): void {
		this.cancelRaw();
		this.cfg = cfg;
		this.parser.updateConfig(cfg);
		this.applyTuning();
	}

	private applyTuning(): void {
		this.pan.setOmega(smoothingToOmega(this.cfg.smoothing));
	}

	public getStats(): IEngineStats {
		return { ...this.stats, dragging: this.dragging, lastStack: [...this.stats.lastStack] };
	}

	public resetStats(): void {
		this.stats = emptyStats(this.stats.attached);
	}

	public recordInterrupt(type: string): void {
		this.stats.interruptCount++;
		this.stats.lastInterruptType = type;
		this.interrupt();
	}

	public attach(host: IListenerHost<H>): boolean {
		this.detach();
		let handle: H | undefined;
		try {
			handle = host.add('wheel', this.onWheel, { capture: true, passive: false });
		}
		catch {
			handle = undefined;
		}
		if (handle === undefined || handle === null) {
			return false;
		}
		this.host = host;
		this.handle = handle;
		this.stats.attached = true;
		return true;
	}

	public detach(): void {
		if (this.host && this.handle !== null) {
			try {
				this.host.remove(this.handle);
			}
			catch {
				// 宿主卸载时会自动清理
			}
		}
		this.host = null;
		this.handle = null;
		this.stats.attached = false;
		this.interrupt();
		this.parser.resetSequence();
	}

	/** 立即结束当前的平移/缩放并松开拖动（用户按下真实鼠标、切换窗口时调用） */
	public interrupt(): void {
		this.raw = 'idle';
		this.rawTailUntil = -Infinity;
		this.rawTailLimit = -Infinity;
		this.stopLoop();
		this.releaseDrag();
		this.pan.reset();
		this.zoomAcc = 0;
		this.pendingRawX = this.pendingRawY = 0;
	}

	/** Latch the real cursor target once. A wheel can supply it if the cursor
	 * hasn't moved since the extension opened. Synthetic drag coordinates drift. */
	public beginRaw(at: IPoint | null, target: EventTarget | null): void {
		if (!this.stats.attached || !this.cfg.enabled) return;
		this.stats.rawBeginCount++;
		this.raw = 'waiting';
		this.rawTailUntil = -Infinity;
		this.rawStart = this.rawAt = this.now();
		this.pendingRawX = this.pendingRawY = 0;
		if (at && target) this.claimRaw(at, target);
	}

	private recordTargetStats(eventTarget: EventTarget | null, hit: ICanvasHit | null, stack: Element[]): void {
		this.stats.lastTarget = describe(eventTarget);
		this.stats.lastTargetIsCanvas = hit !== null;
		this.stats.lastCanvas = hit ? describe(hit.el) : '';
		this.stats.lastCanvasVia = hit ? hit.via : 'none';
		this.stats.lastStack = stack.slice(0, 5).map(describe);
	}

	private claimRaw(at: IPoint, target: EventTarget): void {
		const { hit, stack } = resolveCanvas(at, target);
		this.recordTargetStats(target, hit, stack);
		if (isFormControl(target)) {
			this.stats.rawRejectedForm++;
			this.raw = 'idle';
			return;
		}
		if (isIframeElement(target)) {
			this.stats.rawRejectedIframe++;
			this.raw = 'idle';
			return;
		}
		if (this.cfg.canvasOnly && !hit) {
			this.stats.rawRejectedNotCanvas++;
			this.raw = 'idle';
			return;
		}
		const bufferedX = this.pendingRawX, bufferedY = this.pendingRawY;
		this.interrupt();
		this.parser.resetSequence();
		this.raw = 'owned';
		this.rawAt = this.now();
		this.pointer = at;
		this.target = hit ? hit.dispatchTarget : target;
		if ((bufferedX || bufferedY) && this.rawAt - this.rawStart < PAN_END_GAP_MS) {
			this.rawMotion(this.rawKind, bufferedX, bufferedY);
		}
	}

	public rawMotion(kind: 'pan' | 'zoom', x: number, y: number): void {
		if (this.raw === 'idle') return;
		this.rawAt = this.now();
		if (this.raw === 'stale') {
			this.interrupt();
			this.parser.resetSequence();
			this.raw = 'owned';
		}
		if (this.raw === 'waiting') {
			if (this.rawKind !== kind) this.pendingRawX = this.pendingRawY = 0;
			this.rawKind = kind;
			this.pendingRawX += x;
			this.pendingRawY += y;
			return;
		}
		if (kind === 'pan' ? !this.cfg.panEnabled : !this.cfg.zoomEnabled) return;
		if (this.rawKind !== kind) {
			this.flushRawFrame();
			this.releaseDrag();
			this.zoomAcc = 0;
		}
		this.rawKind = kind;
		this.pendingRawX += x;
		this.pendingRawY += y;
		if (kind === 'pan') this.stats.handledPan++;
		else this.stats.handledZoom++;
		this.stats.rawMoves++;
		this.ensureLoop();
	}

	/** HID deltas already describe contact travel. Draw the latest measured
	 * position at paint time without adding a wheel spring or rounding it. */
	private flushRawFrame(): void {
		const x = this.pendingRawX, y = this.pendingRawY;
		this.pendingRawX = this.pendingRawY = 0;
		if (!x && !y) return;
		if (this.rawKind === 'zoom') {
			this.zoomAcc += x * this.cfg.zoomSensitivity * (this.cfg.zoomDirection === 'natural' ? 1 : -1);
			this.flushZoom();
			return;
		}
		const gain = this.cfg.panSensitivity * (this.cfg.panDirection === 'natural' ? 1 : -1);
		this.output.panBy(x * gain * (this.cfg.panInvertX ? -1 : 1), y * gain * (this.cfg.panInvertY ? -1 : 1),
			this.pointer, this.target);
		this.dragging = true;
		this.stats.panMoves++;
	}

	public endRaw(): void {
		if (this.raw === 'owned') {
			this.stopLoop();
			this.flushRawFrame();
			this.releaseDrag();
			this.zoomAcc = 0;
			// Windows may keep emitting inertial wheels after lift. Extend the quiet
			// gap on each duplicate, with an absolute deadline if reports disappear.
			this.rawTailLimit = this.now() + 2000;
			this.rawTailUntil = this.now() + GestureParser.SEQUENCE_GAP_MS;
		}
		this.raw = 'idle';
	}

	public cancelRaw(): void {
		if (this.raw !== 'idle' || this.rawTailUntil !== -Infinity) this.interrupt();
	}

	private releaseDrag(): void {
		if (this.dragging) {
			this.dragging = false;
			try {
				this.output.endPan();
			}
			catch {
				// ignore
			}
		}
		this.total = { x: 0, y: 0 };
		this.emitted = { x: 0, y: 0 };
	}
	private onWheel = (ev: any): void => {
		const e = ev as WheelEvent;
		if (!this.stats.attached || !this.cfg.enabled || !e || typeof e.preventDefault !== 'function') {
			return;
		}
		// 自己派发的合成事件（isTrusted = false）直接放行，交给 EDA
		if (e.isTrusted === false) {
			return;
		}
		this.stats.seenWheel++;
		this.stats.lastDelta = { x: e.deltaX, y: e.deltaY, mode: e.deltaMode, ctrl: e.ctrlKey };

		const at = { x: e.clientX, y: e.clientY };
		const eventTarget = resolveEventTarget(e);
		const { hit, stack } = resolveCanvas(at, eventTarget);
		this.recordTargetStats(eventTarget, hit, stack);

		if (isFormControl(eventTarget)) {
			this.cancelRaw();
			this.stats.passedThrough++;
			this.stats.passFormControl++;
			return;
		}
		if (this.cfg.canvasOnly && !hit) {
			this.cancelRaw();
			this.stats.passedThrough++;
			this.stats.passNotCanvas++;
			return;
		}

		const now = this.now();
		if ((this.raw === 'owned' || this.raw === 'waiting') && now - this.rawAt > 350) {
			this.interrupt();
			// A resting finger pair can also go silent. Let the next real motion
			// reclaim this target even if the device never sent another begin.
			this.raw = 'stale';
			this.pointer = at;
			this.target = hit ? hit.dispatchTarget : eventTarget;
		}
		if (this.raw === 'waiting' && eventTarget) this.claimRaw(at, eventTarget);
		if (this.raw === 'owned' || now < this.rawTailUntil) {
			// A fast touchpad stream also produces integral pixel deltas. While
			// correlated with raw contacts, reserve only conventional wheel ticks.
			const dy = Math.abs(e.deltaY);
			const detent = e.deltaMode !== 0 || (e.deltaX === 0 && dy > 0 && (dy % 100 === 0 || dy % 120 === 0));
			if (detent) {
				if (this.cfg.mouseWheelPassthrough) {
					this.stats.passedThrough++;
					this.stats.passMouseWheel++;
					return;
				}
				this.cancelRaw();
			}
			else if (e.ctrlKey ? this.cfg.zoomEnabled : this.cfg.panEnabled) {
				if (this.raw === 'idle') this.rawTailUntil = Math.min(this.rawTailLimit, now + GestureParser.SEQUENCE_GAP_MS);
				e.preventDefault();
				e.stopPropagation();
				e.stopImmediatePropagation?.();
				this.stats.duplicateWheels++;
				return;
			}
		}
		const intent = this.parser.parse(e, now);
		if (intent.kind === 'passthrough') {
			this.stats.passedThrough++;
			if (this.cfg.mouseWheelPassthrough && this.parser.isMouseSequence) {
				this.stats.passMouseWheel++;
			}
			else {
				this.stats.passDisabled++;
			}
			return;
		}

		e.preventDefault();
		e.stopPropagation();
		e.stopImmediatePropagation?.();

		this.rawTailUntil = -Infinity;
		this.pointer = at;
		this.target = hit ? hit.dispatchTarget : eventTarget;

		if (intent.kind === 'pan') {
			this.stats.handledPan++;
			this.lastPanAt = now;
			this.pan.add(intent.panX, intent.panY);
		}
		else {
			this.stats.handledZoom++;
			// 缩放前先结束正在进行的拖动，避免两种操作叠在一起
			if (this.dragging) {
				this.pan.reset();
				this.releaseDrag();
			}
			this.zoomAcc += intent.zoomLog;
		}
		this.ensureLoop();
	};

	private now(): number {
		return this.scheduler.now?.() ?? Date.now();
	}

	private ensureLoop(): void {
		if (this.looping) {
			return;
		}
		this.looping = true;
		this.lastFrame = 0;
		this.scheduler.request(this.tick);
	}

	private stopLoop(): void {
		this.looping = false;
		this.scheduler.cancel();
	}

	private flushZoom(): void {
		if (this.cfg.zoomMode === 'stepped') {
			// 分档：累计到一档才发一次「鼠标滚一格」，余量留给下一帧
			while (Math.abs(this.zoomAcc) >= ZOOM_STEP_LOG) {
				const sign = Math.sign(this.zoomAcc);
				this.output.zoom(-sign * ZOOM_STEP_DELTA, this.pointer, this.target);
				this.zoomAcc -= sign * ZOOM_STEP_LOG;
				this.stats.zoomEmits++;
			}
		}
		else if (this.zoomAcc !== 0) {
			// 连续：本帧累计的量合并成一次滚轮，deltaY 与捏合的原始量成正比
			const deltaY = -this.zoomAcc * ZOOM_DELTA_PER_LOG;
			this.zoomAcc = 0;
			if (Math.abs(deltaY) >= 0.01) {
				this.output.zoom(deltaY, this.pointer, this.target);
				this.stats.zoomEmits++;
			}
		}
	}

	private tick = (): void => {
		if (!this.looping) return;
		if (this.raw === 'owned') {
			this.looping = false;
			this.flushRawFrame();
			return;
		}
		const now = this.now();
		const dtMs = this.lastFrame === 0 ? 16 : Math.min(now - this.lastFrame, this.cfg.maxFrameMs);
		this.lastFrame = now;
		const dt = Math.max(1, dtMs) / 1000;
		this.flushZoom();
		const zoomPending = this.cfg.zoomMode !== 'stepped' && this.zoomAcc !== 0;

		// ── 平移：平滑后的浮点位移累加，取整后按差值派发拖动 ──
		const panIdle = this.pan.isIdle(0.05);
		if (!panIdle) {
			const { dx, dy } = this.pan.step(dt);
			this.total.x += dx;
			this.total.y += dy;
			const ix = Math.round(this.total.x) - this.emitted.x;
			const iy = Math.round(this.total.y) - this.emitted.y;
			if (ix !== 0 || iy !== 0) {
				this.output.panBy(ix, iy, this.pointer, this.target);
				this.dragging = true;
				this.emitted.x += ix;
				this.emitted.y += iy;
				this.stats.panMoves++;
			}
		}
		else if (this.dragging && now - this.lastPanAt > PAN_END_GAP_MS) {
			this.pan.reset();
			this.releaseDrag();
		}

		if (panIdle && !this.dragging && !zoomPending) {
			this.pan.reset();
			this.looping = false;
			return;
		}
		this.scheduler.request(this.tick);
	};
}
const POPUP_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], [role="tree"]';

function resolveEventTarget(ev: Event): EventTarget | null {
	if (typeof ev.composedPath === 'function') {
		const path = ev.composedPath();
		if (Array.isArray(path)) {
			for (const item of path) {
				if (item && typeof (item as Element).tagName === 'string') {
					return item;
				}
			}
		}
	}
	return ev.target;
}

function closestDeep(start: Element | null, selector: string): Element | null {
	let cur: Element | null = start;
	while (cur) {
		if (typeof cur.closest === 'function') {
			const found = cur.closest(selector);
			if (found) {
				return found;
			}
		}
		const root = typeof cur.getRootNode === 'function' ? cur.getRootNode() : null;
		if (root && root !== cur && 'host' in root && root.host && typeof (root.host as Element).tagName === 'string') {
			cur = root.host as Element;
		}
		else {
			return null;
		}
	}
	return null;
}

function deepElementsFromPoint(doc: Document | null | undefined, at: IPoint): Element[] {
	if (!doc || typeof doc.elementsFromPoint !== 'function') {
		return [];
	}
	const out: Element[] = [];
	const seen = new Set<Element>();
	const visitedRoots = new Set<Document | ShadowRoot>();
	const visit = (root: Document | ShadowRoot): void => {
		if (visitedRoots.has(root) || typeof root.elementsFromPoint !== 'function') {
			return;
		}
		visitedRoots.add(root);
		const list = root.elementsFromPoint(at.x, at.y);
		if (!Array.isArray(list)) {
			return;
		}
		const isShadow = root !== doc;
		const host = isShadow ? (root as ShadowRoot).host : null;
		const hasContains = isShadow && typeof (root as ShadowRoot).contains === 'function';
		for (const el of list) {
			if (!el) {
				continue;
			}
			if (isShadow) {
				if (el === host) {
					break;
				}
				if (hasContains && !(root as ShadowRoot).contains(el)) {
					continue;
				}
			}
			if (seen.has(el)) {
				continue;
			}
			const sr = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
			if (sr && typeof sr.elementsFromPoint === 'function') {
				visit(sr);
			}
			if (!seen.has(el)) {
				seen.add(el);
				out.push(el);
			}
		}
	};
	visit(doc);
	return out;
}

function stepParentOrHost(el: Element): Element | null {
	if (el.parentElement) {
		return el.parentElement;
	}
	const root: Node | null = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
	if (root && root !== el && 'host' in root) {
		const host = (root as ShadowRoot).host;
		return host && typeof host.tagName === 'string' ? host : null;
	}
	return null;
}

function containsDeep(ancestor: Element, desc: Element): boolean {
	let cur: Element | null = desc;
	for (let i = 0; cur && i < 64; i++) {
		if (cur === ancestor) {
			return true;
		}
		cur = stepParentOrHost(cur);
	}
	return false;
}

function isScrollablePanel(el: Element): boolean {
	const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
	if (tag === 'html' || tag === 'body') {
		return false;
	}
	const win = el.ownerDocument?.defaultView;
	if (!win || typeof win.getComputedStyle !== 'function') {
		return false;
	}
	const style = win.getComputedStyle(el);
	if (!style) {
		return false;
	}
	const canY = (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
		&& el.scrollHeight > el.clientHeight + 2;
	const canX = (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
		&& el.scrollWidth > el.clientWidth + 2;
	return canY || canX;
}

function isBlockingElement(el: Element, stack: Element[], idx: number): boolean {
	const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
	if (tag === 'iframe' || tag === 'frame' || tag === 'webview') {
		return true;
	}
	if (isFormControl(el)) {
		return true;
	}
	const popup = closestDeep(el, POPUP_SELECTOR);
	if (popup) {
		let wrapsLowerCanvas = false;
		for (let j = idx + 1; j < stack.length; j++) {
			const lower = stack[j];
			const lt = typeof lower.tagName === 'string' ? lower.tagName.toLowerCase() : '';
			if ((lt === 'canvas' || lt === 'svg') && isLargeEnough(lower) && containsDeep(popup, lower)) {
				wrapsLowerCanvas = true;
				break;
			}
		}
		if (!wrapsLowerCanvas) {
			return true;
		}
	}
	return isScrollablePanel(el);
}

function coversPoint(el: Element, at: IPoint): boolean {
	if (typeof el.getBoundingClientRect !== 'function') {
		return false;
	}
	const r = el.getBoundingClientRect();
	return r.width >= MIN_CANVAS_SIZE && r.height >= MIN_CANVAS_SIZE
		&& at.x >= r.left && at.x <= r.left + r.width
		&& at.y >= r.top && at.y <= r.top + r.height;
}

function resolveCanvas(at: IPoint, eventTarget: EventTarget | null): { hit: ICanvasHit | null; stack: Element[] } {
	const target = eventTarget as Element | null;
	if (!target || typeof target.closest !== 'function') {
		return { hit: null, stack: [] };
	}
	const stack = deepElementsFromPoint(target.ownerDocument, at);
	return { hit: findCanvas(at, target, stack), stack };
}

/** 找到事件所在的编辑器画布；找不到返回 null */
function findCanvas(at: IPoint, eventTarget: EventTarget | null, stackArg?: Element[]): ICanvasHit | null {
	const target = eventTarget as Element | null;
	if (!target || typeof target.closest !== 'function') {
		return null;
	}
	const stack = stackArg ?? deepElementsFromPoint(target.ownerDocument, at);
	const direct = closestDeep(target, 'canvas, svg');
	if (direct && isLargeEnough(direct)) {
		const directTag = typeof direct.tagName === 'string' ? direct.tagName.toLowerCase() : '';
		if (directTag === 'svg' && stack.length > 0) {
			const idx = stack.indexOf(direct);
			const startIdx = idx >= 0 ? idx + 1 : 0;
			for (let i = startIdx; i < stack.length; i++) {
				const below = stack[i];
				const belowTag = typeof below.tagName === 'string' ? below.tagName.toLowerCase() : '';
				if (belowTag === 'canvas' && coversPoint(below, at)) {
					return {
						el: below,
						dispatchTarget: typeof target.dispatchEvent === 'function' ? target : direct,
						via: 'svg-over-canvas',
					};
				}
				if (isBlockingElement(below, stack, i)) {
					break;
				}
			}
		}
		return { el: direct, dispatchTarget: direct, via: 'direct' };
	}

	if (stack.length > 0) {
		for (let i = 0; i < stack.length; i++) {
			const el = stack[i];
			const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
			if ((tag === 'canvas' || tag === 'svg') && coversPoint(el, at)) {
				return {
					el,
					dispatchTarget: typeof target.dispatchEvent === 'function' ? target : el,
					via: 'stack',
				};
			}
			if (isBlockingElement(el, stack, i)) {
				return null;
			}
		}
		return null;
	}

	// 画布上方可能盖着一层透明的交互层：在附近祖先里找一块覆盖指针位置的大画布（无 elementsFromPoint 时的回退）
	let node: Element | null = target;
	for (let depth = 0; node && depth < 10; depth++) {
		const lists = [
			node.querySelectorAll?.('canvas, svg'),
			(node as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot?.querySelectorAll?.('canvas, svg'),
		];
		for (const list of lists) {
			if (!list) {
				continue;
			}
			for (const c of Array.from(list)) {
				if (coversPoint(c, at)) {
					return {
						el: c,
						dispatchTarget: typeof target.dispatchEvent === 'function' ? target : c,
						via: 'ancestor',
					};
				}
			}
		}
		node = stepParentOrHost(node);
	}
	return null;
}

function isLargeEnough(el: Element): boolean {
	if (typeof el.getBoundingClientRect !== 'function') {
		return false;
	}
	const r = el.getBoundingClientRect();
	return r.width >= MIN_CANVAS_SIZE && r.height >= MIN_CANVAS_SIZE;
}

function isFormControl(t: EventTarget | null): boolean {
	const el = t as Element | null;
	if (!el || typeof el.closest !== 'function') {
		return false;
	}
	return closestDeep(el, 'input, textarea, select, [contenteditable="true"], [data-touchpad-passthrough]') !== null;
}

function isIframeElement(t: EventTarget | null): boolean {
	const el = t as Element | null;
	if (!el) {
		return false;
	}
	const tag = typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
	if (tag === 'iframe' || tag === 'frame' || tag === 'webview') {
		return true;
	}
	return closestDeep(el, 'iframe, frame, webview') !== null;
}

function describe(t: EventTarget | null): string {
	const el = t as Element | null;
	if (!el || typeof el.tagName !== 'string') {
		return '(无)';
	}
	const id = el.id ? `#${el.id}` : '';
	const cls = typeof el.className === 'string' && el.className.trim()
		? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
		: '';
	return `${el.tagName.toLowerCase()}${id}${cls}`;
}
