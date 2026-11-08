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

import type { IGestureOutput, IPoint } from './core/engine';

/** 中键 */
const BUTTON = 1;
/** buttons 位掩码里中键是 4 */
const BUTTONS_HELD = 4;

export class SyntheticInput implements IGestureOutput {
	private win: Window;
	private el: Element | null = null;
	private x = 0;
	private y = 0;
	private dragging = false;

	constructor(win: Window) {
		this.win = win;
	}

	public get isDragging(): boolean {
		return this.dragging;
	}

	private init(extra: Record<string, unknown>): Record<string, unknown> {
		return {
			bubbles: true,
			cancelable: true,
			composed: true,
			view: this.win,
			clientX: this.x,
			clientY: this.y,
			screenX: this.x,
			screenY: this.y,
			...extra,
		};
	}

	/** 派发一对 pointer + mouse 事件 */
	private fire(pointerType: string, mouseType: string, button: number, buttons: number, extra: Record<string, unknown> = {}): void {
		const el = this.el;
		if (!el) {
			return;
		}
		const w = this.win as any;
		if (typeof w.PointerEvent === 'function') {
			el.dispatchEvent(new w.PointerEvent(pointerType, this.init({
				pointerId: 1,
				pointerType: 'mouse',
				isPrimary: true,
				button,
				buttons,
				...extra,
			})));
		}
		el.dispatchEvent(new w.MouseEvent(mouseType, this.init({
			button: mouseType === 'mousemove' ? 0 : button,
			buttons,
			...extra,
		})));
	}

	public panBy(dx: number, dy: number, at: IPoint, target: unknown): void {
		if (!this.dragging) {
			const el = target as Element | null;
			if (!el || typeof el.dispatchEvent !== 'function') {
				return;
			}
			this.el = el;
			this.x = at.x;
			this.y = at.y;
			this.fire('pointerdown', 'mousedown', BUTTON, BUTTONS_HELD);
			this.dragging = true;
		}
		this.x += dx;
		this.y += dy;
		this.fire('pointermove', 'mousemove', -1, BUTTONS_HELD, { movementX: dx, movementY: dy });
	}

	public endPan(): void {
		if (!this.dragging) {
			return;
		}
		this.fire('pointerup', 'mouseup', BUTTON, 0);
		this.dragging = false;
		this.el = null;
	}

	public zoom(wheelDeltaY: number, at: IPoint, target: unknown): void {
		const el = target as Element | null;
		if (!el || typeof el.dispatchEvent !== 'function') {
			return;
		}
		const w = this.win as any;
		el.dispatchEvent(new w.WheelEvent('wheel', {
			bubbles: true,
			cancelable: true,
			composed: true,
			view: this.win,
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
