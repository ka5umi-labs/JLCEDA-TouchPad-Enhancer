import path from 'node:path';
import fs from 'fs-extra';
import ignore from 'ignore';
import JSZip from 'jszip';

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
