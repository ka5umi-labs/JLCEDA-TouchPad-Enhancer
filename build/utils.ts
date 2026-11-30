import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import ignore from 'ignore';
import JSZip from 'jszip';

export const VALID_CATEGORIES = [
	'Schematic',
	'Symbol',
	'PCB',
	'Footprint',
	'Panel',
	'Library',
	'Project',
	'Other',
] as const;

export const MAX_LOGO_BYTES = 5 * 1024 * 1024;

export interface IImageMeta {
	format: 'png' | 'jpeg';
	width: number;
	height: number;
}

export interface IMarketplaceValidationResult {
	errors: Array<string>;
	warnings: Array<string>;
}

/** 将多行字符串拆分成字符串数组 */
export function multiLineStrToArray(str: string): Array<string> {
	return str.split(/[\r\n]+/);
}

/** 检查 UUID 是否合法（32 位小写字母数字） */
export function testUuid(uuid?: string): uuid is string {
	const regExp = /^[a-z0-9]{32}$/;
	if (uuid && uuid !== '00000000000000000000000000000000') {
		return regExp.test(uuid.trim());
	}
	return false;
}

/** 获取正确的 UUID，非法则生成新的 */
export function fixUuid(uuid?: string): string {
	uuid = uuid?.trim() || undefined;
	if (testUuid(uuid)) {
		return uuid.trim();
	}
	return crypto.randomUUID().replaceAll('-', '');
}

/** 获取要打包的文件列表 */
export function getPackageFileList(rootDir: string): Array<string> {
	const filepathListWithoutFilter = fs.readdirSync(rootDir, { encoding: 'utf-8', recursive: true });
	const edaignoreFile = path.join(rootDir, '.edaignore');
	const edaignoreListWithoutResolve = fs.existsSync(edaignoreFile)
		? multiLineStrToArray(fs.readFileSync(edaignoreFile, { encoding: 'utf-8' }))
		: [];
	const edaignoreList: Array<string> = [];
	for (const edaignoreLine of edaignoreListWithoutResolve) {
		if (!edaignoreLine.trim()) {
			continue;
		}
		if (edaignoreLine.endsWith('/') || edaignoreLine.endsWith('\\')) {
			edaignoreList.push(edaignoreLine.slice(0, edaignoreLine.length - 1));
		}
		else {
			edaignoreList.push(edaignoreLine);
		}
	}
	const edaignore = ignore().add(edaignoreList);
	const filepathListWithoutResolve = edaignore.filter(filepathListWithoutFilter);
	const fileList: Array<string> = [];
	for (const filepath of filepathListWithoutResolve) {
		if (fs.lstatSync(path.join(rootDir, filepath)).isFile()) {
			fileList.push(filepath.replace(/\\/g, '/'));
		}
	}
	return fileList;
}

/** 打包扩展为 eext 文件 */
export async function packageExtension(rootDir: string, outputPath: string): Promise<void> {
	const fileList = getPackageFileList(rootDir);

	const zip = new JSZip();
	for (const file of fileList) {
		zip.file(file, fs.readFileSync(path.join(rootDir, file)));
	}

	const content = await zip.generateAsync({
		type: 'nodebuffer',
		streamFiles: true,
		compression: 'DEFLATE',
		compressionOptions: { level: 9 },
	});
	await fs.ensureDir(path.dirname(outputPath));
	await fs.writeFile(outputPath, content);
}

const TEXT_EXTENSIONS = new Set(['.json', '.md', '.html', '.js', '.txt']);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NAME_RE = /^[a-z0-9-]{5,30}$/;
const PHONE_RE = /(?<![0-9a-fA-F])1[3-9]\d{9}(?![0-9a-fA-F])/;
const WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\s"'<>]+/i;
const MAC_USER_PATH_RE = /\/Users\/[^\s"'<>]+/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const JPEG_SOF_MARKERS = new Set([
	0xC0, 0xC1, 0xC2, 0xC3,
	0xC5, 0xC6, 0xC7,
	0xC9, 0xCA, 0xCB,
	0xCD, 0xCE, 0xCF,
]);

function normalizeRelPath(relPath: string): string {
	return relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)\r\n]+)\)/g;
const HTML_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

function extractReadmeImageTargets(markdown: string): Array<string> {
	const targets: Array<string> = [];
	for (const match of markdown.matchAll(MD_IMAGE_RE)) {
		let raw = match[1].trim();
		if (raw.startsWith('<') && raw.includes('>')) {
			raw = raw.slice(1, raw.indexOf('>')).trim();
		}
		else {
			raw = raw.split(/\s+/)[0] ?? '';
		}
		if (raw) {
			targets.push(raw);
		}
	}
	for (const match of markdown.matchAll(HTML_IMG_SRC_RE)) {
		const raw = (match[1] ?? match[2] ?? '').trim();
		if (raw) {
			targets.push(raw);
		}
	}
	return targets;
}

