/**
 * 合成输入：把引擎的平移/缩放变成 EDA 页面上的普通鼠标事件
 *
 * 诊断版 0.3.0 在 EDA 4.1.71 上验证过：
 * - 在画布上派发 pointer + mouse 的中键「按下 → 移动 → 松开」，画布会跟着平移
 * - 派发普通 wheel（无 Ctrl），EDA 按自己的滚轮逻辑缩放
 * 这里沿用当时验证过的事件参数，不调用任何 eda.* 接口。
 *
 * 合成事件的 isTrusted 为 false，引擎的 wheel 监听会忽略它们，不会自己拦截自己。
 */

import type { PanButtonMode } from './core/config';
import type { IGestureOutput, IPoint } from './core/engine';

export interface ISynthDiagnostics {
	panButton: PanButtonMode;
	lastTarget: string;
	lastTargetInChildFrame: boolean;
	lastPanPrevented: boolean | null;
	lastZoomPrevented: boolean | null;
}

function describeEl(el: Element | null): string {
	if (!el || typeof el.tagName !== 'string') {
		return '';
	}
	const id = el.id ? `#${el.id}` : '';
	const cls = typeof el.className === 'string' && el.className.trim()
		? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
		: '';
	return `${el.tagName.toLowerCase()}${id}${cls}`;
}

export class SyntheticInput implements IGestureOutput {
	private win: Window;
	private panButton: PanButtonMode;
	private el: Element | null = null;
	private x = 0;
	private y = 0;
	private dragging = false;
	private lastTarget = '';
	private lastTargetInChildFrame = false;
	private lastPanPrevented: boolean | null = null;
	private lastZoomPrevented: boolean | null = null;

	private suppressWin: any = null;
	private suppressTimer: number | undefined;
	private suppressActive = false;

	constructor(win: Window, panButton: PanButtonMode = 'middle') {
		this.win = win;
		this.panButton = panButton;
	}

	public get isDragging(): boolean {
		return this.dragging;
	}

	public setPanButton(button: PanButtonMode): void {
		if (button === this.panButton) {
			return;
		}
		this.endPan();
		this.panButton = button;
		if (button !== 'right') {
			this.clearContextSuppressor();
		}
	}

	public getDiagnostics(): ISynthDiagnostics {
		return {
			panButton: this.panButton,
			lastTarget: this.lastTarget,
			lastTargetInChildFrame: this.lastTargetInChildFrame,
			lastPanPrevented: this.lastPanPrevented,
			lastZoomPrevented: this.lastZoomPrevented,
		};
	}

	private buttonCode(): { button: number; buttons: number } {
		return this.panButton === 'right'
			? { button: 2, buttons: 2 }
			: { button: 1, buttons: 4 };
	}

	private resolveWin(el: Element): any {
		return el.ownerDocument?.defaultView ?? this.win;
	}

	private onContextMenu = (ev: Event): void => {
		if (!this.suppressActive) {
			return;
		}
		ev.preventDefault();
		ev.stopPropagation();
		ev.stopImmediatePropagation?.();
	};

	private onSuppressCancel = (ev: Event): void => {
		if (this.dragging) {
			return;
		}
		const type = ev.type;
		if (type === 'keydown') {
			this.clearContextSuppressor();
			return;
		}
		const btn = (ev as MouseEvent).button;
		if (typeof btn === 'number' && btn !== 2) {
			this.clearContextSuppressor();
		}
	};

	private armContextSuppressor(targetWin: any): void {
		if (this.panButton !== 'right' || !targetWin || typeof targetWin.addEventListener !== 'function') {
			return;
		}
		if (this.suppressWin && this.suppressWin !== targetWin) {
			this.clearContextSuppressor();
		}
		if (this.suppressTimer !== undefined && typeof targetWin.clearTimeout === 'function') {
			targetWin.clearTimeout(this.suppressTimer);
			this.suppressTimer = undefined;
		}
		if (!this.suppressWin) {
			this.suppressWin = targetWin;
			targetWin.addEventListener('contextmenu', this.onContextMenu, true);
			targetWin.addEventListener('pointerdown', this.onSuppressCancel, true);
			targetWin.addEventListener('mousedown', this.onSuppressCancel, true);
			targetWin.addEventListener('keydown', this.onSuppressCancel, true);
		}
		this.suppressActive = true;
	}

	private scheduleContextSuppressorRelease(): void {
		const w = this.suppressWin;
		if (!w) {
			return;
		}
		if (typeof w.setTimeout !== 'function') {
			this.clearContextSuppressor();
			return;
		}
		if (this.suppressTimer !== undefined && typeof w.clearTimeout === 'function') {
			w.clearTimeout(this.suppressTimer);
		}
		this.suppressTimer = w.setTimeout(() => {
			this.suppressTimer = undefined;
			this.clearContextSuppressor();
		}, 200);
	}

