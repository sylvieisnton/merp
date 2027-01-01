import { ts } from "ts-morph";
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { build, transform } from "esbuild";
import { SourceEdits } from "./edits.js";
import { emptyMap, type NameMap } from "./names.js";
import { createSelector, javascript, sourceCode } from "./paths.js";
import { nameStyle, transformModules, type TransformOptions } from "./transform.js";
import { rewriteWasm } from "./wasm.js";
export { rewriteWasm } from "./wasm.js";
export { transformModules, type Rename, type TransformOptions } from "./transform.js";
export { rewriteCalls, type NameMap } from "./names.js";

export interface ObfuscateOptions extends TransformOptions {
	wasm?: boolean;
	targets?: string[];
	outDir?: string;
	mapFile?: string;
	useMap?: string;
	input?: "auto" | "source" | "compiled";
	bundle?: boolean;
	platform?: "browser" | "node" | "neutral";
	external?: string[];
}

const excluded = new Set(["node_modules", "temp-types-build", "src", "tests", "test"]);
const sourceExcluded = new Set(["node_modules", "coverage", "temp-types-build", "dist", "build", "obfuscated"]);

async function inputs(target: string, mode: ObfuscateOptions["input"], outDir: string) {
	if ((await stat(target)).isFile()) {
		if (mode === "compiled" && !javascript.test(target)) throw new Error(`Expected compiled JavaScript: ${target}`);
		if (!sourceCode.test(target) || /\.d\.[cm]?ts$/.test(target)) throw new Error(`Expected JavaScript or TypeScript: ${target}`);
		return [target];
	}
	async function collect(source: boolean, allOutput = false) {
		const files: string[] = [];
		async function walk(directory: string, inOutput: boolean) {
			for (const entry of await readdir(directory, { withFileTypes: true })) {
				if (entry.isSymbolicLink() || (entry.isDirectory() && entry.name === ".git") ||
					(source ? sourceExcluded.has(entry.name) : excluded.has(entry.name))) continue;
				const filename = path.join(directory, entry.name);
				if (filename === outDir || /\.d\.[cm]?ts$/.test(filename) || /\.map$/.test(filename)) continue;
				const output = source || inOutput || entry.name === "dist" || entry.name === "build";
				if (entry.isDirectory()) await walk(filename, output);
				else if (output) files.push(filename);
			}
		}
		await walk(target, allOutput || ["dist", "build"].includes(path.basename(target)));
		return files;
	}
	let files = await collect(mode === "source");
	if (mode !== "source" && !files.some(file => sourceCode.test(file))) {
		files = await collect(mode !== "compiled", true);
	}
	if (!files.some(file => sourceCode.test(file))) throw new Error(`No JavaScript or TypeScript in ${target}.`);
	return files.sort();
}

