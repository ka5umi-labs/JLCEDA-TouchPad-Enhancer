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
	/** 因不在画布、鼠标滚轮、手势关闭等原因放行的事件数 */
	passedThrough: number;
	/** 派发的拖动移动次数 */
	panMoves: number;
	/** 派发的缩放滚轮次数 */
	zoomEmits: number;
	dragging: boolean;
	lastDelta: { x: number; y: number; mode: number; ctrl: boolean } | null;
	lastTarget: string;
	lastTargetIsCanvas: boolean;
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

	private stats: IEngineStats = {
		attached: false,
		seenWheel: 0,
		handledPan: 0,
		handledZoom: 0,
		passedThrough: 0,
		panMoves: 0,
		zoomEmits: 0,
		dragging: false,
		lastDelta: null,
		lastTarget: '',
		lastTargetIsCanvas: false,
	};

	constructor(cfg: ITouchPadConfig, output: IGestureOutput, scheduler: IFrameScheduler) {
		this.cfg = cfg;
		this.parser = new GestureParser(cfg);
		this.output = output;
		this.scheduler = scheduler;
		this.applyTuning();
	}
	public updateConfig(cfg: ITouchPadConfig): void {
		this.cfg = cfg;
		this.parser.updateConfig(cfg);
		this.applyTuning();
	}

	private applyTuning(): void {
		this.pan.setOmega(smoothingToOmega(this.cfg.smoothing));
	}

	public getStats(): IEngineStats {
		return { ...this.stats, dragging: this.dragging };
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
		this.stopLoop();
		this.releaseDrag();
		this.pan.reset();
		this.zoomAcc = 0;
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

		const hit = findCanvas(e);
		this.stats.lastTarget = describe(e.target);
		this.stats.lastTargetIsCanvas = hit !== null;

		if (isFormControl(e.target) || (this.cfg.canvasOnly && !hit)) {
			this.stats.passedThrough++;
			return;
		}

		const now = this.now();
		const intent = this.parser.parse(e, now);
		if (intent.kind === 'passthrough') {
			this.stats.passedThrough++;
			return;
		}

		e.preventDefault();
		e.stopPropagation();

		this.pointer = { x: e.clientX, y: e.clientY };
		this.target = hit ? hit.el : e.target;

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

	private tick = (): void => {
		if (!this.looping) {
			return;
		}
		const now = this.now();
		const dtMs = this.lastFrame === 0 ? 16 : Math.min(now - this.lastFrame, this.cfg.maxFrameMs);
		this.lastFrame = now;
		const dt = Math.max(1, dtMs) / 1000;

		// ── 缩放 ──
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
/** 找到事件所在的编辑器画布；找不到返回 null */
function findCanvas(e: WheelEvent): ICanvasHit | null {
	const target = e.target as Element | null;
	if (!target || typeof target.closest !== 'function') {
		return null;
	}
	const direct = target.closest('canvas, svg');
	if (direct && isLargeEnough(direct)) {
		return { el: direct };
	}
	// 画布上方可能盖着一层透明的交互层：在附近几层祖先里找一块覆盖指针位置的大画布
	let node: Element | null = target;
	for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
		const list = node.querySelectorAll?.('canvas');
		if (!list) {
			continue;
		}
		for (const c of Array.from(list)) {
			const r = c.getBoundingClientRect();
			if (r.width >= MIN_CANVAS_SIZE && r.height >= MIN_CANVAS_SIZE
				&& e.clientX >= r.left && e.clientX <= r.left + r.width
				&& e.clientY >= r.top && e.clientY <= r.top + r.height) {
				return { el: c };
			}
		}
	}
	return null;
}

function isLargeEnough(el: Element): boolean {
	const r = el.getBoundingClientRect();
	return r.width >= MIN_CANVAS_SIZE && r.height >= MIN_CANVAS_SIZE;
}

function isFormControl(t: EventTarget | null): boolean {
	const el = t as Element | null;
	if (!el || typeof el.closest !== 'function') {
		return false;
	}
	return el.closest('input, textarea, select, [contenteditable="true"], [data-touchpad-passthrough]') !== null;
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
