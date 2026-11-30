import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
	getPackageFileList,
	MAX_LOGO_BYTES,
	readImageMeta,
	validateExtensionForMarketplace,
} from '../build/utils';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makePng(width: number, height: number): Buffer {
	const buf = Buffer.alloc(24);
	Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write('IHDR', 12, 'ascii');
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

function makeJpeg(width: number, height: number): Buffer {
	return Buffer.from([
		0xFF, 0xD8, // SOI
		0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, // APP0 dummy
		0xFF, 0xC0, 0x00, 0x0B, 0x08, // SOF0
		(height >> 8) & 0xFF, height & 0xFF,
		(width >> 8) & 0xFF, width & 0xFF,
		0x03, 0x01, 0x11, 0x00,
		0xFF, 0xD9, // EOI
	]);
}

function makeValidExtensionConfig(): Record<string, unknown> {
	return {
		name: 'demo-extension',
		uuid: '6fbd1fce148f4239980478b637668ee8',
		displayName: '示例扩展',
		description: '用于验证扩展广场打包规范的测试扩展',
		version: '1.0.0',
		license: 'Apache-2.0',
		categories: ['PCB', 'Other'],
		images: {
			logo: './images/logo.png',
		},
		entry: './dist/index',
	};
}

function withTempWorkspace(run: (dir: string) => void): void {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jlceda-ext-test-'));
	try {
		fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'dist/index.js'), 'export function activate() {}\n', 'utf-8');
		fs.writeFileSync(path.join(dir, 'images/logo.png'), makePng(512, 512));
		fs.writeFileSync(path.join(dir, 'README.md'), '# 示例扩展\n\n详细功能与使用说明。\n\n![演示](./images/logo.png)\n', 'utf-8');
		fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# 更新日志\n\n## [1.0.0]\n- 初始版本\n', 'utf-8');
		fs.writeFileSync(path.join(dir, 'extension.json'), JSON.stringify(makeValidExtensionConfig(), null, '\t'), 'utf-8');
		fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-extension', version: '1.0.0' }), 'utf-8');
		run(dir);
	}
	finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe('readImageMeta', () => {
	it('正确解析 PNG 和 JPEG 宽高并拒绝无效数据', () => {
		assert.deepEqual(readImageMeta(makePng(512, 512)), { format: 'png', width: 512, height: 512 });
		assert.deepEqual(readImageMeta(makeJpeg(640, 480)), { format: 'jpeg', width: 640, height: 480 });
		assert.equal(readImageMeta(Buffer.from('not-an-image')), null);
	});
});