/** 解析 PNG 或 JPEG 图片格式与像素尺寸；非支持格式或损坏文件返回 null */
export function readImageMeta(buf: Buffer): IImageMeta | null {
	if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIGNATURE) && buf.toString('ascii', 12, 16) === 'IHDR') {
		const width = buf.readUInt32BE(16);
		const height = buf.readUInt32BE(20);
		if (width > 0 && height > 0) {
			return { format: 'png', width, height };
		}
		return null;
	}

	if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
		let offset = 2;
		while (offset + 1 < buf.length) {
			while (offset < buf.length && buf[offset] === 0xFF) {
				offset++;
			}
			if (offset >= buf.length) {
				break;
			}
			const marker = buf[offset++];
			if (marker === 0x00 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0xD8) {
				continue;
			}
			if (marker === 0xD9 || marker === 0xDA) {
				break;
			}
			if (offset + 2 > buf.length) {
				break;
			}
			const segLen = buf.readUInt16BE(offset);
			if (segLen < 2 || offset + segLen > buf.length) {
				break;
			}
			if (JPEG_SOF_MARKERS.has(marker)) {
				if (segLen < 7) {
					return null;
				}
				const height = buf.readUInt16BE(offset + 3);
				const width = buf.readUInt16BE(offset + 5);
				if (width > 0 && height > 0) {
					return { format: 'jpeg', width, height };
				}
				return null;
			}
			offset += segLen;
		}
	}

	return null;
}

