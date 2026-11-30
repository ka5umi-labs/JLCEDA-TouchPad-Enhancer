/**
 * 测试直接导入 src 的真实代码（npm test 会先用 esbuild 打包），
 * 用假的事件宿主、帧调度、输出端和时钟驱动整个引擎。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONFIG, sanitizeConfig } from '../src/core/config';
import type { ITouchPadConfig } from '../src/core/config';
import type { IGestureOutput, IPoint } from '../src/core/engine';
import { TouchPadEngine, ZOOM_STEP_DELTA } from '../src/core/engine';
import { GestureParser } from '../src/core/gesture';
import { Smoother1D, smoothingToOmega } from '../src/core/smoothing';
import { NativeInput } from '../src/native';
import { SyntheticInput } from '../src/synth';

function fakeWheel(deltaX: number, deltaY: number): WheelEvent {
	return { deltaX, deltaY, deltaMode: 0, ctrlKey: false } as unknown as WheelEvent;
}

/* ───────────── 测试替身 ───────────── */

const CANVAS_RECT = { left: 100, top: 50, width: 1000, height: 500 };
const canvasEl = { getBoundingClientRect: () => CANVAS_RECT, dispatchEvent: () => true };
const canvasTarget = {
	tagName: 'CANVAS',
	closest: (sel: string) => (sel.startsWith('canvas') ? canvasEl : null),
};
const treeTarget = { tagName: 'DIV', closest: () => null, parentElement: null, querySelectorAll: () => [] };

interface IFakeEvent {
	deltaX: number;
	deltaY: number;
	deltaMode: number;
	ctrlKey: boolean;
	isTrusted: boolean;
	timeStamp: number;
	clientX: number;
	clientY: number;
	target: unknown;
	prevented: boolean;
	preventDefault: () => void;
	stopPropagation: () => void;
}

type Call = ['pan', number, number, IPoint] | ['end'] | ['zoom', number, IPoint];

function makeRig(cfgPatch: Partial<ITouchPadConfig> = {}) {
	let clock = 1000;
	const cfg = { ...DEFAULT_CONFIG, ...cfgPatch };
	const calls: Call[] = [];
	const output: IGestureOutput = {
		panBy: (dx, dy, at) => { calls.push(['pan', dx, dy, at]); },
		endPan: () => { calls.push(['end']); },
		zoom: (d, at) => { calls.push(['zoom', d, at]); },
	};
	let pending: (() => void) | null = null;
	const scheduler = {
		request: (cb: () => void) => { pending = cb; },
		cancel: () => { pending = null; },
		now: () => clock,
	};
	let listener: ((ev: any) => void) | null = null;
	const removed: unknown[] = [];
	const handle = { id: 'h' };
	const host = {
		add: (_t: string, l: (ev: any) => void) => { listener = l; return handle; },
		remove: (h: unknown) => { removed.push(h); },
	};
	const engine = new TouchPadEngine(cfg, output, scheduler);
	assert.equal(engine.attach(host), true);

	function wheel(p: Partial<IFakeEvent> = {}): IFakeEvent {
		const ev: IFakeEvent = {
			deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, isTrusted: true,
			timeStamp: clock, clientX: 600, clientY: 300, target: canvasTarget, prevented: false,
			preventDefault() { ev.prevented = true; },
			stopPropagation() {},
			...p,
		};
		return ev;
	}
	return {
		engine,
		calls,
		removed,
		handle,
		get hasPendingFrame() { return pending !== null; },
		/** 已注销的监听仍保留引用，用于验证注销后不再生效 */
		send: (p: Partial<IFakeEvent> = {}) => { const ev = wheel(p); listener?.(ev); return ev; },
		advance: (ms: number) => { clock += ms; },
		frames(n: number, ms = 16) {
			for (let i = 0; i < n; i++) {
				clock += ms;
				const cb = pending;
				pending = null;
				cb?.();
			}
		},
		pans: () => calls.filter((c): c is ['pan', number, number, IPoint] => c[0] === 'pan'),
		zooms: () => calls.filter((c): c is ['zoom', number, IPoint] => c[0] === 'zoom'),
	};
}
/* ───────────── 平滑器 ───────────── */

describe('Smoother1D', () => {
	it('一格输入被摊到多帧，首帧不足一半', () => {
		const s = new Smoother1D(smoothingToOmega(0.65));
		s.add(120);
		const first = s.step(1 / 60);
		assert.ok(first > 0 && first < 60, `首帧 ${first}`);
	});

	it('收敛到目标且不超调', () => {
		const s = new Smoother1D(smoothingToOmega(0.95));
		s.add(100);
		let peak = 0;
		for (let i = 0; i < 400; i++) {
			s.step(1 / 60);
			peak = Math.max(peak, s.current);
		}
		assert.ok(Math.abs(s.current - 100) < 0.01);
		assert.ok(peak <= 100 + 1e-9, `峰值 ${peak}`);
	});

	it('帧率无关：60Hz 与 120Hz 在相同时间内走过的距离一致', () => {
		const a = new Smoother1D(22);
		const b = new Smoother1D(22);
		a.add(200);
		b.add(200);
		let da = 0;
		let db = 0;
		for (let i = 0; i < 12; i++) da += a.step(1 / 60);
		for (let i = 0; i < 24; i++) db += b.step(1 / 120);
		assert.ok(Math.abs(da - db) < 1e-9, `${da} vs ${db}`);
	});
});

/* ───────────── 平移 → 合成中键拖动 ───────────── */

