/**
 * 平滑引擎
 *
 * 核心问题：系统触控板驱动把连续的双指位移量化成离散的 wheel 事件，
 * 且 Windows 精密触控板的 delta 往往是 40/100/120 这类整数倍数，
 * 直接映射到视口就是一格一格的跳跃。
 *
 * 解决思路：把离散输入当作「目标位置」，用临界阻尼弹簧驱动「当前位置」
 * 逐帧逼近目标。每一帧只消费掉剩余距离的一部分，于是视觉上连续运动；
 * 松手后残余速度继续释放，形成自然的惯性滑行。
 *
 * 为什么用临界阻尼弹簧而不是线性 lerp：
 * - 线性 lerp 在不同帧率下速度不一致（120Hz 屏会明显更快）
 * - 临界阻尼弹簧按真实时间积分，帧率无关
 * - 临界阻尼是唯一「不振荡且最快到达」的解，不会回弹过冲
 */

/** 一维平滑器 */
export class Smoother1D {
	/** 当前位置 */
	public current = 0;
	/** 速度 */
	private velocity = 0;
	/** 目标位置 */
	private target = 0;

	/**
	 * @param omega - 固有角频率，越大越紧跟手；越小越顺滑但拖尾
	 */
	constructor(private omega = 22) {}

	public setOmega(omega: number): void {
		this.omega = Math.max(1, omega);
	}

	/** 叠加目标位移 */
	public add(delta: number): void {
		this.target += delta;
	}

	/** 直接设定目标（用于重置） */
	public setTarget(value: number): void {
		this.target = value;
	}

	/** 强制归零，且吞掉当前所有残留 */
	public reset(): void {
		this.current = 0;
		this.target = 0;
		this.velocity = 0;
	}

	/** 是否已静止（含速度阈值判定） */
	public isIdle(epsilon = 0.01): boolean {
		return Math.abs(this.target - this.current) < epsilon && Math.abs(this.velocity) < epsilon;
	}

	/**
	 * 推进一个时间步长
	 * @param dt - 秒
	 * @returns 本帧应输出的位移增量（current 的变化量）
	 */
	public step(dt: number): number {
		const before = this.current;
		// 临界阻尼弹簧的解析解（zeta = 1），比数值积分稳定且与步长无关
		const x0 = this.current - this.target;
		const v0 = this.velocity;
		const w = this.omega;
		const decay = Math.exp(-w * dt);
		const c = v0 + w * x0;

		this.current = this.target + (x0 + c * dt) * decay;
		this.velocity = (v0 - w * c * dt) * decay;

		return this.current - before;
	}
}

/** 二维平滑器 */
export class Smoother2D {
	public x = new Smoother1D();
	public y = new Smoother1D();

	constructor(omega = 22) {
		this.setOmega(omega);
	}

	public setOmega(omega: number): void {
		this.x.setOmega(omega);
		this.y.setOmega(omega);
	}

	public add(dx: number, dy: number): void {
		this.x.add(dx);
		this.y.add(dy);
	}

	public reset(): void {
		this.x.reset();
		this.y.reset();
	}

	public isIdle(epsilon = 0.01): boolean {
		return this.x.isIdle(epsilon) && this.y.isIdle(epsilon);
	}

	/** @returns 本帧位移增量 */
	public step(dt: number): { dx: number; dy: number } {
		return { dx: this.x.step(dt), dy: this.y.step(dt) };
	}
}

/**
 * 平滑强度 → 角频率的映射
 *
 * 平滑强度越高，角频率越低（更慢跟随 → 视觉更顺但有拖尾）。
 * 用非线性映射，让滑块两端的手感差异符合直觉。
 */
export function smoothingToOmega(smoothing: number): number {
	const s = Math.min(0.98, Math.max(0, smoothing));
	// s=0   → omega≈70（几乎瞬到，等价直通）
	// s=1   → omega≈9 （明显拖尾但依然跟手）
	return 9 + (1 - s) * (1 - s) * 61;
}

/**
 * 说明：这里不再需要「亚像素余量累积器」。
 *
 * 视口驱动维护的是浮点边界模型（ViewportDriver.bounds），
 * 每帧累加的是小数位移，发送给 API 的也是绝对浮点边界，
 * 所以亚像素精度天然保留在模型里，不会被逐帧取整抹掉。
 *
 * 早期版本曾用「累积小数、凑够 1 才发出」的做法，
 * 但那会额外引入浮点漂移（10 × 0.3 截断为 2），且与浮点模型重复。
 */
