import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import esbuild from 'esbuild';

import extensionConfig from '../extension.json' with { type: 'json' };
import common from './esbuild.common.ts';

const root = path.resolve(import.meta.dirname, '..');

/** 把 src/hook.ts 打包后内联进 iframe/hook.html（iframe 只加载单个 HTML，不递归解析外部脚本） */
async function buildHook(): Promise<void> {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/hook.ts')],
		bundle: true,
		write: false,
		platform: 'browser',
		format: 'iife',
		target: 'es2020',
		define: { __VERSION__: JSON.stringify(extensionConfig.version) },
	});
	const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
	const template = fs.readFileSync(path.join(root, 'src/hook.html'), 'utf-8');
	fs.mkdirSync(path.join(root, 'iframe'), { recursive: true });
	fs.writeFileSync(path.join(root, 'iframe/hook.html'), template.replace('/*__HOOK_SCRIPT__*/', () => js));
}

(async () => {
	const ctx = await esbuild.context(common as any);
	if (process.argv.includes('--watch')) {
		await buildHook();
		await ctx.watch();
	}
	else {
		await ctx.rebuild();
		await buildHook();
		process.exit();
	}
})();
