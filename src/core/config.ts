/**
 * 配置定义与默认值
 *
 * 所有可调参数集中在此，设置面板（iframe/settings.html）里有一份相同的默认值，
 * 修改这里时需要同步那边。
 */

/** 平移方向：follow = 跟随系统滚动方向；inverted = 反向 */
export type PanDirectionMode = 'natural' | 'inverted';

/** 缩放方向 */
export type ZoomDirectionMode = 'natural' | 'inverted';

export type ZoomMode = 'continuous' | 'stepped';

export type PanButtonMode = 'middle' | 'right';

export interface ITouchPadConfig {
	/** 总开关 */
	enabled: boolean;
	nativeEnabled: boolean;
	nativeAutoStart: boolean;
	nativeKey: string;

	/** 双指平移 */
	panEnabled: boolean;
	/** 平移灵敏度：1.0 表示滚动 1 像素，图纸移动 1 个屏幕像素 */
	panSensitivity: number;
	/** natural = 与系统滚动方向一致（系统里设置的"自然滚动"已经体现在 delta 里） */
	panDirection: PanDirectionMode;
	panInvertX: boolean;
	panInvertY: boolean;
	panButton: PanButtonMode;

	/** 捏合缩放 */
	zoomEnabled: boolean;
	zoomSensitivity: number;
	zoomDirection: ZoomDirectionMode;
	/**
	 * continuous = 每帧发一次幅度与捏合量成正比的滚轮（EDA 按滚轮幅度缩放时最顺）；
	 * stepped = 捏合累计到一定量才发一次「滚一格」（EDA 不管幅度、每次固定缩放一档时用）
	 */
	zoomMode: ZoomMode;

	/** 平滑强度 0~0.95：0 = 几乎直通，越高越顺但跟手延迟越大 */
	smoothing: number;
	/** 单帧最大步长（毫秒），防止切后台回来后一次跳太远 */
	maxFrameMs: number;

	/** 轴锁定：判定主方向后抑制次方向抖动 */
	axisLock: boolean;
	/**
	 * 轴锁定进入阈值：最近一小段时间里 次方向位移 / 主方向位移 不超过这个值时锁定。
	 * 越大越容易锁定（斜一点也会被拉直）；超过它的 1.5 倍时立即解锁。
	 */
	axisLockRatio: number;

	/** 只在画布元素（canvas / svg）上接管，其它区域（工程树、库列表等）保持原生滚动 */
	canvasOnly: boolean;
	/** 识别为鼠标滚轮的事件不接管，保留 EDA 原本的鼠标滚轮行为 */
	mouseWheelPassthrough: boolean;

	/** 调试日志 */
	debug: boolean;
}

export const DEFAULT_CONFIG: ITouchPadConfig = {
	enabled: true,
	nativeEnabled: false,
	nativeAutoStart: true,
	nativeKey: '',

	panEnabled: true,
	panSensitivity: 1.6,
	panDirection: 'natural',
	panInvertX: false,
	panInvertY: false,
	panButton: 'middle',

	zoomEnabled: true,
	zoomSensitivity: 1.0,
	zoomDirection: 'natural',
	zoomMode: 'continuous',

	smoothing: 0.20,
	maxFrameMs: 50,

	axisLock: true,
	axisLockRatio: 0.35,

	canvasOnly: true,
	mouseWheelPassthrough: true,

	debug: false,
};

export const CONFIG_KEYS = Object.keys(DEFAULT_CONFIG) as Array<keyof ITouchPadConfig>;

const NUMBER_LIMITS: Partial<Record<keyof ITouchPadConfig, [number, number]>> = {
	panSensitivity: [0.05, 10],
	zoomSensitivity: [0.05, 10],
	smoothing: [0, 0.95],
	maxFrameMs: [8, 200],
	axisLockRatio: [0, 1],
};

const ENUM_VALUES: Partial<Record<keyof ITouchPadConfig, ReadonlyArray<string>>> = {
	panDirection: ['natural', 'inverted'],
	zoomDirection: ['natural', 'inverted'],
	zoomMode: ['continuous', 'stepped'],
	panButton: ['middle', 'right'],
};

/** 把任意来源的对象合并进默认配置，丢弃未知键、错误类型和越界值 */
export function sanitizeConfig(raw: unknown): ITouchPadConfig {
	const cfg: Record<string, unknown> = { ...DEFAULT_CONFIG };
	if (!raw || typeof raw !== 'object') {
		return cfg as unknown as ITouchPadConfig;
	}
	const src = raw as Record<string, unknown>;
	for (const key of CONFIG_KEYS) {
		const value = src[key];
		const def = DEFAULT_CONFIG[key];
		if (typeof def === 'boolean' && typeof value === 'boolean') {
			cfg[key] = value;
		}
		else if (typeof def === 'number' && typeof value === 'number' && Number.isFinite(value)) {
			const limit = NUMBER_LIMITS[key];
			cfg[key] = limit ? Math.min(limit[1], Math.max(limit[0], value)) : value;
		}
		else if (typeof def === 'string' && typeof value === 'string') {
			if (key === 'nativeKey') {
				cfg[key] = /^[a-f0-9]{32}$/i.test(value.trim()) ? value.trim().toLowerCase() : '';
				continue;
			}
			const allowed = ENUM_VALUES[key];
			if (!allowed || allowed.includes(value)) {
				cfg[key] = value;
			}
		}
	}
	return cfg as unknown as ITouchPadConfig;
}
