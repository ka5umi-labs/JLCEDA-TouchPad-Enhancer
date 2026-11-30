/**
 * 宿主页面钩子（运行在隐藏的 iframe 里）
 *
 * sys_Window.addEventListener 不接受 'wheel'，主进程拿不到触控板事件。
 * 这个 iframe 与 EDA 页面同源（0.2.0 / 0.3.0 真机已验证），
 * 所以向上走到最高同源宿主窗口并递归追踪所有同源子 <iframe>，
 * 在所有可达窗口上挂 capture 阶段的 wheel 监听，再用合成鼠标事件驱动画布。
 * 不调用任何视口接口：EDA 4.1.71 上 zoomTo() 会在内部抛错并弄坏画布。
 *
 * 构建时本文件被打包并内联进 iframe/hook.html（见 config/esbuild.prod.ts）。
 */

import type { ITouchPadConfig } from './core/config';
import type { IFrameScheduler, IListenerHost } from './core/engine';
import { TouchPadEngine } from './core/engine';
import {
	loadConfig,
	TOPIC_CONFIG_CHANGED,
	TOPIC_REQUEST_STATE,
	TOPIC_RESCAN_FRAMES,
	TOPIC_RESET_STATS,
	TOPIC_STATE_SNAPSHOT,
} from './core/store';
import { findRootHostWindow, FrameRegistry } from './frames';
import { NativeInput } from './native';
import { SyntheticInput } from './synth';

declare const __VERSION__: string;

interface IHandle {
	dispose: () => void;
}

interface IDocInfoSnapshot {
	documentType: number;
	uuid: string;
	tabId: string;
}

const TAB_OPEN_LISTENER_ID = 'touchpad_enhancer_hook_tab_open';
const TAB_TOGGLE_LISTENER_ID = 'touchpad_enhancer_hook_tab_toggle';
const RESCAN_INTERVAL_MS = 1500;
const interruptTypes = ['pointerdown', 'mousedown', 'keydown', 'blur'] as const;

let cfg: ITouchPadConfig = loadConfig(eda);
let engine: TouchPadEngine<IHandle> | null = null;
let synth: SyntheticInput | null = null;
let native: NativeInput<IHandle> | null = null;
let registry: FrameRegistry | null = null;
let attachError = '';
let docInfo: IDocInfoSnapshot | null = null;
let docInfoPending = false;
let rescanTimer: number | undefined;
let blurInterruptTimer: number | undefined;
let cleanupInterrupts: (() => void) | null = null;
let cleanupNativeLinks: (() => void) | null = null;

const host = findRootHostWindow(window);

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

function makeMultiFrameListenerHost(reg: FrameRegistry): IListenerHost<IHandle> {
	return {
		add(type, listener, options) {
			const bound = new Map<Window, () => void>();
			const attach = (w: Window): void => {
				if (bound.has(w)) {
					return;
				}
				try {
					w.addEventListener(type, listener, options);
					bound.set(w, () => {
						try {
							w.removeEventListener(type, listener, options);
						}
						catch {
							// ignore detached window
						}
					});
				}
				catch {
					// ignore inaccessible window
				}
			};
			const detach = (w: Window): void => {
				const off = bound.get(w);
				if (!off) {
					return;
				}
				bound.delete(w);
				off();
			};
			for (const w of reg.windows()) {
				attach(w);
			}
			const unsubAdd = reg.onAdd(attach);
			const unsubRemove = reg.onRemove(detach);
			return {
				dispose() {
					unsubAdd();
					unsubRemove();
					for (const off of Array.from(bound.values())) {
						off();
					}
					bound.clear();
				},
			};
		},
		remove(h) {
			h.dispose();
		},
	};
}

function clearBlurInterruptTimer(): void {
	if (blurInterruptTimer !== undefined && host.win) {
		host.win.clearTimeout(blurInterruptTimer);
		blurInterruptTimer = undefined;
	}
}

/**
 * 用户动了真实的鼠标按键或键盘、或整个 EDA 窗口失焦时，立即松开合成的拖动，
 * 避免 EDA 一直以为按键还按着；父窗口与子 iframe 之间切换焦点时不误中断。
 */