describe('平移', () => {
	it('双指向上推（deltaY > 0）→ 拖动向上（内容跟手指走），拦截原事件', () => {
		const rig = makeRig({ axisLock: false });
		const ev = rig.send({ deltaY: 40.5 });
		assert.equal(ev.prevented, true);
		rig.frames(60);
		const dy = rig.pans().reduce((s, c) => s + c[2], 0);
		assert.ok(dy < 0, `拖动总量 ${dy}`);
	});

	it('拖动从指针所在位置开始', () => {
		const rig = makeRig();
		rig.send({ deltaY: 20.5, clientX: 321, clientY: 222 });
		rig.frames(5);
		assert.deepEqual(rig.pans()[0][3], { x: 321, y: 222 });
	});

	it('多次输入的总拖动量守恒，且每次只发整数像素', () => {
		const rig = makeRig({ axisLock: false, panSensitivity: 1 });
		for (let i = 0; i < 10; i++) {
			rig.send({ deltaX: 3.3, deltaY: 12.5 });
			rig.frames(1);
		}
		rig.frames(200);
		const pans = rig.pans();
		const sx = pans.reduce((s, c) => s + c[1], 0);
		const sy = pans.reduce((s, c) => s + c[2], 0);
		assert.equal(sx, -33);
		assert.equal(sy, -125);
		assert.ok(pans.every(c => Number.isInteger(c[1]) && Number.isInteger(c[2])));
	});

	it('一次大输入被摊成很多小步', () => {
		const rig = makeRig({ axisLock: false, smoothing: 0.65, panSensitivity: 1 });
		rig.send({ deltaY: 99.5 });
		rig.frames(60);
		const steps = rig.pans().map(c => Math.abs(c[2]));
		assert.ok(steps.length > 10, `${steps.length} 步`);
		assert.ok(Math.max(...steps) < 50, `最大单步 ${Math.max(...steps)}`);
	});

	it('手指停下后松开拖动，循环停止', () => {
		const rig = makeRig();
		rig.send({ deltaY: 30.5 });
		rig.frames(120);
		assert.deepEqual(rig.calls[rig.calls.length - 1], ['end']);
		assert.equal(rig.calls.filter(c => c[0] === 'end').length, 1);
		assert.equal(rig.hasPendingFrame, false);
	});

	it('反向设置生效', () => {
		const rig = makeRig({ axisLock: false, panDirection: 'inverted' });
		rig.send({ deltaY: 40.5 });
		rig.frames(60);
		assert.ok(rig.pans().reduce((s, c) => s + c[2], 0) > 0);
	});

	it('interrupt 立即松开拖动并清空剩余位移', () => {
		const rig = makeRig();
		rig.send({ deltaY: 200.5 });
		rig.frames(3);
		rig.engine.interrupt();
		assert.deepEqual(rig.calls[rig.calls.length - 1], ['end']);
		const n = rig.calls.length;
		rig.frames(30);
		assert.equal(rig.calls.length, n, '中断后不再派发');
	});
});
/* ───────────── 捏合 → 合成普通滚轮 ───────────── */

describe('缩放', () => {
	it('捏合张开（ctrl，deltaY < 0）→ 发出 deltaY < 0 的普通滚轮（放大），在指针处', () => {
		const rig = makeRig();
		const ev = rig.send({ ctrlKey: true, deltaY: -3, clientX: 400, clientY: 250 });
		assert.equal(ev.prevented, true, '原始 Ctrl+滚轮要拦下，否则 EDA 会上下平移');
		rig.frames(2);
		const z = rig.zooms();
		assert.equal(z.length, 1);
		assert.ok(Math.abs(z[0][1] - -3) < 1e-9, `deltaY ${z[0][1]}`);
		assert.deepEqual(z[0][2], { x: 400, y: 250 });
	});

	it('同一帧内的多次捏合合并成一次滚轮', () => {
		const rig = makeRig();
		rig.send({ ctrlKey: true, deltaY: 2 });
		rig.send({ ctrlKey: true, deltaY: 3 });
		rig.frames(1);
		const z = rig.zooms();
		assert.equal(z.length, 1);
		assert.ok(Math.abs(z[0][1] - 5) < 1e-9);
	});

	it('灵敏度和方向生效', () => {
		const rig = makeRig({ zoomSensitivity: 2, zoomDirection: 'inverted' });
		rig.send({ ctrlKey: true, deltaY: -3 });
		rig.frames(1);
		assert.ok(Math.abs(rig.zooms()[0][1] - 6) < 1e-9);
	});

	it('分档模式：累计够一档才发一次「滚一格」，余量保留', () => {
		const rig = makeRig({ zoomMode: 'stepped' });
		rig.send({ ctrlKey: true, deltaY: -10 });
		rig.frames(1);
		assert.equal(rig.zooms().length, 0, '0.1 不到一档');
		rig.send({ ctrlKey: true, deltaY: -20 });
		rig.frames(1);
		const z = rig.zooms();
		assert.equal(z.length, 1, '累计 0.3 过了一档');
		assert.equal(z[0][1], -ZOOM_STEP_DELTA);
	});

	it('拖动中开始捏合，先松开拖动再缩放', () => {
		const rig = makeRig();
		rig.send({ deltaY: 100.5 });
		rig.frames(3);
		rig.send({ ctrlKey: true, deltaY: -2 });
		rig.frames(1);
		const kinds = rig.calls.map(c => c[0]);
		const iEnd = kinds.indexOf('end');
		const iZoom = kinds.indexOf('zoom');
		assert.ok(iEnd >= 0 && iEnd < iZoom, kinds.join(','));
	});
});

/* ───────────── 放行规则与生命周期 ───────────── */

