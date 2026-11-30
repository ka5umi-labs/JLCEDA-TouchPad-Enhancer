import type { IPoint, TouchPadEngine } from './core/engine';
import type { IResolvedPoint } from './frames';

export type PointResolver = (win: Window, at: IPoint) => IResolvedPoint;

interface IWindowHandlers {
	track: (ev: any) => void;
	leave: (ev: any) => void;
	focus: () => void;
	blur: () => void;
}

/** One event stream while the EDA document (or any hooked same-origin child frame)
 * has focus. A connected socket alone never claims input. Only a complete pair
 * of contacts can start a gesture. */
export class NativeInput<H> {
	private stream: EventSource | null = null;
	private timer: number | undefined;
	private blurTimer: number | undefined;
	private leaveTimer: number | undefined;
	private delay = 1000;
	private cursor: { win: Window; point: IPoint } | null = null;
	private disposed = false;
	private wakeAttempted = false;
	private generation = 0;
	private extraWindows = new Set<Window>();
	private handlers = new Map<Window, IWindowHandlers>();
	private pointResolver: PointResolver | null = null;
	public status = '等待窗口激活';

	constructor(private win: Window, private engine: TouchPadEngine<H>, readonly key: string,
		readonly autoStart = false, private launch?: () => void) {
		this.bindWindow(win);
		this.sync();
	}

	public setPointResolver(fn: PointResolver | null): void {
		this.pointResolver = fn;
	}

	public attachWindow(w: Window): void {
		if (this.disposed || w === this.win || this.extraWindows.has(w)) {
			return;
		}
		this.extraWindows.add(w);
		this.bindWindow(w);
		this.sync();
	}

	public detachWindow(w: Window): void {
		if (w === this.win || !this.extraWindows.has(w)) {
			return;
		}
		this.extraWindows.delete(w);
		this.unbindWindow(w);
		if (this.cursor?.win === w) {
			this.cursor = null;
		}
		if (!this.disposed) {
			this.sync();
		}
	}

	private bindWindow(w: Window): void {
		if (this.handlers.has(w)) {
			return;
		}
		const track = (ev: MouseEvent): void => {
			if (!ev.isTrusted) {
				return;
			}
			this.clearLeaveTimer();
			this.cursor = ev.buttons ? null : { win: w, point: { x: ev.clientX, y: ev.clientY } };
		};
		const leave = (ev: PointerEvent): void => {
			if (!ev.isTrusted || ev.relatedTarget) {
				return;
			}
			if (this.cursor?.win === w) {
				this.cursor = null;
			}
			if (this.extraWindows.size === 0) {
				this.engine.cancelRaw();
				return;
			}
			this.clearLeaveTimer();
			this.leaveTimer = this.win.setTimeout(() => {
				this.leaveTimer = undefined;
				if (!this.disposed && !this.cursor) {
					this.engine.cancelRaw();
				}
			}, 0);
		};
		const focus = (): void => {
			this.clearBlurTimer();
			this.sync();
		};
		const blur = (): void => {
			if (this.extraWindows.size === 0) {
				this.sync();
				return;
			}
			this.clearBlurTimer();
			this.blurTimer = this.win.setTimeout(() => {
				this.blurTimer = undefined;
				this.sync();
			}, 0);
		};
		this.handlers.set(w, { track, leave, focus, blur });
		try {
			w.addEventListener('pointermove', track as EventListener, true);
			w.addEventListener('pointerover', track as EventListener, true);
			w.addEventListener('wheel', track as EventListener, true);
			w.addEventListener('pointerout', leave as EventListener, true);
			w.addEventListener('focus', focus);
			w.addEventListener('blur', blur);
			w.document.addEventListener('visibilitychange', focus);
		}
		catch {
			// ignore unreachable window
		}
	}

	private unbindWindow(w: Window): void {
		const h = this.handlers.get(w);
		if (!h) {
			return;
		}
		this.handlers.delete(w);
		try {
			w.removeEventListener('pointermove', h.track as EventListener, true);
			w.removeEventListener('pointerover', h.track as EventListener, true);
			w.removeEventListener('wheel', h.track as EventListener, true);
			w.removeEventListener('pointerout', h.leave as EventListener, true);
			w.removeEventListener('focus', h.focus);
			w.removeEventListener('blur', h.blur);
			w.document.removeEventListener('visibilitychange', h.focus);
		}
		catch {
			// ignore detached window
		}
	}

	private clearBlurTimer(): void {
		if (this.blurTimer !== undefined) {
			this.win.clearTimeout(this.blurTimer);
			this.blurTimer = undefined;
		}
	}

