/**
 * 手势识别
 *
 * Chromium 把触控板手势合成为 wheel 事件：
 * - 双指平移 → wheel，ctrlKey = false，deltaX/deltaY 通常是像素级、常带小数
 * - 捏合缩放 → wheel，ctrlKey = true，deltaY 很小（个位数）
 *
 * delta 的符号约定：deltaY > 0 表示"向下滚动"，即内容应向上移动。
 * 系统里的"自然滚动"等设置已经反映在 delta 符号里，所以默认方向直接跟随 delta。
 */

import type { ITouchPadConfig } from './config';

export interface IGestureIntent {
	/** passthrough = 不接管，交还 EDA 原生处理 */
	kind: 'pan' | 'zoom' | 'passthrough';
	/** 内容位移（屏幕像素，正 = 内容向右/向下） */
	panX: number;
	panY: number;
	/** 缩放指数（对数空间），> 0 放大 */
	zoomLog: number;
	/** 本事件是否开启了一个新的手势序列 */
	newSequence: boolean;
}

/** deltaMode 为行或页时的换算尺寸（主进程拿不到 window，用固定值） */
const LINE_PX = 16;
const PAGE_PX = 800;

export function normalizeWheelDelta(ev: WheelEvent): { dx: number; dy: number } {
	let { deltaX: dx, deltaY: dy } = ev;
	if (ev.deltaMode === 1) {
		dx *= LINE_PX;
		dy *= LINE_PX;
	}
	else if (ev.deltaMode === 2) {
		dx *= PAGE_PX;
		dy *= PAGE_PX;
	}
	return { dx, dy };
}

/**
 * 粗略判断事件是否来自鼠标滚轮
 *
 * Windows 上鼠标滚轮一格通常是 deltaMode=1，或像素模式下 |deltaY| ≥ 50 的整数且没有横向分量；
 * 精密触控板的 delta 一般较小或带小数。这是启发式判断，诊断面板可以看到你设备的实际数值。
 */
export function looksLikeMouseWheel(ev: WheelEvent): boolean {
	if (ev.deltaMode === 1 || ev.deltaMode === 2) {
		return true;
	}
	const dy = Math.abs(ev.deltaY);
	return ev.deltaX === 0 && dy >= 50 && Number.isInteger(dy);
}

export class GestureParser {
	private cfg: ITouchPadConfig;
	private lockedAxis: 'x' | 'y' | null = null;
	private accumX = 0;
	private accumY = 0;
	private lastTime = -Infinity;
	/** 当前序列是否被判定为鼠标滚轮（在序列第一个事件时判定，序列内不再改判） */
	private sequenceIsMouse = false;

	/** 两个事件间隔超过这个值就算新的手势序列 */
	public static readonly SEQUENCE_GAP_MS = 220;

	constructor(cfg: ITouchPadConfig) {
		this.cfg = cfg;
	}

	public updateConfig(cfg: ITouchPadConfig): void {
		this.cfg = cfg;
	}

	public resetSequence(): void {
		this.lockedAxis = null;
		this.accumX = 0;
		this.accumY = 0;
		this.lastTime = -Infinity;
	}

	/** @returns 手势意图；kind 为 passthrough 时事件应放行给 EDA */
	public parse(ev: WheelEvent, now: number): IGestureIntent {
		const newSequence = now - this.lastTime > GestureParser.SEQUENCE_GAP_MS;
		if (newSequence) {
			this.lockedAxis = null;
			this.accumX = 0;
			this.accumY = 0;
			this.sequenceIsMouse = looksLikeMouseWheel(ev);
		}
		this.lastTime = now;

		const pass: IGestureIntent = { kind: 'passthrough', panX: 0, panY: 0, zoomLog: 0, newSequence };

		if (this.cfg.mouseWheelPassthrough && this.sequenceIsMouse) {
			return pass;
		}

		const { dx, dy } = normalizeWheelDelta(ev);

		if (ev.ctrlKey) {
			if (!this.cfg.zoomEnabled) {
				return pass;
			}
			const dir = this.cfg.zoomDirection === 'natural' ? 1 : -1;
			// 捏合张开时 deltaY < 0，对应放大
			const zoomLog = (-dy / 100) * this.cfg.zoomSensitivity * dir;
			return { kind: 'zoom', panX: 0, panY: 0, zoomLog, newSequence };
		}

		if (!this.cfg.panEnabled) {
			return pass;
		}

		let px = dx;
		let py = dy;

		if (this.cfg.axisLock) {
			this.accumX += Math.abs(dx);
			this.accumY += Math.abs(dy);
			if (!this.lockedAxis) {
				const total = this.accumX + this.accumY;
				if (total > 8) {
					const threshold = 0.5 + this.cfg.axisLockRatio * 0.5;
					if (this.accumY / total >= threshold) {
						this.lockedAxis = 'y';
					}
					else if (this.accumX / total >= threshold) {
						this.lockedAxis = 'x';
					}
				}
			}
			if (this.lockedAxis === 'y') {
				px = 0;
			}
			else if (this.lockedAxis === 'x') {
				py = 0;
			}
		}

		const base = this.cfg.panDirection === 'natural' ? 1 : -1;
		const sx = base * (this.cfg.panInvertX ? -1 : 1);
		const sy = base * (this.cfg.panInvertY ? -1 : 1);

		// 向下滚动（delta > 0）→ 内容向上（panY < 0）
		return {
			kind: 'pan',
			panX: -px * this.cfg.panSensitivity * sx,
			panY: -py * this.cfg.panSensitivity * sy,
			zoomLog: 0,
			newSequence,
		};
	}
}