describe('放行规则', () => {
	it('自己派发的合成事件（isTrusted = false）不拦截', () => {
		const rig = makeRig();
		assert.equal(rig.send({ deltaY: 10.5, isTrusted: false }).prevented, false);
		assert.equal(rig.engine.getStats().seenWheel, 0);
	});

	it('非画布区域（工程树等）不拦截', () => {
		const rig = makeRig();
		assert.equal(rig.send({ deltaY: 10.5, target: treeTarget }).prevented, false);
	});

	it('关掉「只在画布上接管」后非画布区域也接管', () => {
		const rig = makeRig({ canvasOnly: false });
		assert.equal(rig.send({ deltaY: 10.5, target: treeTarget }).prevented, true);
	});

	it('鼠标滚轮一格（整数 100、无横向，或行模式）放行给 EDA', () => {
		const rig = makeRig();
		assert.equal(rig.send({ deltaY: 100 }).prevented, false);
		rig.advance(1000);
		assert.equal(rig.send({ deltaY: 3, deltaMode: 1 }).prevented, false);
	});

	it('关闭平移后平移事件放行', () => {
		const rig = makeRig({ panEnabled: false });
		assert.equal(rig.send({ deltaY: 10.5 }).prevented, false);
	});
});

describe('生命周期', () => {
	it('detach 移除监听并松开拖动，之后旧监听不再拦截', () => {
		const rig = makeRig();
		rig.send({ deltaY: 100.5 });
		rig.frames(3);
		rig.engine.detach();
		assert.deepEqual(rig.removed, [rig.handle]);
		assert.deepEqual(rig.calls[rig.calls.length - 1], ['end']);
		assert.equal(rig.send({ deltaY: 40.5 }).prevented, false);
	});

	it('挂载被宿主拒绝时报告失败', () => {
		const e = new TouchPadEngine(DEFAULT_CONFIG, { panBy() {}, endPan() {}, zoom() {} }, { request() {}, cancel() {} });
		assert.equal(e.attach({ add: () => undefined, remove() {} }), false);
	});
});

/* ───────────── 轴锁定 ───────────── */

describe('轴锁定', () => {
	/** 每 8ms 一个事件，模拟连续滑动；返回这段时间里解析出的平移量之和 */
	function swipe(p: GestureParser, t0: number, n: number, dx: number, dy: number) {
		let sx = 0;
		let sy = 0;
		for (let i = 0; i < n; i++) {
			const r = p.parse(fakeWheel(dx, dy), t0 + i * 8);
			sx += r.panX;
			sy += r.panY;
		}
		return { sx, sy, end: t0 + n * 8 };
	}
	const mk = () => new GestureParser({ ...DEFAULT_CONFIG, axisLock: true });

	it('近乎竖直的滑动锁到竖直，水平抖动被压掉', () => {
		const p = mk();
		const r = swipe(p, 0, 20, 0.6, 10.5);
		assert.equal(p.axis, 'y');
		assert.ok(Math.abs(r.sx) < 2, `水平残留 ${r.sx}`);
	});

	it('竖滑中途直接改成横滑，不用停下就能横向移动', () => {
		const p = mk();
		const a = swipe(p, 0, 20, 0.3, 10.5);
		assert.equal(p.axis, 'y');
		// 事件不断（序列不会重置），立刻转成横滑
		const b = swipe(p, a.end, 20, 10.5, 0.3);
		assert.equal(p.axis, 'x');
		assert.ok(Math.abs(b.sx) > 10.5 * 20 * 0.6, `横向只走了 ${b.sx}`);
	});

	it('竖滑中途转成斜滑，解锁后两个方向都跟手', () => {
		const p = mk();
		const a = swipe(p, 0, 20, 0.3, 10.5);
		const b = swipe(p, a.end, 20, 8.5, 8.5);
		assert.equal(p.axis, null);
		assert.ok(Math.abs(b.sx) > 8.5 * 20 * 0.6, `横向只走了 ${b.sx}`);
	});

	it('一开始就斜着滑：不锁定', () => {
		const p = mk();
		const r = swipe(p, 0, 20, 7.5, 9.5);
		assert.equal(p.axis, null);
		assert.ok(Math.abs(r.sx) > 7.5 * 20 * 0.9);
	});

	it('在临界角度附近不会来回切换（滞回）', () => {
		const p = mk();
		swipe(p, 0, 20, 0.3, 10.5);
		// 比例在进入阈值和退出阈值之间：保持锁定
		const ratio = DEFAULT_CONFIG.axisLockRatio * 1.2;
		swipe(p, 160, 30, 10 * ratio, 10);
		assert.equal(p.axis, 'y');
	});

	it('关掉轴锁定后什么都不压', () => {
		const p = new GestureParser({ ...DEFAULT_CONFIG, axisLock: false });
		const r = swipe(p, 0, 20, 0.6, 10.5);
		assert.ok(Math.abs(r.sx) > 0.6 * 20 * 0.9);
	});
});

describe('sanitizeConfig', () => {
	it('默认平移保留 1.6 倍位移，JS 滚轮弹簧半程响应约 35 毫秒', () => {
		const rig = makeRig();
		rig.engine.beginRaw({ x: 200, y: 200 }, canvasTarget as unknown as EventTarget);
		rig.engine.rawMotion('pan', 10, 0);
		rig.frames(120);
		assert.equal(rig.pans().reduce((sum, pan) => sum + pan[1], 0), 16);
		const s = new Smoother1D(smoothingToOmega(DEFAULT_CONFIG.smoothing));
		s.add(100);
		assert.ok(s.step(0.034) < 50);
		s.step(0.002);
		assert.ok(s.current > 50);
	});
	it('丢弃非法值并夹紧数值范围', () => {
		const c = sanitizeConfig({ panDirection: 'sideways', zoomMode: 'warp', smoothing: 5, panSensitivity: 'fast', unknown: 1 });
		assert.equal(c.panDirection, 'natural');
		assert.equal(c.zoomMode, 'continuous');
		assert.equal(c.smoothing, 0.95);
		assert.equal(c.panSensitivity, DEFAULT_CONFIG.panSensitivity);
		assert.equal((c as any).unknown, undefined);
	});
});

