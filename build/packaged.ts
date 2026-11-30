import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';

import extensionConfig from '../extension.json' with { type: 'json' };

import { fixUuid, getPackageFileList, packageExtension, testUuid, validateExtensionForMarketplace } from './utils.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 主逻辑 */
async function main() {
	// 首次打包时固化 UUID，避免每次构建产生不同标识导致 EDA 视为不同扩展
	if (!testUuid(extensionConfig.uuid)) {
		const newExtensionConfig = { ...extensionConfig };
		newExtensionConfig.uuid = fixUuid(extensionConfig.uuid);
		fs.writeJsonSync(path.join(__dirname, '../extension.json'), newExtensionConfig, {
			spaces: '\t',
			EOL: '\n',
			encoding: 'utf-8',
		});
		console.log(`Generated extension UUID: ${newExtensionConfig.uuid}`);
		extensionConfig.uuid = newExtensionConfig.uuid;
	}

	const rootDir = path.join(__dirname, '../');
	const fileList = getPackageFileList(rootDir);
	const validation = validateExtensionForMarketplace(rootDir, extensionConfig, fileList);
	for (const warning of validation.warnings) {
		console.warn(`[marketplace-check][warn] ${warning}`);
	}
	if (validation.errors.length > 0) {
		for (const err of validation.errors) {
			console.error(`[marketplace-check][error] ${err}`);
		}
		throw new Error(`Extension marketplace validation failed with ${validation.errors.length} error(s).`);
	}

	const extensionName = extensionConfig.name ?? 'extension';
	const extensionVersion = extensionConfig.version ?? '1.0.0';
	const outputPath = path.join(__dirname, 'dist', `${extensionName}_v${extensionVersion}.eext`);

	await packageExtension(rootDir, outputPath);
	const size = fs.statSync(outputPath).size;
	console.log(`Packaging complete: ${outputPath} (${(size / 1024).toFixed(1)} KB, ${fileList.length} files: ${fileList.join(', ')})`);
}

main().catch((err) => {
	console.error('Packaging failed:', err);
	process.exit(1);
});
