/**
 * 宿主页面钩子（运行在隐藏的 iframe 里）
 *
 * sys_Window.addEventListener 不接受 'wheel'，主进程拿不到触控板事件。
 * 这个 iframe 与 EDA 页面同源（0.2.0 / 0.3.0 真机已验证），
 * 所以在 window.parent 上挂 capture 阶段的 wheel 监听，再用合成鼠标事件驱动画布。
 * 不调用任何视口接口：EDA 4.1.71 上 zoomTo() 会在内部抛错并弄坏画布。
 *
 * 构建时本文件被打包并内联进 iframe/hook.html（见 config/esbuild.prod.ts）。
 */

import type { ITouchPadConfig } from './core/config';
import type { IFrameScheduler, IListenerHost } from './core/engine';
import { TouchPadEngine } from './core/engine';
import { loadConfig, TOPIC_CONFIG_CHANGED, TOPIC_REQUEST_STATE, TOPIC_STATE_SNAPSHOT } from './core/store';
import { SyntheticInput } from './synth';

declare const __VERSION__: string;

interface IHandle {
	win: Window;
	listener: (ev: any) => void;
}

/** 依次尝试 parent / top，返回第一个能读到 document 的宿主窗口 */
function findHostWindow(): { win: Window | null; error: string } {
	const candidates: Array<[string, () => Window | null]> = [
		['parent', () => window.parent],
		['top', () => window.top],
	];
	const errors: string[] = [];
	for (const [name, get] of candidates) {
		try {
			const w = get();
			if (!w || w === window) {
				errors.push(`${name} 不存在`);
				continue;
			}
			if (w.document && typeof w.addEventListener === 'function') {
				return { win: w, error: '' };
			}
			errors.push(`${name}.document 为空`);
		}
		catch (err) {
			errors.push(`${name}: ${(err as Error)?.name || String(err)}`);
		}
	}
	return { win: null, error: `iframe 无法访问 EDA 页面（${errors.join('；')}）` };
}

let cfg: ITouchPadConfig = loadConfig(eda);
let engine: TouchPadEngine<IHandle> | null = null;
let attachError = '';
const host = findHostWindow();

function makeScheduler(win: Window): IFrameScheduler {
	// 用宿主窗口的 rAF：隐藏 iframe 自己的 rAF 可能不触发
	let id: number | null = null;
	return {
		request(cb) {
			if (id !== null) {
				win.cancelAnimationFrame(id);
			}
			id = win.requestAnimationFrame(() => {
				id = null;
				cb();
			});
		},
		cancel() {
			if (id !== null) {
				win.cancelAnimationFrame(id);
				id = null;
			}
		},
		now() {
			return win.performance.now();
		},
	};
}

function makeListenerHost(win: Window): IListenerHost<IHandle> {
	return {
		add(type, listener, options) {
			win.addEventListener(type, listener, options);
			return { win, listener };
		},
		remove(h) {
			h.win.removeEventListener('wheel', h.listener, { capture: true } as EventListenerOptions);
		},
	};
}

/**
 * 用户动了真实的鼠标按键或键盘、或窗口失焦时，立即松开合成的拖动，
 * 避免 EDA 一直以为中键还按着。
 */
const interruptTypes = ['pointerdown', 'mousedown', 'keydown', 'blur'] as const;
function onInterrupt(ev: Event): void {
	if (ev.isTrusted !== false) {
		engine?.interrupt();
	}
}

function start(): void {
	if (engine) {
		return;
	}
	if (!host.win) {
		attachError = host.error;
		return;
	}
	const e = new TouchPadEngine<IHandle>(cfg, new SyntheticInput(host.win), makeScheduler(host.win));
	if (!e.attach(makeListenerHost(host.win))) {
		attachError = '在 EDA 页面上注册 wheel 监听失败';
		return;
	}
	engine = e;
	attachError = '';
	for (const t of interruptTypes) {
		host.win.addEventListener(t, onInterrupt, true);
	}
}

function stop(): void {
	engine?.detach();
	engine = null;
	if (host.win) {
		for (const t of interruptTypes) {
			host.win.removeEventListener(t, onInterrupt, true);
		}
	}
}

function apply(next: ITouchPadConfig): void {
	cfg = next;
	if (!cfg.enabled) {
		stop();
		return;
	}
	if (engine) {
		engine.updateConfig(cfg);
	}
	else {
		start();
	}
}

function snapshot(): Record<string, unknown> {
	return {
		version: __VERSION__,
		enabled: cfg.enabled,
		zoomMode: cfg.zoomMode,
		hostAccess: host.win !== null,
		attachError,
		stats: engine ? engine.getStats() : null,
	};
}

eda.sys_MessageBus.subscribe(TOPIC_CONFIG_CHANGED, () => apply(loadConfig(eda)));
eda.sys_MessageBus.subscribe(TOPIC_REQUEST_STATE, () => {
	eda.sys_MessageBus.publish(TOPIC_STATE_SNAPSHOT, snapshot());
});

if (cfg.enabled) {
	start();
}

// 页面卸载（扩展被禁用或 iframe 被关闭）时摘掉宿主上的监听并松开拖动
window.addEventListener('pagehide', stop);

if (attachError) {
	try {
		// iframe 里只注入了 eda 对象，ESYS_* 枚举不一定存在，直接用枚举的字符串值
		eda.sys_ToastMessage.showMessage(`触控板增强未生效：${attachError}`, 'warn' as ESYS_ToastMessageType);
	}
	catch {
		// ignore
	}
}