describe('助手自动启动', () => {
	function host(probe: () => Promise<unknown>, autoStart = true, key = '') {
		const urls: string[] = [];
		let launches = 0;
		let focused = true;
		let retry: (() => void) | undefined;
		let source!: Source;
		class Source {
			onopen?: () => void;
			onerror?: () => void;
			constructor(url: string) { urls.push(url); source = this; }
			close() {}
		}
		const win = Object.assign(new EventTarget(), { EventSource: Source, fetch: probe,
			document: Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focused }),
			setTimeout(cb: () => void) { retry = cb; return 1; },
			clearTimeout() { retry = undefined; },
		});
		const input = new NativeInput(win as unknown as Window, makeRig().engine, key, autoStart, () => launches++);
		return { input, urls, get launches() { return launches; }, get source() { return source; },
			retry: () => retry?.(), blur() { focused = false; win.dispatchEvent(new Event('blur')); } };
	}
	const offline = () => Promise.reject(new TypeError('connection refused'));
	it('桌面自动验证无需配对码，持续离线只请求启动一次', async () => {
		const h = host(offline);
		assert.ok(h.urls[0].endsWith('/v2/gestures'));
		h.source.onerror?.();
		await Promise.resolve();
		h.retry();
		h.source.onerror?.();
		await Promise.resolve();
		assert.equal(h.launches, 1);
		h.input.dispose();
	});
	it('旧配对路径仍能连接，助手在线但拒绝连接时不重复启动', async () => {
		const key = 'a'.repeat(32);
		const h = host(async () => ({ status: 404 }), true, key);
		assert.ok(h.urls[0].endsWith('/v1/' + key));
		h.source.onerror?.();
		await Promise.resolve();
		assert.equal(h.launches, 0);
		assert.match(h.input.status, /在线/);
		h.input.dispose();
	});
	it('失焦或卸载时放弃尚未返回的离线探测', async () => {
		for (const dispose of [false, true]) {
			let reject!: () => void;
			const h = host(() => new Promise((_r, fail) => { reject = fail; }));
			h.source.onerror?.();
			if (dispose) h.input.dispose(); else h.blur();
			reject();
			await Promise.resolve();
			assert.equal(h.launches, 0);
			h.input.dispose();
		}
	});
	it('手动模式及连接过的窗口尊重托盘退出', async () => {
		for (const auto of [false, true]) {
			const h = host(offline, auto);
			if (auto) h.source.onopen?.();
			h.source.onerror?.();
			await Promise.resolve();
			assert.equal(h.launches, 0);
			h.input.dispose();
		}
	});
});