/** 按嘉立创EDA扩展广场发布规范校验打包内容与元数据 */
export function validateExtensionForMarketplace(
	rootDir: string,
	extensionConfig: Record<string, unknown>,
	fileList: ReadonlyArray<string>,
): IMarketplaceValidationResult {
	const errors: Array<string> = [];
	const warnings: Array<string> = [];
	const fileSet = new Set(fileList.map((f) => normalizeRelPath(f)));

	// 1. 必填元数据字段
	const name = typeof extensionConfig.name === 'string' ? extensionConfig.name.trim() : '';
	if (!name) {
		errors.push('extension.json 缺少必填字段 name');
	}
	else if (!NAME_RE.test(name)) {
		errors.push(`extension.json 的 name ("${name}") 不符合规范（仅限 5~30 位小写字母 a-z、数字 0-9 与连字符 -）`);
	}

	const uuid = typeof extensionConfig.uuid === 'string' ? extensionConfig.uuid : '';
	if (!testUuid(uuid)) {
		errors.push('extension.json 缺少有效的 32 位小写字母数字 uuid');
	}

	const displayName = typeof extensionConfig.displayName === 'string' ? extensionConfig.displayName.trim() : '';
	if (!displayName) {
		errors.push('extension.json 缺少必填字段 displayName');
	}

	const description = typeof extensionConfig.description === 'string' ? extensionConfig.description.trim() : '';
	if (!description) {
		errors.push('extension.json 缺少必填字段 description');
	}

	const version = typeof extensionConfig.version === 'string' ? extensionConfig.version.trim() : '';
	if (!version || !SEMVER_RE.test(version)) {
		errors.push('extension.json 缺少有效的语义化版本号 version');
	}

	const license = typeof extensionConfig.license === 'string' ? extensionConfig.license.trim() : '';
	if (!license) {
		errors.push('extension.json 缺少必填字段 license');
	}

	// 2. 分类 categories
	const rawCategories = extensionConfig.categories;
	const categories = typeof rawCategories === 'string'
		? (rawCategories.trim() ? [rawCategories.trim()] : [])
		: (Array.isArray(rawCategories) ? rawCategories.filter((c): c is string => typeof c === 'string' && c.trim().length > 0) : []);
	if (categories.length === 0) {
		errors.push('extension.json 必须至少填写一个扩展分类 (categories)');
	}
	else {
		const validSet = new Set<string>(VALID_CATEGORIES);
		for (const category of categories) {
			if (!validSet.has(category)) {
				errors.push(`extension.json 的 categories 包含无效分类 "${category}"，允许值为: ${VALID_CATEGORIES.join(', ')}`);
			}
		}
	}

	// 3. 入口文件 entry
	const entry = typeof extensionConfig.entry === 'string' ? extensionConfig.entry.trim() : '';
	if (!entry) {
		errors.push('extension.json 缺少必填字段 entry');
	}
	else {
		const normalizedEntry = normalizeRelPath(entry);
		const candidates = normalizedEntry.endsWith('.js')
			? [normalizedEntry]
			: [normalizedEntry, `${normalizedEntry}.js`];
		const matched = candidates.find((candidate) => fileSet.has(candidate));
		if (!matched) {
			errors.push(`extension.json 指定的入口文件 "${entry}" 未包含在打包文件中`);
		}
		else {
			const fullEntryPath = path.join(rootDir, matched);
			if (!fs.existsSync(fullEntryPath) || fs.statSync(fullEntryPath).size === 0) {
				errors.push(`入口文件 "${matched}" 不存在或内容为空`);
			}
		}
	}

	// 4. 图标 images.logo
	const images = extensionConfig.images && typeof extensionConfig.images === 'object'
		? extensionConfig.images as Record<string, unknown>
		: null;
	const logo = images && typeof images.logo === 'string' ? images.logo.trim() : '';
	if (!logo) {
		errors.push('extension.json 缺少自定义图标路径 images.logo');
	}
	else {
		const logoRel = normalizeRelPath(logo);
		const logoFull = path.join(rootDir, logoRel);
		if (!fileSet.has(logoRel) || !fs.existsSync(logoFull)) {
			errors.push(`自定义图标 "${logo}" 不存在或未包含在打包文件中`);
		}
		else {
			const buf = fs.readFileSync(logoFull);
			if (buf.length === 0) {
				errors.push(`自定义图标 "${logoRel}" 文件为空`);
			}
			else if (buf.length > MAX_LOGO_BYTES) {
				errors.push(`自定义图标 "${logoRel}" 大小 (${(buf.length / (1024 * 1024)).toFixed(2)} MiB) 超过 5 MiB 上限`);
			}
			const meta = readImageMeta(buf);
			if (!meta) {
				errors.push(`自定义图标 "${logoRel}" 必须为有效的 PNG 或 JPEG 图片`);
			}
			else {
				if (meta.width !== meta.height) {
					warnings.push(`自定义图标 "${logoRel}" 尺寸为 ${meta.width}x${meta.height}，建议使用 1:1 比例`);
				}
				if (meta.width < 500 || meta.height < 500) {
					warnings.push(`自定义图标 "${logoRel}" 尺寸为 ${meta.width}x${meta.height}，建议不少于 500x500 像素`);
				}
			}
		}
	}

	// 5. README.md 及演示图片/GIF
	const readmeFull = path.join(rootDir, 'README.md');
	if (!fileSet.has('README.md') || !fs.existsSync(readmeFull)) {
		errors.push('打包文件中缺少 README.md（请检查 .edaignore 是否误忽略了 README.md）');
	}
	else {
		const readmeText = fs.readFileSync(readmeFull, 'utf-8');
		if (readmeText.trim().length === 0) {
			errors.push('README.md 内容不能为空，需详细说明扩展的功能及使用方法');
		}
		else {
			const imageTargets = extractReadmeImageTargets(readmeText);
			if (imageTargets.length === 0) {
				warnings.push('README.md 中未检测到功能演示图或 GIF，扩展广场审核建议至少包含一张演示图或 GIF');
			}
			else {
				for (const rawTarget of imageTargets) {
					if (/^(?:https?:|data:)/i.test(rawTarget)) {
						continue;
					}
					const cleanTarget = rawTarget.split(/[?#]/)[0] ?? '';
					const relTarget = normalizeRelPath(cleanTarget);
					const fullTarget = path.join(rootDir, relTarget);
					if (!relTarget || !fileSet.has(relTarget) || !fs.existsSync(fullTarget) || fs.statSync(fullTarget).size === 0) {
						errors.push(`README.md 引用的演示图片 "${rawTarget}" 未包含在打包文件中或文件为空`);
					}
				}
			}
		}
	}

	// 6. CHANGELOG.md
	const changelogFull = path.join(rootDir, 'CHANGELOG.md');
	if (fs.existsSync(changelogFull)) {
		if (!fileSet.has('CHANGELOG.md')) {
			errors.push('根目录存在 CHANGELOG.md 但未包含在打包文件中');
		}
		else if (fs.readFileSync(changelogFull, 'utf-8').trim().length === 0) {
			errors.push('CHANGELOG.md 内容不能为空');
		}
	}
	else {
		warnings.push('根目录缺少 CHANGELOG.md，建议记录版本更新日志');
	}

	// 7. 隐私信息扫描（手机号、个人用户路径）
	for (const rel of fileSet) {
		const ext = path.extname(rel).toLowerCase();
		if (!TEXT_EXTENSIONS.has(ext)) {
			continue;
		}
		const full = path.join(rootDir, rel);
		if (!fs.existsSync(full)) {
			continue;
		}
		const text = fs.readFileSync(full, 'utf-8');
		if (PHONE_RE.test(text)) {
			errors.push(`文件 "${rel}" 中检测到疑似电话号码等个人隐私信息`);
		}
		if (WIN_USER_PATH_RE.test(text) || MAC_USER_PATH_RE.test(text)) {
			errors.push(`文件 "${rel}" 中检测到疑似本机用户目录路径等隐私信息`);
		}
	}

	// 8. package.json 版本一致性
	const pkgFull = path.join(rootDir, 'package.json');
	if (fs.existsSync(pkgFull)) {
		try {
			const pkg = fs.readJsonSync(pkgFull) as Record<string, unknown>;
			if (typeof pkg.version === 'string' && version && pkg.version.trim() !== version) {
				warnings.push(`package.json 版本 (${pkg.version}) 与 extension.json 版本 (${version}) 不一致`);
			}
		}
		catch {
			// ignore malformed package.json
		}
	}

	return { errors, warnings };
}
