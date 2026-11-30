/**
 * 配置持久化与消息主题
 *
 * 主进程和 iframe 是隔离的执行环境，共享配置走 eda.sys_Storage，
 * 变更通知和状态查询走 eda.sys_MessageBus。
 * iframe 里的 settings.html / diagnostics.html 使用相同的键名和主题名。
 */

import type { ITouchPadConfig } from './config';
import { DEFAULT_CONFIG, sanitizeConfig } from './config';

export const STORAGE_KEY = 'touchpad_enhancer_config_v1';

export const TOPIC_CONFIG_CHANGED = 'touchpad_enhancer:config-changed';
export const TOPIC_REQUEST_STATE = 'touchpad_enhancer:request-state';
export const TOPIC_STATE_SNAPSHOT = 'touchpad_enhancer:state-snapshot';
export const TOPIC_RESET_STATS = 'touchpad_enhancer:reset-stats';
export const TOPIC_RESCAN_FRAMES = 'touchpad_enhancer:rescan-frames';

interface IEdaStorageLike {
	sys_Storage: {
		getExtensionUserConfig: (key: string) => any;
		setExtensionUserConfig: (key: string, value: any) => Promise<boolean>;
	};
}

export function loadConfig(eda: IEdaStorageLike): ITouchPadConfig {
	try {
		const raw = eda.sys_Storage.getExtensionUserConfig(STORAGE_KEY);
		if (raw === undefined || raw === null) {
			return { ...DEFAULT_CONFIG };
		}
		return sanitizeConfig(typeof raw === 'string' ? safeJsonParse(raw) : raw);
	}
	catch {
		return { ...DEFAULT_CONFIG };
	}
}

/** @returns 宿主是否确认保存成功 */
export async function saveConfig(eda: IEdaStorageLike, cfg: ITouchPadConfig): Promise<boolean> {
	try {
		return await eda.sys_Storage.setExtensionUserConfig(STORAGE_KEY, sanitizeConfig(cfg));
	}
	catch {
		return false;
	}
}

function safeJsonParse(s: string): unknown {
	try {
		return JSON.parse(s);
	}
	catch {
		return null;
	}
}