describe('原始触点与 wheel 仲裁', () => {
	const target = canvasTarget as unknown as EventTarget;
	const at = { x: 321, y: 222 };
	it('不同刷新率下，同帧触点合并并保留小数，转向后不残留前一轴的位移', () => {
		for (const hz of [60, 120, 144]) {
			const rig = makeRig({ panSensitivity: 1, smoothing: 0.95 });
			rig.engine.beginRaw(at, target);
			for (const [x, y] of [[0, 0.375], [0, 0.375], [-0.5, 0], [0.25, 0]]) {
				rig.engine.rawMotion('pan', x / 2, y / 2);
				rig.engine.rawMotion('pan', x / 2, y / 2);
				const before = rig.pans().length;
				rig.frames(1, 1000 / hz);
				assert.deepEqual(rig.pans().slice(before), [['pan', x, y, at]]);
				assert.equal(rig.hasPendingFrame, false);
			}
			rig.frames(10);
			assert.equal(rig.engine.getStats().dragging, true);
			rig.engine.rawMotion('pan', -0.125, 0);
			rig.engine.endRaw();
			assert.deepEqual(rig.calls.slice(-2), [['pan', -0.125, 0, at], ['end']]);
			assert.equal(rig.hasPendingFrame, false);
		}
	});

	it('一帧内平移与捏合切换不丢末包，取消时丢弃尚未绘制的位移', () => {
		const rig = makeRig({ panSensitivity: 1 });
		rig.engine.beginRaw(at, target);
		rig.engine.rawMotion('pan', 0.5, 0);
		rig.engine.rawMotion('zoom', 0.125, 0);
		rig.engine.rawMotion('pan', 0, 0.25);
		rig.engine.cancelRaw();
		rig.frames(1);
		assert.deepEqual(rig.calls, [['pan', 0.5, 0, at], ['end'], ['zoom', -12.5, at]]);
	});

	it('合成拖动保留绝对坐标小数，整数 movement 与坐标跨过的像素一致', () => {
		class InputEvent {
			constructor(public type: string, public init: { clientX: number; movementX: number }) {}
			get clientX() { return Math.floor(this.init.clientX); }
		}
		class PointerInput extends InputEvent {
			get clientX() { return this.init.clientX; }
		}
		const events: InputEvent[] = [];
		const el = { dispatchEvent: (e: InputEvent) => events.push(e) };
		const synth = new SyntheticInput({ MouseEvent: InputEvent, PointerEvent: PointerInput } as unknown as Window);
		for (const dx of [0.375, 0.375, 0.375, -0.25]) synth.panBy(dx, 0, at, el);
		for (const type of ['pointermove', 'mousemove']) {
			assert.deepEqual(events.filter(e => e.type === type).map(e => e.clientX), [321.375, 321.75, 322.125, 321.875]);
		}
		assert.deepEqual(events.filter(e => e.type === 'mousemove').map(e => e.init.movementX), [0, 0, 1, -1]);
	});
	it('直线起步后立即转向，忽略系统锁轴位移和松手惯性', () => {
		const rig = makeRig({ panSensitivity: 1 });
		rig.engine.beginRaw(at, target);
		rig.engine.rawMotion('pan', 0, 20);
		rig.send({ deltaY: 20 });
		rig.frames(1);
		rig.engine.rawMotion('pan', 15, 0);
		rig.send({ deltaY: 10 });
		rig.engine.endRaw();
		for (let i = 0; i < 12; i++) {
			rig.frames(1);
			assert.ok(rig.send({ deltaY: 2 }).prevented);
		}
		rig.frames(150);
		assert.equal(rig.pans().reduce((sum, c) => sum + c[1], 0), 15);
		assert.equal(rig.pans().reduce((sum, c) => sum + c[2], 0), 20);
		assert.deepEqual(rig.pans()[0][3], at);
		assert.equal(rig.engine.getStats().duplicateWheels, 14);
		assert.equal(rig.hasPendingFrame, false);
	});

	it('没有指针历史时，用第一个 wheel 定位并补上已经到达的原始位移', () => {
		const rig = makeRig({ panSensitivity: 2, panInvertX: true });
		rig.engine.beginRaw(null, null);
		rig.engine.rawMotion('pan', 8, 10);
		rig.send({ deltaY: 15.5, clientX: at.x, clientY: at.y });
		rig.frames(120);
		assert.deepEqual(rig.pans()[0][3], at);
		assert.equal(rig.pans().reduce((sum, c) => sum + c[1], 0), -16);
		assert.equal(rig.pans().reduce((sum, c) => sum + c[2], 0), 20);
	});

	it('捏合使用缩放配置，操作画布外区域及鼠标滚轮放行', () => {
		const rig = makeRig({ zoomSensitivity: 2, zoomDirection: 'inverted' });
		rig.engine.beginRaw(at, treeTarget as unknown as EventTarget);
		rig.engine.rawMotion('zoom', 0.1, 0);
		assert.equal(rig.hasPendingFrame, false);
		rig.engine.beginRaw(at, target);
		rig.engine.rawMotion('zoom', 0.1, 0);
		assert.ok(rig.send({ ctrlKey: true, deltaY: -2 }).prevented);
		assert.equal(rig.send({ deltaY: 100 }).prevented, false);
		rig.frames(1);
		assert.deepEqual(rig.zooms(), [['zoom', 20, at]]);
		assert.equal(rig.pans().length, 0);
	});

	it('断开立即释放拖动，后续原始包失效，下一个 wheel 可用', () => {
		const rig = makeRig();
		rig.engine.beginRaw(at, target);
		rig.engine.rawMotion('pan', 20, 10);
		rig.frames(4);
		rig.engine.cancelRaw();
		assert.deepEqual(rig.calls.at(-1), ['end']);
		rig.engine.rawMotion('pan', 50, 0);
		assert.equal(rig.hasPendingFrame, false);
		assert.ok(rig.send({ deltaY: 10.5 }).prevented);
		assert.equal(rig.engine.getStats().handledPan, 2);
		rig.engine.cancelRaw(); // failed retry while JS is in use
		assert.equal(rig.hasPendingFrame, true);
	});

	it('丢失抬手报告时超时放行，关闭的手势仍交由 EDA', () => {
		const rig = makeRig({ zoomEnabled: false, panSensitivity: 1 });
		rig.engine.beginRaw(at, target);
		assert.equal(rig.send({ ctrlKey: true, deltaY: -4 }).prevented, false);
		rig.engine.rawMotion('zoom', 0.25, 0);
		assert.equal(rig.hasPendingFrame, false);
		rig.advance(400);
		assert.ok(rig.send({ deltaY: 10.5 }).prevented);
		assert.equal(rig.engine.getStats().duplicateWheels, 0);
		rig.engine.rawMotion('pan', 12, 0); // fingers merely rested: no fresh begin
		rig.frames(120);
		assert.equal(rig.pans().reduce((sum, c) => sum + c[1], 0), 12);
	});

	it('宿主失焦、重连、卸载后丢弃旧流的消息', () => {
		const streams: FakeSource[] = [];
		class FakeSource {
			onmessage: ((e: { data: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			closed = false;
			constructor() { streams.push(this); }
			close() { this.closed = true; }
			send(data: string) { this.onmessage?.({ data }); }
		}
		const original = globalThis.EventSource;
		globalThis.EventSource = FakeSource as unknown as typeof EventSource;
		let focused = true;
		const win = Object.assign(new EventTarget(), {
			EventSource: FakeSource,
			document: Object.assign(new EventTarget(), {
				hasFocus: () => focused, hidden: false, elementFromPoint: () => canvasTarget,
			}),
			setTimeout, clearTimeout,
		});
		const rig = makeRig();
		try {
			const input = new NativeInput(win as unknown as Window, rig.engine, 'a'.repeat(32));
			streams[0].send('b');
			rig.send({ deltaY: 3 });
			streams[0].send('p NaN 10');
			streams[0].send('p 4 5');
			assert.equal(rig.engine.getStats().rawMoves, 1);
			focused = false;
			win.dispatchEvent(new Event('blur'));
			assert.ok(streams[0].closed);
			assert.equal(rig.hasPendingFrame, false);
			focused = true;
			win.dispatchEvent(new Event('focus'));
			assert.equal(streams.length, 2);
			streams[0].send('b');
			streams[0].send('p 50 50');
			rig.send({ deltaY: 1.5 });
			assert.equal(rig.engine.getStats().rawMoves, 1);
			streams[1].onerror?.();
			assert.equal(input.status, '未连接，使用 JS');
			assert.ok(rig.hasPendingFrame, '重连失败不干扰正在进行的 JS 手势');
			input.dispose();
			win.dispatchEvent(new Event('focus'));
			assert.equal(streams.length, 2);
		}
		finally {
			if (original) globalThis.EventSource = original;
			else Reflect.deleteProperty(globalThis, 'EventSource');
		}
	});
});

/* ───────────── PCB 兼容：Shadow DOM / 叠层 / 跨帧合成 / 诊断拆分 ───────────── */

describe('PCB 兼容与诊断增强', () => {
	it('拦截 wheel 时调用 stopImmediatePropagation（JS 与原始去重分支）', () => {
		const rig = makeRig();
		let immediateStopped = 0;
		const ev1 = rig.send({ deltaY: 12.5, stopImmediatePropagation: () => { immediateStopped++; } } as unknown as Partial<IFakeEvent>);
		assert.equal(ev1.prevented, true);
		assert.equal(immediateStopped, 1);

		rig.engine.beginRaw({ x: 300, y: 200 }, canvasTarget as unknown as EventTarget);
		rig.engine.rawMotion('pan', 5, 0);
		const ev2 = rig.send({ deltaY: 4.2, stopImmediatePropagation: () => { immediateStopped++; } } as unknown as Partial<IFakeEvent>);
		assert.equal(ev2.prevented, true);
		assert.equal(immediateStopped, 2);
	});

	it('合并后的触摸板大整数位移（如 64）不误判为鼠标滚轮，且后续小数包能自纠', () => {
		const rig = makeRig({ axisLock: false });
		const coalesced = rig.send({ deltaY: 64, deltaX: 0, deltaMode: 0 });
		assert.equal(coalesced.prevented, true);
		assert.equal(rig.engine.getStats().handledPan, 1);
		assert.equal(rig.engine.getStats().passMouseWheel, 0);

		rig.advance(500);
		// 序列首包像鼠标滚轮（100），但紧接着同序列内出现典型触控板事件时自纠为平移
		const first = rig.send({ deltaY: 100, deltaX: 0, deltaMode: 0 });
		assert.equal(first.prevented, false);
		assert.equal(rig.engine.getStats().passMouseWheel, 1);
		rig.advance(16);
		const second = rig.send({ deltaY: 12.5, deltaX: 0, deltaMode: 0 });
		assert.equal(second.prevented, true);
		assert.equal(rig.engine.getStats().handledPan, 2);
	});

	it('Shadow DOM composedPath + shadowRoot.elementsFromPoint 命中画布并拦截表单控件', () => {
		const dispatchedOn: string[] = [];
		const makeEl = (tag: string, extra: Record<string, any> = {}) => {
			const el: any = {
				tagName: tag.toUpperCase(),
				id: extra.id || '',
				className: extra.className || '',
				parentElement: extra.parentElement ?? null,
				closest: (sel: string) => {
					const parts = sel.split(',').map(s => s.trim().toLowerCase());
					let cur: any = el;
					while (cur) {
						const t = String(cur.tagName || '').toLowerCase();
						if (parts.includes(t)) return cur;
						if (cur.role && parts.some(p => p.includes(`role="${cur.role}"`))) return cur;
						cur = cur.parentElement;
					}
					return null;
				},
				getRootNode: () => extra.root ?? doc,
				getBoundingClientRect: () => extra.rect ?? { left: 0, top: 0, width: 100, height: 100 },
				dispatchEvent: (e: any) => { dispatchedOn.push(`${el.tagName}:${e.type}`); return true; },
				querySelectorAll: () => [],
				...extra,
			};
			return el;
		};
		const doc: any = {
			defaultView: { getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible' }) },
			elementsFromPoint: () => [pcbHost, lightSibling, bodyEl],
		};
		const shadowRoot: any = {
			host: null as any,
			contains: (node: any) => node?.getRootNode?.() === shadowRoot,
			elementsFromPoint: () => [innerOverlay, innerCanvas, pcbHost, lightSibling, bodyEl],
		};
		const pcbHost = makeEl('PCB-EDITOR', { id: 'pcb', shadowRoot });
		shadowRoot.host = pcbHost;
		const lightSibling = makeEl('DIV', { className: 'under-sibling', ownerDocument: doc });
		const bodyEl = makeEl('BODY', { ownerDocument: doc });
		const innerOverlay = makeEl('DIV', { className: 'hud-layer', root: shadowRoot, ownerDocument: doc });
		const innerCanvas = makeEl('CANVAS', { id: 'webgl', rect: CANVAS_RECT, root: shadowRoot, ownerDocument: doc });
		const shadowInput = makeEl('INPUT', { root: shadowRoot, ownerDocument: doc });

		const rig = makeRig({ axisLock: false });
		const ev = rig.send({
			deltaY: 12.5,
			target: pcbHost,
			composedPath: () => [innerOverlay, shadowRoot, pcbHost, doc],
		} as unknown as Partial<IFakeEvent>);
		assert.equal(ev.prevented, true);
		rig.frames(10);
		const st = rig.engine.getStats();
		assert.equal(st.lastTarget, 'div.hud-layer');
		assert.equal(st.lastCanvas, 'canvas#webgl');
		assert.equal(st.lastCanvasVia, 'stack');
		assert.deepEqual(st.lastStack, ['div.hud-layer', 'canvas#webgl', 'pcb-editor#pcb', 'div.under-sibling', 'body']);

		// Shadow DOM 内的表单控件应放行并计入 passFormControl
		const evInput = rig.send({
			deltaY: 12.5,
			target: pcbHost,
			composedPath: () => [shadowInput, shadowRoot, pcbHost, doc],
		} as unknown as Partial<IFakeEvent>);
		assert.equal(evInput.prevented, false);
		assert.equal(rig.engine.getStats().passFormControl, 1);
	});

	it('深层覆盖层（>4 层）命中画布并保持覆盖层为派发目标；可滚动面板与弹窗保持放行', () => {
		const dispatchedTo: string[] = [];
		const makeNode = (tag: string, opts: Record<string, any> = {}) => {
			const node: any = {
				tagName: tag.toUpperCase(),
				id: opts.id || '',
				className: opts.className || '',
				parentElement: opts.parentElement ?? null,
				scrollHeight: opts.scrollHeight ?? 100,
				clientHeight: opts.clientHeight ?? 100,
				scrollWidth: opts.scrollWidth ?? 100,
				clientWidth: opts.clientWidth ?? 100,
				closest(sel: string) {
					const parts = sel.split(',').map(s => s.trim().toLowerCase());
					let cur: any = node;
					while (cur) {
						const t = String(cur.tagName || '').toLowerCase();
						if (parts.includes(t)) return cur;
						if (cur.role && parts.some(p => p.includes(`role="${cur.role}"`))) return cur;
						cur = cur.parentElement;
					}
					return null;
				},
				getBoundingClientRect: () => opts.rect ?? { left: 0, top: 0, width: 100, height: 100 },
				dispatchEvent: () => { dispatchedTo.push(node.id || node.tagName); return true; },
				querySelectorAll: (sel: string) => (opts.descendants && sel.includes('canvas') ? opts.descendants : []),
				...opts,
			};
			return node;
		};

		// 1) 无 elementsFromPoint 时，6 层祖先回退仍能找到 canvas 并派发给覆盖层 target
		const canvas = makeNode('CANVAS', { id: 'board', rect: CANVAS_RECT });
		const root6 = makeNode('DIV', { id: 'root6', descendants: [canvas] });
		let cur = root6;
		for (let i = 1; i <= 6; i++) {
			cur = makeNode('DIV', { id: `layer${i}`, parentElement: cur });
		}
		const synthCalls: unknown[] = [];
		let pendingCb: (() => void) | null = null;
		let nowMs = 1000;
		const rigNoEfp = new TouchPadEngine(
			{ ...DEFAULT_CONFIG, axisLock: false },
			{ panBy: (_dx, _dy, _at, t) => synthCalls.push(t), endPan() {}, zoom() {} },
			{ request: cb => { pendingCb = cb; }, cancel: () => { pendingCb = null; }, now: () => nowMs },
		);
		let wheelCb!: (e: any) => void;
		rigNoEfp.attach({ add: (_t, l) => { wheelCb = l; return 1; }, remove() {} });
		let prevented = false;
		wheelCb({
			deltaX: 0, deltaY: 10.5, deltaMode: 0, ctrlKey: false, isTrusted: true,
			clientX: 300, clientY: 200, target: cur,
			preventDefault: () => { prevented = true; }, stopPropagation() {},
		});
		assert.equal(prevented, true);
		nowMs += 16;
		(pendingCb as (() => void) | null)?.();
		assert.equal(synthCalls[0], cur);
		assert.equal(rigNoEfp.getStats().lastCanvasVia, 'ancestor');

		// 2) 有 elementsFromPoint 时：可滚动面板遮挡画布应放行
		let stack: any[] = [];
		const win = {
			getComputedStyle: (el: any) => ({
				overflowY: el.overflowY || 'visible',
				overflowX: el.overflowX || 'visible',
			}),
		};
		const doc: any = { defaultView: win, elementsFromPoint: () => stack };
		const scrollPanel = makeNode('DIV', {
			id: 'tree-scroll', overflowY: 'auto', scrollHeight: 500, clientHeight: 200, ownerDocument: doc,
		});
		const panelItem = makeNode('DIV', { id: 'tree-item', parentElement: scrollPanel, ownerDocument: doc });
		const popupTree = makeNode('DIV', { id: 'popup', role: 'tree', ownerDocument: doc });
		const popupItem = makeNode('DIV', { id: 'popup-item', parentElement: popupTree, ownerDocument: doc });
		const webglCanvas = makeNode('CANVAS', { id: 'webgl', rect: CANVAS_RECT, ownerDocument: doc });
		const rig = makeRig();

		stack = [panelItem, scrollPanel, webglCanvas];
		const evScroll = rig.send({ deltaY: 10.5, target: panelItem });
		assert.equal(evScroll.prevented, false);
		assert.equal(rig.engine.getStats().passNotCanvas, 1);

		stack = [popupItem, popupTree, webglCanvas];
		const evPopup = rig.send({ deltaY: 10.5, target: popupItem });
		assert.equal(evPopup.prevented, false);
		assert.equal(rig.engine.getStats().passNotCanvas, 2);

		// 无遮挡叠层则直接命中，且派发目标为覆盖层元素
		const overlay = makeNode('DIV', { id: 'hud', ownerDocument: doc });
		stack = [overlay, webglCanvas];
		const evHit = rig.send({ deltaY: 10.5, target: overlay });
		assert.equal(evHit.prevented, true);
		assert.equal(rig.engine.getStats().lastCanvasVia, 'stack');

		// 也验证 SVG 覆盖层下有大 canvas 时，经由 svg-over-canvas 命中且仍派发到内部 target
		const svgOverlay = makeNode('SVG', { id: 'svg-overlay', rect: CANVAS_RECT, ownerDocument: doc });
		const svgShape = makeNode('G', { id: 'svg-shape', parentElement: svgOverlay, ownerDocument: doc });
		stack = [svgShape, svgOverlay, webglCanvas];
		const evSvg = rig.send({ deltaY: 10.5, target: svgShape });
		assert.equal(evSvg.prevented, true);
		assert.equal(rig.engine.getStats().lastCanvas, 'canvas#webgl');
		assert.equal(rig.engine.getStats().lastCanvasVia, 'svg-over-canvas');
	});

	it('resetStats / recordInterrupt / 原始拒绝原因拆分计数', () => {
		const rig = makeRig();
		const iframeEl = { tagName: 'IFRAME', closest: (s: string) => (s.includes('iframe') ? iframeEl : null) };
		rig.engine.beginRaw({ x: 200, y: 200 }, iframeEl as unknown as EventTarget);
		rig.engine.beginRaw({ x: 200, y: 200 }, treeTarget as unknown as EventTarget);
		const inputEl = { tagName: 'INPUT', closest: (s: string) => (s.includes('input') ? inputEl : null) };
		rig.engine.beginRaw({ x: 200, y: 200 }, inputEl as unknown as EventTarget);
		rig.engine.recordInterrupt('pointerdown');

		let st = rig.engine.getStats();
		assert.equal(st.rawBeginCount, 3);
		assert.equal(st.rawRejectedIframe, 1);
		assert.equal(st.rawRejectedNotCanvas, 1);
		assert.equal(st.rawRejectedForm, 1);
		assert.equal(st.interruptCount, 1);
		assert.equal(st.lastInterruptType, 'pointerdown');

		rig.engine.resetStats();
		st = rig.engine.getStats();
		assert.equal(st.attached, true);
		assert.equal(st.rawBeginCount, 0);
		assert.equal(st.rawRejectedIframe, 0);
		assert.equal(st.interruptCount, 0);
		assert.equal(st.lastInterruptType, '');
		assert.equal(st.lastTarget, '');
	});

	it('SyntheticInput 跨 iframe realm 构造事件、保持 down/up 为 MouseEvent、支持右键拖拽及右键菜单抑制', () => {
		function makeRealm() {
			const listeners = new Map<string, Set<(ev: any) => void>>();
			let nextTimer = 1;
			const timers = new Map<number, () => void>();
			class BaseEvent {
				defaultPrevented = false;
				constructor(public type: string, public init: Record<string, any>) {}
				preventDefault() { this.defaultPrevented = true; }
				stopPropagation() {}
				stopImmediatePropagation() {}
			}
			class MouseEv extends BaseEvent {}
			class PointerEv extends MouseEv {}
			class WheelEv extends BaseEvent {}
			const win: any = {
				MouseEvent: MouseEv,
				PointerEvent: PointerEv,
				WheelEvent: WheelEv,
				addEventListener: (type: string, fn: (ev: any) => void) => {
					if (!listeners.has(type)) listeners.set(type, new Set());
					listeners.get(type)!.add(fn);
				},
				removeEventListener: (type: string, fn: (ev: any) => void) => {
					listeners.get(type)?.delete(fn);
				},
				dispatch: (type: string, extra: Record<string, any> = {}) => {
					const ev = new MouseEv(type, extra);
					Object.assign(ev, extra);
					for (const fn of listeners.get(type) ?? []) fn(ev);
					return ev;
				},
				setTimeout: (cb: () => void) => { const id = nextTimer++; timers.set(id, cb); return id; },
				clearTimeout: (id: number) => { timers.delete(id); },
				flushTimers: () => { for (const [id, cb] of [...timers]) { timers.delete(id); cb(); } },
			};
			return { win, MouseEv, PointerEv, WheelEv };
		}

		const top = makeRealm();
		const child = makeRealm();
		const fired: any[] = [];
		let connected = true;
		const childCanvas: any = {
			tagName: 'CANVAS',
			id: 'pcb-canvas',
			className: '',
			get isConnected() { return connected; },
			ownerDocument: { defaultView: child.win },
			dispatchEvent: (ev: any) => {
				fired.push(ev);
				return ev.type !== 'wheel'; // 模拟 wheel 被 EDA 阻止默认行为
			},
		};

		const synth = new SyntheticInput(top.win as unknown as Window, 'right');
		synth.panBy(0.5, 0, { x: 100, y: 120 }, childCanvas);
		const downMouse = fired.find(e => e.type === 'mousedown');
		const moveMouse = fired.find(e => e.type === 'mousemove');
		assert.ok(downMouse instanceof child.MouseEv && !(downMouse instanceof child.PointerEv));
		assert.equal(downMouse.init.button, 2);
		assert.equal(downMouse.init.buttons, 2);
		assert.equal(downMouse.init.view, child.win);
		assert.ok(moveMouse instanceof child.PointerEv);

		// 拖拽期间 contextmenu 被抑制
		assert.equal(child.win.dispatch('contextmenu').defaultPrevented, true);

		synth.endPan();
		const upMouse = fired.find(e => e.type === 'mouseup');
		assert.ok(upMouse instanceof child.MouseEv && !(upMouse instanceof child.PointerEv));
		assert.equal(upMouse.init.button, 2);

		// 松手后 200ms 窗口内仍抑制，超时后放开
		assert.equal(child.win.dispatch('contextmenu').defaultPrevented, true);
		child.win.flushTimers();
		assert.equal(child.win.dispatch('contextmenu').defaultPrevented, false);

		// 再次拖拽后，遇到非右键点击也立刻解除抑制
		synth.panBy(1, 0, { x: 100, y: 120 }, childCanvas);
		synth.endPan();
		assert.equal(child.win.dispatch('contextmenu').defaultPrevented, true);
		child.win.dispatch('mousedown', { button: 0 });
		assert.equal(child.win.dispatch('contextmenu').defaultPrevented, false);

		synth.zoom(-10, { x: 100, y: 120 }, childCanvas);
		const diag = synth.getDiagnostics();
		assert.equal(diag.panButton, 'right');
		assert.equal(diag.lastTarget, 'canvas#pcb-canvas');
		assert.equal(diag.lastTargetInChildFrame, true);
		assert.equal(diag.lastPanPrevented, false);
		assert.equal(diag.lastZoomPrevented, true);

		// 元素卸载后安全收尾，不抛错且不再派发
		synth.setPanButton('middle');
		synth.panBy(1, 0, { x: 100, y: 120 }, childCanvas);
		assert.equal(synth.isDragging, true);
		connected = false;
		const before = fired.length;
		synth.panBy(5, 0, { x: 100, y: 120 }, childCanvas);
		assert.equal(synth.isDragging, false);
		assert.equal(fired.length, before);
	});
});