describe('项目打包清单与扩展广场规范校验', () => {
	it('真实项目根目录通过扩展广场全量校验且打包清单符合预期', () => {
		const extConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'extension.json'), 'utf-8')) as Record<string, unknown>;
		const fileList = getPackageFileList(REPO_ROOT);

		for (const required of [
			'extension.json',
			'README.md',
			'CHANGELOG.md',
			'LICENSE',
			'dist/index.js',
			'images/logo.png',
			'images/demo.gif',
			'images/settings-panel.png',
			'images/diagnostics-panel.png',
		]) {
			assert.ok(fileList.includes(required), `打包列表应包含 ${required}`);
		}
		for (const ignored of ['.edaignore', 'package.json', 'tsconfig.json']) {
			assert.ok(!fileList.includes(ignored), `打包列表不应包含 ${ignored}`);
		}
		assert.ok(!fileList.some((f) => f.startsWith('src/') || f.startsWith('test/') || f.startsWith('native/')));

		const result = validateExtensionForMarketplace(REPO_ROOT, extConfig, fileList);
		assert.deepEqual(result.errors, []);
		assert.deepEqual(result.warnings, []);
	});

	it('校验必填字段、分类与入口文件缺失场景', () => {
		withTempWorkspace((dir) => {
			const cfg = makeValidExtensionConfig();
			cfg.name = 'Bad_Name';
			cfg.uuid = 'invalid-uuid';
			cfg.displayName = '   ';
			cfg.description = '';
			cfg.version = 'not-semver';
			cfg.license = '';
			cfg.categories = ['UnknownCategory'];
			const files = ['extension.json', 'README.md', 'CHANGELOG.md', 'images/logo.png'];
			const res = validateExtensionForMarketplace(dir, cfg, files);
			assert.ok(res.errors.some((e) => e.includes('name')));
			assert.ok(res.errors.some((e) => e.includes('uuid')));
			assert.ok(res.errors.some((e) => e.includes('displayName')));
			assert.ok(res.errors.some((e) => e.includes('description')));
			assert.ok(res.errors.some((e) => e.includes('version')));
			assert.ok(res.errors.some((e) => e.includes('license')));
			assert.ok(res.errors.some((e) => e.includes('UnknownCategory')));
			assert.ok(res.errors.some((e) => e.includes('入口文件')));
		});
	});

	it('校验自定义图标格式、尺寸比例与 5 MiB 大小限制', () => {
		withTempWorkspace((dir) => {
			const cfg = makeValidExtensionConfig();
			const files = ['extension.json', 'README.md', 'CHANGELOG.md', 'dist/index.js', 'images/logo.png'];

			// 非 1:1 且小于 500x500 -> warning
			fs.writeFileSync(path.join(dir, 'images/logo.png'), makePng(300, 200));
			const warnRes = validateExtensionForMarketplace(dir, cfg, files);
			assert.deepEqual(warnRes.errors, []);
			assert.ok(warnRes.warnings.some((w) => w.includes('1:1')));
			assert.ok(warnRes.warnings.some((w) => w.includes('500x500')));

			// 超过 5 MiB -> error
			const oversized = Buffer.concat([makePng(512, 512), Buffer.alloc(MAX_LOGO_BYTES)]);
			fs.writeFileSync(path.join(dir, 'images/logo.png'), oversized);
			const sizeErrRes = validateExtensionForMarketplace(dir, cfg, files);
			assert.ok(sizeErrRes.errors.some((e) => e.includes('5 MiB')));

			// 无效图片格式 -> error
			fs.writeFileSync(path.join(dir, 'images/logo.png'), Buffer.from('plain text'));
			const fmtErrRes = validateExtensionForMarketplace(dir, cfg, files);
			assert.ok(fmtErrRes.errors.some((e) => e.includes('PNG 或 JPEG')));
		});
	});

	it('校验 README.md、CHANGELOG.md 与 package.json 版本一致性', () => {
		withTempWorkspace((dir) => {
			const cfg = makeValidExtensionConfig();

			// README.md 未打包 -> error
			const noReadme = validateExtensionForMarketplace(dir, cfg, ['extension.json', 'dist/index.js', 'images/logo.png', 'CHANGELOG.md']);
			assert.ok(noReadme.errors.some((e) => e.includes('README.md')));

			// CHANGELOG.md 磁盘存在但被忽略 -> error
			const ignoredChangelog = validateExtensionForMarketplace(dir, cfg, ['extension.json', 'dist/index.js', 'images/logo.png', 'README.md']);
			assert.ok(ignoredChangelog.errors.some((e) => e.includes('CHANGELOG.md')));

			// 磁盘无 CHANGELOG.md 且 package.json 版本不一致 -> warning
			fs.unlinkSync(path.join(dir, 'CHANGELOG.md'));
			fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-extension', version: '0.9.0' }), 'utf-8');
			const warnRes = validateExtensionForMarketplace(dir, cfg, ['extension.json', 'dist/index.js', 'images/logo.png', 'README.md']);
			assert.deepEqual(warnRes.errors, []);
			assert.ok(warnRes.warnings.some((w) => w.includes('CHANGELOG.md')));
			assert.ok(warnRes.warnings.some((w) => w.includes('package.json')));
		});
	});

	it('检测隐私信息且不误报正常 UUID', () => {
		withTempWorkspace((dir) => {
			const cfg = makeValidExtensionConfig();
			const files = ['extension.json', 'README.md', 'CHANGELOG.md', 'dist/index.js', 'images/logo.png'];

			// 仅含正常 UUID 不应误报
			const clean = validateExtensionForMarketplace(dir, cfg, files);
			assert.deepEqual(clean.errors, []);

			// 含手机号或本机用户路径应拦截
			fs.writeFileSync(path.join(dir, 'README.md'), '# 说明\n\n![演示](./images/logo.png)\n\n联系：13812345678\n路径：C:\\Users\\demo\\project\n', 'utf-8');
			const dirty = validateExtensionForMarketplace(dir, cfg, files);
			assert.ok(dirty.errors.some((e) => e.includes('电话号码')));
			assert.ok(dirty.errors.some((e) => e.includes('用户目录路径')));
		});
	});

	it('校验 README.md 功能演示图引用存在性与无图警告', () => {
		withTempWorkspace((dir) => {
			const cfg = makeValidExtensionConfig();
			const files = ['extension.json', 'README.md', 'CHANGELOG.md', 'dist/index.js', 'images/logo.png'];

			// 无演示图 -> warning
			fs.writeFileSync(path.join(dir, 'README.md'), '# 示例扩展\n\n仅文字说明。\n', 'utf-8');
			const noImg = validateExtensionForMarketplace(dir, cfg, files);
			assert.deepEqual(noImg.errors, []);
			assert.ok(noImg.warnings.some((w) => w.includes('功能演示图')));

			// 引用缺失本地图片 -> error
			fs.writeFileSync(path.join(dir, 'README.md'), '# 示例扩展\n\n![演示](./images/missing.gif)\n', 'utf-8');
			const missingImg = validateExtensionForMarketplace(dir, cfg, files);
			assert.ok(missingImg.errors.some((e) => e.includes('missing.gif')));
		});
	});
});
