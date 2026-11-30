/**
 * 扩展入口（主进程）
 *
 * 主进程拿不到 wheel 事件（sys_Window.addEventListener 拒绝 'wheel'），
 * 所以这里只负责：启动时打开一个隐藏的 iframe（iframe/hook.html），
 * 由它在 EDA 页面上挂监听并运行引擎；监听标签页切换并通知重新扫描子框架；以及处理菜单动作。
 * 引擎状态由 hook 通过 sys_MessageBus 回答，主进程不再参与。
 */

import extensionConfig from '../extension.json' with { type: 'json' };

import {
	loadConfig,
	saveConfig,
	TOPIC_CONFIG_CHANGED,
	TOPIC_REQUEST_STATE,
	TOPIC_RESCAN_FRAMES,
	TOPIC_STATE_SNAPSHOT,
} from './core/store';

const HOOK_ID = 'touchpad_enhancer_hook';
const TAB_OPEN_LISTENER_ID = 'touchpad_enhancer_main_tab_open';
const TAB_TOGGLE_LISTENER_ID = 'touchpad_enhancer_main_tab_toggle';

function notifyRescan(): void {
	void ensureHook().then((ok) => {
		if (!ok) {
			return;
		}
		try {
			eda.sys_MessageBus.publish(TOPIC_RESCAN_FRAMES, { at: Date.now() });
		}
		catch {
			// ignore
		}
	});
}

export function activate(status?: 'onStartupFinished', arg?: string): void {
	void status;
	void arg;
	void ensureHook();
	try {
		eda.dmt_Event?.addEditorTabEventListener?.(
			TAB_OPEN_LISTENER_ID,
			'open' as EDMT_EditorTabEventType,
			notifyRescan,
		);
		eda.dmt_Event?.addEditorTabEventListener?.(
			TAB_TOGGLE_LISTENER_ID,
			'toggle' as EDMT_EditorTabEventType,
			notifyRescan,
		);
	}
	catch {
		// 旧版本可能不支持 dmt_Event，依靠周期扫描与 MutationObserver 兜底
	}
}

/** 打开并隐藏 hook iframe；已存在则跳过 */
async function ensureHook(): Promise<boolean> {
	try {
		if (await eda.sys_IFrame.isIFrameAlreadyExist(HOOK_ID)) {
			return true;
		}
	}
	catch {
		// 旧版本没有 isIFrameAlreadyExist，直接尝试打开
	}
	try {
		const opened = await eda.sys_IFrame.openIFrame('/iframe/hook.html', 1, 1, HOOK_ID, {
			title: '触控板增强（后台）',
			maximizeButton: false,
			minimizeButton: false,
			grayscaleMask: false,
			// 放到可视区域外，避免隐藏前闪一下
			x: -10000,
			y: -10000,
		});
		if (opened) {
			await eda.sys_IFrame.hideIFrame(HOOK_ID);
		}
		return opened;
	}
	catch {
		return false;
	}
}

/** 向 hook 要一次状态，超时返回 null */
function requestState(timeoutMs = 800): Promise<Record<string, any> | null> {
	return new Promise((resolve) => {
		let done = false;
		const task = eda.sys_MessageBus.subscribeOnce(TOPIC_STATE_SNAPSHOT, (msg: any) => {
			if (!done) {
				done = true;
				resolve(msg ?? null);
			}
		});
		eda.sys_MessageBus.publish(TOPIC_REQUEST_STATE, { at: Date.now() });
		eda.sys_Timer.setTimeoutTimer('touchpad_enhancer_state_timeout', timeoutMs, () => {
			if (!done) {
				done = true;
				task.cancel();
				resolve(null);
			}
		});
	});
}

/* ───────────── 菜单动作（名字与 extension.json 的 registerFn 对应） ───────────── */

export function openSettings(): void {
	void eda.sys_IFrame.openIFrame('/iframe/settings.html', 640, 680, 'touchpad_enhancer_settings', {
		title: '触控板增强 · 设置',
		maximizeButton: false,
		minimizeButton: false,
	});
}

export async function openDiagnostics(): Promise<void> {
	await ensureHook();
	void eda.sys_IFrame.openIFrame('/iframe/diagnostics.html', 620, 680, 'touchpad_enhancer_diag', {
		title: '触控板增强 · 诊断',
		maximizeButton: false,
		minimizeButton: false,
	});
}

export async function toggleEnabled(): Promise<void> {
	const cfg = loadConfig(eda);
	cfg.enabled = !cfg.enabled;
	const saved = await saveConfig(eda, cfg);
	const hookOk = await ensureHook();
	eda.sys_MessageBus.publish(TOPIC_CONFIG_CHANGED, { at: Date.now() });

	let text: string;
	let ok = true;
	if (!cfg.enabled) {
		text = '触控板增强：已关闭';
	}
	else if (!hookOk) {
		text = '触控板增强：后台页面打不开';
		ok = false;
	}
	else {
		const s = await requestState();
		if (!s) {
			text = '触控板增强：后台页面没有响应，请打开「诊断」查看';
			ok = false;
		}
		else if (s.attachError) {
			text = `触控板增强：开启失败，${s.attachError}`;
			ok = false;
		}
		else {
			text = '触控板增强：已开启';
		}
	}
	if (!saved) {
		text += '（设置未能保存）';
	}
	eda.sys_ToastMessage.showMessage(text, ok ? ESYS_ToastMessageType.SUCCESS : ESYS_ToastMessageType.WARNING);
}

export function about(): void {
	const lines = [
		`触控板增强 v${extensionConfig.version}`,
		'',
		'把触控板双指平移和捏合缩放改为逐帧平滑驱动，替代一格一格的滚轮映射。',
		'',
		`开源协议：${extensionConfig.license}`,
	];
	if (extensionConfig.homepage) {
		lines.push(`项目主页：${extensionConfig.homepage}`);
	}
	eda.sys_Dialog.showInformationMessage(
		lines.join('\n'),
		'关于触控板增强',
	);
}

export function deactivate(): void {
	try {
		eda.dmt_Event?.removeEventListener?.(TAB_OPEN_LISTENER_ID);
		eda.dmt_Event?.removeEventListener?.(TAB_TOGGLE_LISTENER_ID);
	}
	catch {
		// ignore
	}
	void eda.sys_IFrame.closeIFrame(HOOK_ID);
}