function onInterrupt(ev: Event): void {
	if (ev.isTrusted === false) {
		return;
	}
	if (ev.type === 'blur') {
		if (!registry || registry.windows().length <= 1) {
			engine?.recordInterrupt('blur');
			return;
		}
		clearBlurInterruptTimer();
		blurInterruptTimer = host.win?.setTimeout(() => {
			blurInterruptTimer = undefined;
			if (registry && !registry.hasFocus()) {
				engine?.recordInterrupt('blur');
			}
		}, 0);
		return;
	}
	clearBlurInterruptTimer();
	engine?.recordInterrupt(ev.type);
}

function onChildFocus(): void {
	clearBlurInterruptTimer();
}

function bindInterrupts(reg: FrameRegistry): () => void {
	const bound = new Map<Window, () => void>();
	const attach = (w: Window): void => {
		if (bound.has(w)) {
			return;
		}
		try {
			for (const t of interruptTypes) {
				w.addEventListener(t, onInterrupt, true);
			}
			w.addEventListener('focus', onChildFocus, true);
			bound.set(w, () => {
				try {
					for (const t of interruptTypes) {
						w.removeEventListener(t, onInterrupt, true);
					}
					w.removeEventListener('focus', onChildFocus, true);
				}
				catch {
					// ignore detached window
				}
			});
		}
		catch {
			// ignore inaccessible window
		}
	};
	const detach = (w: Window): void => {
		const off = bound.get(w);
		if (!off) {
			return;
		}
		bound.delete(w);
		off();
	};
	for (const w of reg.windows()) {
		attach(w);
	}
	const unsubAdd = reg.onAdd(attach);
	const unsubRemove = reg.onRemove(detach);
	return () => {
		unsubAdd();
		unsubRemove();
		for (const off of Array.from(bound.values())) {
			off();
		}
		bound.clear();
	};
}

async function refreshDocInfo(): Promise<void> {
	if (docInfoPending) {
		return;
	}
	docInfoPending = true;
	try {
		const info = await eda.dmt_SelectControl?.getCurrentDocumentInfo?.();
		docInfo = info
			? { documentType: info.documentType, uuid: info.uuid, tabId: info.tabId }
			: null;
	}
	catch {
		// ignore if unavailable
	}
	finally {
		docInfoPending = false;
	}
}

function registerTabListeners(): void {
	try {
		const dmtEvent = (eda as unknown as {
			dmt_Event?: {
				addEditorTabEventListener?: (id: string, type: any, fn: () => void) => void;
			};
		}).dmt_Event;
		if (!dmtEvent?.addEditorTabEventListener) {
			return;
		}
		const onTabEvent = (): void => {
			registry?.rescan();
			void refreshDocInfo();
		};
		dmtEvent.addEditorTabEventListener(TAB_OPEN_LISTENER_ID, 'open' as EDMT_EditorTabEventType, onTabEvent);
		dmtEvent.addEditorTabEventListener(TAB_TOGGLE_LISTENER_ID, 'toggle' as EDMT_EditorTabEventType, onTabEvent);
	}
	catch {
		// ignore if unsupported
	}
}

function unregisterTabListeners(): void {
	try {
		const dmtEvent = (eda as unknown as {
			dmt_Event?: {
				removeEventListener?: (id: string) => boolean;
			};
		}).dmt_Event;
		dmtEvent?.removeEventListener?.(TAB_OPEN_LISTENER_ID);
		dmtEvent?.removeEventListener?.(TAB_TOGGLE_LISTENER_ID);
	}
	catch {
		// ignore
	}
}

function configureNative(): void {
	const enabled = cfg.nativeEnabled && (cfg.panEnabled || cfg.zoomEnabled);
	const autoStart = enabled && cfg.nativeAutoStart && !!eda.sys_Environment?.isClient?.() && /^Win/i.test(navigator.platform);
	if (enabled && native?.key === cfg.nativeKey && native.autoStart === autoStart) {
		return;
	}
	cleanupNativeLinks?.();
	cleanupNativeLinks = null;
	native?.dispose();
	if (!enabled || !engine || !host.win || !registry) {
		native = null;
		return;
	}
	const instance = new NativeInput(
		host.win,
		engine,
		cfg.nativeKey,
		autoStart,
		() => eda.sys_Window.open('jlceda-touchpad://start', '_blank' as ESYS_WindowOpenTarget),
	);
	const reg = registry;
	instance.setPointResolver((w, at) => reg.resolvePoint(w, at));
	for (const w of reg.windows()) {
		instance.attachWindow(w);
	}
	const unsubAdd = reg.onAdd(w => instance.attachWindow(w));
	const unsubRemove = reg.onRemove(w => instance.detachWindow(w));
	cleanupNativeLinks = () => {
		unsubAdd();
		unsubRemove();
	};
	native = instance;
}

