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
import { Smoother1D, smoothingToOmega } from '../src/core/smoothing';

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
		const rig = makeRig({ axisLock: false });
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
		const rig = makeRig({ axisLock: false });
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

describe('sanitizeConfig', () => {
	it('丢弃非法值并夹紧数值范围', () => {
		const c = sanitizeConfig({ panDirection: 'sideways', zoomMode: 'warp', smoothing: 5, panSensitivity: 'fast', unknown: 1 });
		assert.equal(c.panDirection, 'natural');
		assert.equal(c.zoomMode, 'continuous');
		assert.equal(c.smoothing, 0.95);
		assert.equal(c.panSensitivity, DEFAULT_CONFIG.panSensitivity);
		assert.equal((c as any).unknown, undefined);
	});
});