	private clearLeaveTimer(): void {
		if (this.leaveTimer !== undefined) {
			this.win.clearTimeout(this.leaveTimer);
			this.leaveTimer = undefined;
		}
	}

	private isWindowFocused(w: Window): boolean {
		try {
			return !w.document.hidden && w.document.hasFocus();
		}
		catch {
			return false;
		}
	}

	private focused(): boolean {
		if (this.isWindowFocused(this.win)) {
			return true;
		}
		for (const w of this.extraWindows) {
			if (this.isWindowFocused(w)) {
				return true;
			}
		}
		return false;
	}

	private close(): void {
		this.generation++;
		this.stream?.close();
		this.stream = null;
		this.win.clearTimeout(this.timer);
		this.timer = undefined;
		this.clearBlurTimer();
		this.clearLeaveTimer();
		this.engine.cancelRaw();
	}

	private sync = (): void => {
		if (this.disposed) return;
		if (!this.focused()) {
			this.close();
			this.cursor = null;
			this.status = '等待窗口激活';
			return;
		}
		if (this.stream || this.timer !== undefined) return;
		this.status = '正在连接';
		try {
			// The host realm supplies the EDA Origin, even when this iframe has an opaque origin.
			const Source = (this.win as Window & typeof globalThis).EventSource;
			const path = this.key ? '/v1/' + this.key : '/v2/gestures';
			const stream = new Source('http://127.0.0.1:47831' + path);
			this.stream = stream;
			stream.onopen = () => {
				if (stream !== this.stream) return;
				this.status = '已连接';
				this.delay = 1000;
				// Once this editor has connected, a later tray exit stays effective
				// even when opening the tray already made the editor lose focus.
				this.wakeAttempted = true;
			};
			stream.onmessage = ev => {
				if (stream !== this.stream || !this.focused()) return;
				if (ev.data === 'b') {
					const c = this.cursor;
					if (!c) {
						this.engine.beginRaw(null, null);
						return;
					}
					if (this.pointResolver) {
						const resolved = this.pointResolver(c.win, c.point);
						this.engine.beginRaw(resolved.point, resolved.target);
						return;
					}
					let target: Element | null = null;
					try {
						target = c.win.document.elementFromPoint(c.point.x, c.point.y);
					}
					catch {
						target = null;
					}
					this.engine.beginRaw(c.point, target);
				}
				else if (ev.data === 'e') this.engine.endRaw();
				else if (ev.data === 'c') this.engine.cancelRaw();
				else {
					const parts = String(ev.data).split(' ');
					const x = Number(parts[1]);
					const y = Number(parts[2]);
					if (parts[0] === 'p' && parts.length === 3 && Number.isFinite(x) && Number.isFinite(y)
						&& Math.abs(x) <= 4096 && Math.abs(y) <= 4096) this.engine.rawMotion('pan', x, y);
					else if (parts[0] === 'z' && parts.length === 2 && Number.isFinite(x) && Math.abs(x) <= 4)
						this.engine.rawMotion('zoom', x, 0);
				}
			};
			stream.onerror = () => { if (stream === this.stream) this.retry(); };
		}
		catch { this.retry(); }
	};

	private retry(): void {
		this.close();
		this.status = '未连接，使用 JS';
		if (this.autoStart && this.launch && !this.wakeAttempted) void this.wakeIfOffline(this.generation);
		this.timer = this.win.setTimeout(() => {
			this.timer = undefined;
			this.sync();
		}, this.delay);
		this.delay = Math.min(30000, this.delay * 2);
	}

	private async wakeIfOffline(generation: number): Promise<void> {
		// Any HTTP response (including a legacy 404) proves a listener is already
		// running. A bad key or denied origin should never spawn another process.
		try {
			await this.win.fetch('http://127.0.0.1:47831/v2/status', {
				mode: 'no-cors', cache: 'no-store', credentials: 'omit',
				signal: AbortSignal.timeout(800),
			});
			if (generation === this.generation && !this.stream) this.status = '助手在线，连接未获验证';
		} catch {
			if (generation !== this.generation || this.disposed || this.stream || !this.focused() || this.wakeAttempted) return;
			this.wakeAttempted = true;
			try {
				this.launch?.();
				this.status = '已请求启动助手，等待连接';
			} catch { this.status = '请手动启动助手，当前使用 JS'; }
		}
	}

	public dispose(): void {
		this.disposed = true;
		this.close();
		for (const w of Array.from(this.handlers.keys())) {
			this.unbindWindow(w);
		}
		this.extraWindows.clear();
		this.cursor = null;
	}
}