function start(): void {
	if (engine) {
		return;
	}
	if (!host.win) {
		attachError = host.error;
		return;
	}
	const reg = new FrameRegistry(host.win, window);
	const s = new SyntheticInput(host.win, cfg.panButton);
	const e = new TouchPadEngine<IHandle>(cfg, s, makeScheduler(host.win));
	if (!e.attach(makeMultiFrameListenerHost(reg))) {
		reg.dispose();
		attachError = '在 EDA 页面上注册 wheel 监听失败';
		return;
	}
	registry = reg;
	synth = s;
	engine = e;
	cleanupInterrupts = bindInterrupts(reg);
	configureNative();
	registerTabListeners();
	rescanTimer = host.win.setInterval(() => {
		registry?.rescan();
	}, RESCAN_INTERVAL_MS);
	void refreshDocInfo();
	attachError = '';
}

function stop(): void {
	if (rescanTimer !== undefined && host.win) {
		host.win.clearInterval(rescanTimer);
		rescanTimer = undefined;
	}
	clearBlurInterruptTimer();
	unregisterTabListeners();
	cleanupNativeLinks?.();
	cleanupNativeLinks = null;
	native?.dispose();
	native = null;
	cleanupInterrupts?.();
	cleanupInterrupts = null;
	engine?.detach();
	engine = null;
	synth = null;
	registry?.dispose();
	registry = null;
}

function apply(next: ITouchPadConfig): void {
	cfg = next;
	if (!cfg.enabled) {
		stop();
		return;
	}
	if (engine) {
		synth?.setPanButton(cfg.panButton);
		engine.updateConfig(cfg);
		configureNative();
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
		panButton: cfg.panButton,
		nativeStatus: native?.status ?? '已关闭',
		hostAccess: host.win !== null,
		hostPicked: host.picked,
		attachError,
		config: {
			canvasOnly: cfg.canvasOnly,
			mouseWheelPassthrough: cfg.mouseWheelPassthrough,
			nativeEnabled: cfg.nativeEnabled,
			panEnabled: cfg.panEnabled,
			zoomEnabled: cfg.zoomEnabled,
			panButton: cfg.panButton,
		},
		docInfo,
		frames: registry?.describeFrames() ?? null,
		synth: synth?.getDiagnostics() ?? null,
		stats: engine ? engine.getStats() : null,
	};
}

const subConfig = eda.sys_MessageBus.subscribe(TOPIC_CONFIG_CHANGED, () => apply(loadConfig(eda)));
const subState = eda.sys_MessageBus.subscribe(TOPIC_REQUEST_STATE, () => {
	void refreshDocInfo();
	eda.sys_MessageBus.publish(TOPIC_STATE_SNAPSHOT, snapshot());
});
const subReset = eda.sys_MessageBus.subscribe(TOPIC_RESET_STATS, () => {
	engine?.resetStats();
});
const subRescan = eda.sys_MessageBus.subscribe(TOPIC_RESCAN_FRAMES, () => {
	registry?.rescan();
	void refreshDocInfo();
});

if (cfg.enabled) {
	start();
}

// 页面卸载（扩展被禁用或 iframe 被关闭）时摘掉宿主上的监听并松开拖动
window.addEventListener('pagehide', () => {
	subConfig.cancel();
	subState.cancel();
	subReset.cancel();
	subRescan.cancel();
	stop();
});

if (attachError) {
	try {
		// iframe 里只注入了 eda 对象，ESYS_* 枚举不一定存在，直接用枚举的字符串值
		eda.sys_ToastMessage.showMessage(`触控板增强未生效：${attachError}`, 'warn' as ESYS_ToastMessageType);
	}
	catch {
		// ignore
	}
}