	private clearContextSuppressor(): void {
		const w = this.suppressWin;
		this.suppressActive = false;
		if (w && this.suppressTimer !== undefined && typeof w.clearTimeout === 'function') {
			w.clearTimeout(this.suppressTimer);
		}
		this.suppressTimer = undefined;
		if (w && typeof w.removeEventListener === 'function') {
			w.removeEventListener('contextmenu', this.onContextMenu, true);
			w.removeEventListener('pointerdown', this.onSuppressCancel, true);
			w.removeEventListener('mousedown', this.onSuppressCancel, true);
			w.removeEventListener('keydown', this.onSuppressCancel, true);
		}
		this.suppressWin = null;
	}

	private init(targetWin: Window, extra: Record<string, unknown>): Record<string, unknown> {
		return {
			bubbles: true,
			cancelable: true,
			composed: true,
			view: targetWin,
			clientX: this.x,
			clientY: this.y,
			screenX: this.x,
			screenY: this.y,
			...extra,
		};
	}

	/** 派发一对 pointer + mouse 事件 */
	private fire(pointerType: string, mouseType: string, button: number, buttons: number, extra: Record<string, unknown> = {}): boolean {
		const el = this.el;
		if (!el || el.isConnected === false) {
			return false;
		}
		const w = this.resolveWin(el);
		this.lastTarget = describeEl(el);
		this.lastTargetInChildFrame = w !== this.win;

		const base = this.init(w, { button, buttons, ...extra });
		let Mouse = w.MouseEvent;
		let prevented = false;
		if (typeof w.PointerEvent === 'function') {
			const pointerParams = {
				...base,
				pointerId: 1,
				pointerType: 'mouse',
				isPrimary: true,
			};
			if (!el.dispatchEvent(new w.PointerEvent(pointerType, pointerParams))) {
				prevented = true;
			}
			// The schematic editor listens to "mousemove" and reads clientX/Y.
			// Blink floors those getters on MouseEvent. PointerEvent is a
			// MouseEvent subclass with fractional coordinates for move events.
			if (mouseType === 'mousemove' && (!Number.isInteger(this.x) || !Number.isInteger(this.y))) {
				Mouse = w.PointerEvent;
			}
		}
		const mouseParams: Record<string, unknown> = {
			...base,
			button: mouseType === 'mousemove' ? 0 : button,
		};
		if (Mouse === w.PointerEvent) {
			mouseParams.pointerId = 1;
			mouseParams.pointerType = 'mouse';
			mouseParams.isPrimary = true;
		}
		if (!el.dispatchEvent(new Mouse(mouseType, mouseParams))) {
			prevented = true;
		}
		return prevented;
	}

	public panBy(dx: number, dy: number, at: IPoint, target: unknown): void {
		const { button, buttons } = this.buttonCode();
		if (this.dragging && this.el && this.el.isConnected === false) {
			this.endPan();
			return;
		}
		if (!this.dragging) {
			const el = target as Element | null;
			if (!el || typeof el.dispatchEvent !== 'function' || el.isConnected === false) {
				return;
			}
			this.el = el;
			this.x = at.x;
			this.y = at.y;
			const targetWin = this.resolveWin(el);
			if (this.panButton === 'right') {
				this.armContextSuppressor(targetWin);
			}
			else {
				this.clearContextSuppressor();
			}
			this.lastPanPrevented = this.fire('pointerdown', 'mousedown', button, buttons);
			this.dragging = true;
		}
		const previousX = this.x, previousY = this.y;
		this.x += dx;
		this.y += dy;
		// Keep absolute coordinates fractional. Chromium's movementX/Y fields
		// are integers, so derive them from positions to retain tiny deltas.
		const movePrevented = this.fire('pointermove', 'mousemove', -1, buttons, {
			movementX: Math.floor(this.x) - Math.floor(previousX),
			movementY: Math.floor(this.y) - Math.floor(previousY),
		});
		if (movePrevented) {
			this.lastPanPrevented = true;
		}
	}

	public endPan(): void {
		if (!this.dragging) {
			return;
		}
		const { button } = this.buttonCode();
		if (this.el && this.el.isConnected !== false) {
			this.fire('pointerup', 'mouseup', button, 0);
		}
		this.dragging = false;
		this.el = null;
		if (this.panButton === 'right') {
			this.scheduleContextSuppressorRelease();
		}
	}

	public zoom(wheelDeltaY: number, at: IPoint, target: unknown): void {
		const el = target as Element | null;
		if (!el || typeof el.dispatchEvent !== 'function' || el.isConnected === false) {
			return;
		}
		const w = this.resolveWin(el);
		this.lastTarget = describeEl(el);
		this.lastTargetInChildFrame = w !== this.win;
		this.lastZoomPrevented = !el.dispatchEvent(new w.WheelEvent('wheel', {
			bubbles: true,
			cancelable: true,
			composed: true,
			view: w,
			clientX: at.x,
			clientY: at.y,
			screenX: at.x,
			screenY: at.y,
			deltaX: 0,
			deltaY: wheelDeltaY,
			deltaMode: 0,
			ctrlKey: false,
		}));
	}
}
