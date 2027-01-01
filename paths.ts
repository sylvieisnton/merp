import { createHash } from "node:crypto";
import path from "node:path";
import type { NameMap } from "./names.js";
import type { TransformOptions } from "./transform.js";
import { randomWord } from "./words.js";

export const javascript = /\.(?:js|mjs|cjs)$/i;
export const sourceCode = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

function outputExtension(filename: string) {
	if (/\.c[jt]s$/i.test(filename)) return ".cjs";
	if (/\.m[jt]s$/i.test(filename)) return ".mjs";
	return ".js";
}

export function createSelector(includes: string[] | undefined, relative: (file: string) => string) {
	const prefixes = new Set(includes?.map(include => {
		const normalized = path.normalize(include);
		return normalized === path.parse(normalized).root ? normalized : normalized.replace(/[\\/]$/, "");
	}));
	if (!includes || prefixes.has(".")) return () => true;
	const hasRelative = [...prefixes].some(prefix => !path.isAbsolute(prefix));
	function matches(file: string) {
		while (!prefixes.has(file)) {
			const parent = path.dirname(file);
			if (parent === file) return false;
			file = parent;
		}
		return true;
	}
	return (file: string) => matches(file) || (hasRelative && matches(relative(file)));
}

export function planFiles(
	originals: Map<string, string>, selected: Set<string>,
	options: TransformOptions, nameMap: NameMap,
) {
	const filenames = new Map<string, string>();
	const basenames = new Map<string, string>();
	nameMap.files ??= {};
	for (const [original, generated] of Object.entries(nameMap.files)) {
		if (original !== generated) basenames.set(path.basename(original), path.basename(generated));
	}
	const used = new Set(basenames.values());
	if (options.style === "word") for (const file of originals.keys()) used.add(path.basename(file));
	function newFilename(basename: string, extension: string) {
		if (options.style !== "word") return "_0x" + createHash("sha256")
			.update(`${options.seed ?? "merp"}:file:${basename}`).digest("hex").slice(0, 16) + extension;
		for (let attempt = 0; attempt < 10000; attempt++) {
			const word = randomWord(options.seed === undefined ? undefined : `${options.seed}:file:${basename}:${attempt}`);
			const candidate = word + extension;
			if (/^[a-z]+$/.test(word) && !used.has(candidate)) return candidate;
		}
		throw new Error("Could not generate a unique word filename.");
	}
	for (const [filename, original] of originals) {
		const compile = selected.has(filename) && !options.preserveSource;
		const extension = compile ? outputExtension(filename) : path.extname(filename);
		const rename = options.renameFiles !== false &&
			(selected.has(filename) || (options.include === undefined && filename.endsWith(".wasm")));
		let destination = compile ? original.replace(/\.[^.]+$/, extension) : original;
		if (rename) {
			const basename = path.basename(filename);
			const previous = basenames.get(basename);
			const generated = previous && selected.has(filename)
				? previous.replace(/\.[^.]+$/, extension) : previous ?? newFilename(basename, extension);
			used.add(generated);
			basenames.set(basename, generated);
			destination = path.join(path.dirname(original), generated);
		}
		nameMap.files[original] = destination;
		filenames.set(filename, destination);
	}
	if (new Set(filenames.values()).size !== filenames.size) throw new Error("Renamed filenames collide.");
	return filenames;
}

function resolveFile(files: Map<string, string>, resolved: string, moduleSpecifier: boolean) {
	if (files.has(resolved)) return resolved;
	for (const extension of extensions) {
		const file = resolved + extension;
		if (files.has(file)) return file;
		if (moduleSpecifier) {
			const index = path.join(resolved, "index" + extension);
			if (files.has(index)) return index;
		}
	}
	if (/\.[cm]?js$/.test(resolved)) {
		const ts = resolved.replace(/js$/, "ts");
		if (files.has(ts)) return ts;
		if (resolved.endsWith(".js")) {
			if (files.has(ts + "x")) return ts + "x";
			if (files.has(resolved + "x")) return resolved + "x";
		}
	}
}

function urlPath(file: string) {
	return file.split(path.sep).join("/");
}

function indexSuffixes(originals: Map<string, string>) {
	const suffixes = new Map<string, string | null>();
	for (const [file, original] of originals) {
		const value = urlPath(original);
		for (let start = 0; start < value.length;) {
			const suffix = value.slice(start);
			suffixes.set(suffix, suffixes.has(suffix) ? null : file);
			const slash = value.indexOf("/", start);
			if (slash < 0) break;
			start = slash + 1;
		}
	}
	return suffixes;
}

export function createReferenceRewriter(
	originals: Map<string, string>, filenames: Map<string, string>, preserveSource: boolean,
) {
	let suffixes: ReturnType<typeof indexSuffixes> | undefined;
	return (value: string, source: string, moduleSpecifier = false) => {
		if (moduleSpecifier && !value.startsWith(".") && !path.isAbsolute(value)) return value;
		if (!moduleSpecifier && !/[./\\]/.test(value)) return value;
		if (/\s|["'`]/.test(value) || /^[a-z][\w+.-]*:/i.test(value) || value.startsWith("//")) return value;
		const match = /^([^?#]+)([?#].*)?$/.exec(value);
		if (!match) return value;
		const [, pathname, suffix = ""] = match;
		if (!moduleSpecifier && (pathname === "." || pathname === ".." || pathname.endsWith("/"))) return value;
		const resolved = path.resolve(path.dirname(source), pathname);
		const matched = resolveFile(filenames, resolved, moduleSpecifier);
		if (matched) {
			const destination = filenames.get(matched)!;
			if (destination === originals.get(matched)) return value;
			let rewritten = urlPath(path.relative(path.dirname(filenames.get(source)!), destination));
			if (preserveSource && moduleSpecifier) {
				const originalExtension = path.extname(pathname);
				if (!originalExtension) rewritten = rewritten.replace(/\.[^.]+$/, "");
				else if (javascript.test(pathname) && !javascript.test(destination)) rewritten = rewritten.replace(/\.[^.]+$/, originalExtension);
			}
			if (!rewritten.startsWith(".")) rewritten = "./" + rewritten;
			return rewritten + suffix;
		}
		if (pathname.startsWith(".")) return value;
		suffixes ??= indexSuffixes(originals);
		const url = pathname.replace(/^\//, "");
		const file = suffixes.get(url);
		if (!file) return value;
		const destination = urlPath(filenames.get(file)!);
		const offset = urlPath(originals.get(file)!).length - url.length;
		return (pathname.startsWith("/") ? "/" : "") + destination.slice(offset) + suffix;
	};
}