async function discoverPackages(files: string[], targets: string[], map: NameMap) {
	const checked = new Set<string>();
	const modules = new Set(map.modules);
	for (const file of files) {
		let directory = path.dirname(file);
		while (!checked.has(directory) && targets.some(target => directory === target || directory.startsWith(target + path.sep))) {
			checked.add(directory);
			try {
				const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
				if (manifest.name) modules.add(manifest.name);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			directory = path.dirname(directory);
		}
	}
	map.modules = [...modules];
}

async function loadModules(files: string[], preserveSource: boolean, included?: Set<string>) {
	return Object.fromEntries(await Promise.all(files.map(async file => {
		const code = await readFile(file, "utf8");
		if (preserveSource || javascript.test(file) || (included && !included.has(file))) return [file, code] as const;
		const extension = path.extname(file).slice(1).toLowerCase();
		const compiled = await transform(code, {
			loader: extension === "tsx" || extension === "jsx" ? extension : "ts",
			sourcefile: file, target: "esnext", jsx: "automatic",
			format: extension === "cts" ? "cjs" : undefined,
		});
		return [file, compiled.code] as const;
	})));
}

export async function obfuscate(options: ObfuscateOptions = {}) {
	nameStyle(options.style);
	if (options.input && !["auto", "source", "compiled"].includes(options.input)) throw new Error("Input must be auto, source or compiled.");
	const targets = await Promise.all((options.targets ?? ["."])
		.map(target => realpath(path.resolve(target))));
	const outDir = path.resolve(options.outDir ?? "obfuscated");
	if (new Set(targets.map(target => path.basename(target))).size !== targets.length)
		throw new Error("Input target names must be unique.");
	for (const target of targets) {
		if (outDir === target || target.startsWith(outDir + path.sep))
			throw new Error("Output must be separate from the inputs.");
	}
	if (options.bundle && options.include !== undefined) throw new Error("Selective obfuscation requires unbundled input; omit --bundle.");
	const preserveSource = options.preserveSource ?? (options.input === "source" && !options.bundle);
	if (preserveSource && options.bundle) throw new Error("Bundling requires compiling source; disable preserveSource or omit --bundle.");
	const groups = await Promise.all(targets.map(target => inputs(target, options.input ?? "auto", outDir)));
	const roots = new Map<string, string>();
	for (const [index, files] of groups.entries()) {
		for (const file of files) {
			if (roots.has(file)) throw new Error("Input targets overlap.");
			roots.set(file, targets[index]);
		}
	}
	const jsFiles: string[] = [];
	const assets: string[] = [];
	for (const file of roots.keys()) {
		if (sourceCode.test(file)) jsFiles.push(file);
		else if (!options.bundle) assets.push(file);
	}
	const selected = createSelector(options.include, file => {
		const root = roots.get(file)!;
		return root === file ? path.basename(file) : path.relative(root, file);
	});
	const included = options.include && new Set(jsFiles.filter(selected));
	if (included?.size === 0) throw new Error("Include paths matched no JavaScript or TypeScript files.");
	const nameMap: NameMap = options.useMap ? JSON.parse(await readFile(options.useMap, "utf8")) : emptyMap();
	await discoverPackages(jsFiles, targets, nameMap);

	let modules: Record<string, string>;
	const assetBytes = new Map<string, Uint8Array>();
	if (options.bundle) {
		const bundled = await build({
			entryPoints: jsFiles, outdir: outDir, bundle: true, write: false,
			platform: options.platform ?? "browser", format: "esm", target: "esnext",
			external: options.external, loader: { ".svg": "file", ".png": "file", ".jpg": "file", ".wasm": "file" }
		});
		modules = {};
		for (const file of bundled.outputFiles) {
			if (javascript.test(file.path)) modules[file.path] = file.text;
			else {
				assets.push(file.path);
				assetBytes.set(file.path, file.contents);
			}
		}
	} else {
		modules = await loadModules(jsFiles, preserveSource, included);
	}
	function relative(filename: string) {
		if (options.bundle) return path.relative(outDir, filename);
		const target = roots.get(filename)!;
		return path.join(path.basename(target), path.relative(target, filename));
	}
	const { transformed, filenames, renames, rewriteReference } = transformModules(
		modules, { ...options, include: included && [...included], preserveSource }, nameMap, relative, assets,
	);
	const mapFilename = path.resolve(options.mapFile ?? path.join(outDir, "rename-map.json"));
	const outputs = new Set<string>();
	for (const file of filenames.values()) outputs.add(path.join(outDir, file));
	if (roots.has(mapFilename) || filenames.has(mapFilename) || outputs.has(mapFilename))
		throw new Error("Rename map cannot overwrite JavaScript or assets.");
	const obsolete = new Set<string>();
	for (const file of filenames.keys()) obsolete.add(path.join(outDir, relative(file)));
	try {
		const previous: NameMap = JSON.parse(await readFile(mapFilename, "utf8"));
		for (const file of Object.values(previous.files ?? {})) {
			const filename = path.resolve(outDir, file);
			if (filename.startsWith(outDir + path.sep)) obsolete.add(filename);
		}
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	const directories = new Set<string>();
	async function writeOutput(filename: string, contents: string | Uint8Array) {
		const directory = path.dirname(filename);
		if (!directories.has(directory)) {
			await mkdir(directory, { recursive: true });
			directories.add(directory);
		}
		await writeFile(filename, contents);
	}
	for (const file of transformed) {
		await writeOutput(path.join(outDir, filenames.get(file.filename)!), file.text);
	}
	for (const asset of assets) {
		const filename = path.join(outDir, filenames.get(asset)!);
		const bytes = assetBytes.get(asset) ?? await readFile(asset);
		const content = options.wasm && asset.endsWith(".wasm") ? rewriteWasm(bytes, nameMap) :
			rewriteAsset(asset, bytes, value => rewriteReference(value, asset));
		await writeOutput(filename, content);
	}
	for (const old of obsolete) {
		if (old !== mapFilename && !outputs.has(old)) await rm(old, { force: true });
	}
	await writeOutput(mapFilename, JSON.stringify(nameMap, null, 2) + "\n");
	return { outDir, files: included?.size ?? transformed.length, assets: assets.length, renames, nameMap, mapFile: mapFilename };
}

function rewriteAsset(filename: string, bytes: Uint8Array, rewrite: (value: string) => string) {
	if (!/\.(?:html?|css|json|webmanifest|xml|svg)$/i.test(filename)) return bytes;
	const compressed = bytes[0] === 0x1f && bytes[1] === 0x8b;
	const buffer = compressed ? gunzipSync(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const text = buffer.toString("utf8");
	const updated = path.basename(filename) === "package.json"
		? rewritePackageReferences(text, rewrite) : rewriteAssetReferences(text, rewrite);
	if (updated === text) return bytes;
	return compressed ? gzipSync(updated) : updated;
}

function rewritePackageReferences(text: string, rewrite: (value: string) => string) {
	const source = ts.parseJsonText("package.json", text);
	const statement = source.statements[0];
	if (!statement || !ts.isExpressionStatement(statement) || !ts.isObjectLiteralExpression(statement.expression)) return text;
	const pathFields = new Set(["main", "module", "types", "typings", "bin", "exports", "imports", "browser", "files", "directories", "man"]);
	const edits = new SourceEdits(source);
	function values(node: ts.Node, script = false, moduleTarget = false) {
		if (ts.isPropertyAssignment(node)) return values(node.initializer, script, moduleTarget);
		if (ts.isStringLiteral(node)) {
			const value = script ? node.text.replace(/[^\s"'`;&|()]+/g, token =>
				/\.[cm]?[jt]sx?$/.test(token) ? rewrite(token) : token)
				: moduleTarget && !node.text.startsWith("./") ? node.text : rewrite(node.text);
			if (value !== node.text) edits.replace(node, JSON.stringify(value));
			return;
		}
		ts.forEachChild(node, child => { values(child, script, moduleTarget); });
	}
	for (const property of statement.expression.properties) {
		if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name)) continue;
		const field = property.name.text;
		if (pathFields.has(field) || field === "scripts")
			values(property.initializer, field === "scripts", field === "exports" || field === "imports");
	}
	return edits.apply();
}

function rewriteAssetReferences(text: string, rewrite: (value: string) => string) {
	text = text.replace(/(["'`])([^"'`\r\n]*)\1/g, (match, quote, value) => {
		const updated = rewrite(value);
		return updated === value ? match : quote + updated + quote;
	});
	return text.replace(/(\b(?:src|href)\s*=\s*)([^\s"'`=<>]+)|url\(\s*([^\s"'`)]+)\s*\)/gi,
		(match, attribute, value, url) => attribute ? attribute + rewrite(value) : "url(" + rewrite(url) + ")");
}
