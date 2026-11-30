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
	return ev.deltaX === 0 && dy >= 50 && Number.isInteger(dy) && (dy % 100 === 0 || dy % 120 === 0);
}

export class GestureParser {
	private cfg: ITouchPadConfig;
	private lockedAxis: 'x' | 'y' | null = null;
	/** 最近一段时间内两个方向的位移量（按时间指数衰减），用来判断当前的主方向 */
	private recentX = 0;
	private recentY = 0;
	private lastPanTime = -Infinity;
	private lastTime = -Infinity;
	/** 当前序列是否被判定为鼠标滚轮（在序列第一个事件时判定，序列内不再改判） */
	private sequenceIsMouse = false;

	/** 两个事件间隔超过这个值就算新的手势序列 */
	public static readonly SEQUENCE_GAP_MS = 220;
	/** 轴锁定判断方向时看最近多长时间的位移（指数衰减的时间常数） */
	public static readonly AXIS_WINDOW_MS = 80;
	/** 最近位移不到这么多像素时不改变锁定状态，避免静止时的噪声 */
	public static readonly AXIS_MIN_PX = 6;
	/** 退出阈值 = 进入阈值 × 这个系数 */
	public static readonly AXIS_EXIT_FACTOR = 1.5;

	constructor(cfg: ITouchPadConfig) {
		this.cfg = cfg;
	}

	public updateConfig(cfg: ITouchPadConfig): void {
		this.cfg = cfg;
	}

	public resetSequence(): void {
		this.resetAxis();
		this.lastTime = -Infinity;
	}

	private resetAxis(): void {
		this.lockedAxis = null;
		this.recentX = 0;
		this.recentY = 0;
		this.lastPanTime = -Infinity;
	}

	/** 当前锁定的轴，供测试和诊断使用 */
	public get axis(): 'x' | 'y' | null {
		return this.lockedAxis;
	}

	/** 当前序列是否被识别为鼠标滚轮 */
	public get isMouseSequence(): boolean {
		return this.sequenceIsMouse;
	}

	/**
	 * 动态轴锁定
	 *
	 * 旧做法在序列开头判定一次方向并锁到序列结束。Windows 触控板松手后会继续发惯性事件，
	 * 序列一直不断，导致中途想换方向必须等画面完全停下。
	 *
	 * 现在按最近约 AXIS_WINDOW_MS 的位移判断主方向，带滞回：
	 * - 次方向 / 主方向 ≤ 进入阈值（axisLockRatio）时锁定，压掉近乎纯竖直/纯水平滑动里的抖动
	 * - 锁定后次方向 / 主方向 > 退出阈值时立刻解锁，跟手转向，不需要等停下
	 * 退出阈值比进入阈值大，避免在临界角度来回切换。
	 */
	private applyAxisLock(dx: number, dy: number, now: number): { px: number; py: number } {
		const dt = Math.max(0, now - this.lastPanTime);
		const decay = Number.isFinite(dt) ? Math.exp(-dt / GestureParser.AXIS_WINDOW_MS) : 0;
		this.lastPanTime = now;
		this.recentX = this.recentX * decay + Math.abs(dx);
		this.recentY = this.recentY * decay + Math.abs(dy);

		const major = Math.max(this.recentX, this.recentY);
		const minor = Math.min(this.recentX, this.recentY);
		if (major >= GestureParser.AXIS_MIN_PX) {
			const ratio = minor / major;
			const enter = this.cfg.axisLockRatio;
			const exit = Math.min(1, enter * GestureParser.AXIS_EXIT_FACTOR);
			const dominant = this.recentY >= this.recentX ? 'y' : 'x';
			if (this.lockedAxis === null) {
				if (ratio <= enter) {
					this.lockedAxis = dominant;
				}
			}
			else if (ratio > exit) {
				this.lockedAxis = null;
			}
			else if (dominant !== this.lockedAxis) {
				// 次方向已经压过原来的主方向（例如从竖滑直接转成横滑）：直接换到新的轴
				this.lockedAxis = dominant;
			}
		}

		if (this.lockedAxis === 'y') {
			return { px: 0, py: dy };
		}
		if (this.lockedAxis === 'x') {
			return { px: dx, py: 0 };
		}
		return { px: dx, py: dy };
	}

	/** @returns 手势意图；kind 为 passthrough 时事件应放行给 EDA */
	public parse(ev: WheelEvent, now: number): IGestureIntent {
		const newSequence = now - this.lastTime > GestureParser.SEQUENCE_GAP_MS;
		if (newSequence) {
			this.resetAxis();
			this.sequenceIsMouse = looksLikeMouseWheel(ev);
		}
		else if (
			this.sequenceIsMouse
			&& ev.deltaMode === 0
			&& (ev.deltaX !== 0 || !Number.isInteger(ev.deltaY) || (Math.abs(ev.deltaY) > 0 && Math.abs(ev.deltaY) < 50))
		) {
			this.sequenceIsMouse = false;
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

		const { px, py } = this.cfg.axisLock ? this.applyAxisLock(dx, dy, now) : { px: dx, py: dy };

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
