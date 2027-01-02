import { createHash } from 'node:crypto';
import { randomWord } from './words.js';
import type { Plugin } from 'vite';
import { nameStyle, transformModules, type TransformOptions } from './transform.js';
import { emptyMap, identifier, quote, type NameMap } from './names.js';
import { rewriteWasm } from './wasm.js';
import {
	type BlockPattern,
	type DomNamesOptions,
	type ObfuscationOptions,
	dropConsole,
	hideBuiltinProxyReferences,
	hideCssNames,
	hideHtmlCssNames,
	obfuscatedName,
	obfuscateStrings,
	renameCssClasses,
	renameCssIds,
	renameHtmlClasses,
	renameSourceClasses,
	renameSourceDomNames,
	scrambleAlphabet,
	scrambleCssContent,
	scrambleFont,
	scrambledFont,
} from './obfuscation.js';

export type { BlockPattern, DomNamesOptions, ObfuscationOptions };
export type { Node } from './obfuscation.js';
export {
	children,
	dropConsole,
	isNode,
	nameOf,
	parseProgram,
	encodeString,
	hideBuiltinProxyReferences,
	hideCssNames,
	hideHtmlCssNames,
	obfuscatedName,
	obfuscateStrings,
	renameCssClasses,
	renameHtmlClasses,
	renameSourceClasses,
	scrambleAlphabet,
	scrambleCssContent,
	scrambleFont,
	scrambledFont,
} from './obfuscation.js';

export interface MerpPluginOptions
	extends Omit<TransformOptions, 'preserveSource' | 'include'>,
		ObfuscationOptions {
	emitMap?: boolean | string;
	nameMap?: NameMap | (() => Promise<NameMap>);
	wasm?: boolean;
	phase?: 'renderChunk' | 'generateBundle';
	sourceFile?: RegExp;
	dependencyFile?: RegExp;
	styleFile?: RegExp;
	virtualModules?: Record<string, string | (() => string | Promise<string>)>;
}

function normalizeId(id: string): string {
	return id.replaceAll('\\', '/');
}

export default function merp(options: MerpPluginOptions = {}): Plugin {
	const style = nameStyle(options.style);
	const seed = options.seed ?? 'merp';
	if (options.preservePublicNames === false && options.phase !== 'generateBundle')
		throw new Error('merp: renaming public names requires phase: "generateBundle".');
	let map = emptyMap();
	let counter = 0;
	const names = new Map<string, string>();
	const occupied = new Set<string>();
	const virtualModules = new Map(
		Object.entries(options.virtualModules ?? {}).map(([id, code]) => [normalizeId(id), code]),
	);
	const sourceFile = options.sourceFile ?? /\.(?:[cm]?ts|tsx)(?:$|\?)/;
	const dependencyFile = options.dependencyFile ?? /\/node_modules\/.*\.m?js(?:$|\?)/;
	const styleFile = options.styleFile ?? /\.s?css(?:$|\?)/;
	const obfuscation: ObfuscationOptions = {
		blockedWords: options.blockedWords,
		blockedProperties: options.blockedProperties,
		excludedNames: options.excludedNames,
		encodedIdentifiers: options.encodedIdentifiers,
		hideProxy: options.hideProxy,
		stripConsole: options.stripConsole,
		renameClasses: options.renameClasses,
		scrambleCssContent: options.scrambleCssContent,
		domNames: options.domNames,
		cssReplacements: options.cssReplacements,
		maxHiddenLength: options.maxHiddenLength,
	};
	const classRename = (name: string) => randomWord(`${seed}:class:${name}`);
	const idRename = (name: string) => randomWord(`${seed}:id:${name}`);
	const scrambleMap = scrambleAlphabet(seed);
	const cssReplacements = options.cssReplacements ?? [];
	function obfuscateCss(css: string): string {
		let output = css;
		if (obfuscation.renameClasses !== false)
			output = renameCssClasses(output, classRename);
		if (obfuscation.domNames)
			output = renameCssIds(output, obfuscation.domNames, idRename);
		if (obfuscation.scrambleCssContent !== false)
			output = scrambleCssContent(output, scrambleMap);
		return hideCssNames(output, cssReplacements);
	}
	function obfuscateHtml(html: string): string {
		return html.replace(
			/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
			(_match, open: string, css: string, close: string) =>
				`${open}${obfuscateCss(css)}${close}`,
		);
	}

	function filename(original: string) {
		if (names.has(original)) return names.get(original)!;
		let name: string;
		do {
			name =
				style === 'word'
					? randomWord(
							options.seed === undefined
								? undefined
								: `${options.seed}:file:${counter++}:${original}`,
						)
					: '_0x' +
						createHash('sha256')
							.update(`${options.seed ?? 'merp'}:${counter++}:${original}`)
							.digest('hex')
							.slice(0, 16);
		} while (!/^[a-z_][a-z0-9_]*$/i.test(name) || occupied.has(name));
		occupied.add(name);
		names.set(original, name);
		return name;
	}

	function transform(code: string, filename: string, reserve = options.reserve) {
		return transformModules(
			{ ['/' + filename]: code },
			{
				...options,
				renameFiles: false,
				preservePublicNames: true,
				preserveSource: false,
				reserve,
			},
			map,
		).transformed[0]!.text;
	}

	return {
		name: 'merp',
		apply: 'build',
		enforce: 'post',
		configResolved(config) {
			if (config.build.sourcemap)
				throw new Error('merp: disable build.sourcemap; obfuscation changes source positions.');
		},
		async buildStart() {
			const previous =
				typeof options.nameMap === 'function' ? await options.nameMap() : options.nameMap;
			map = previous ? structuredClone(previous) : emptyMap();
			counter = 0;
			names.clear();
			occupied.clear();
		},
		async resolveId(id) {
			const normalized = normalizeId(id);
			if (virtualModules.has(normalized)) return normalized;
		},
		async load(id) {
			const normalized = normalizeId(id);
			if (!virtualModules.has(normalized)) return;
			const value = virtualModules.get(normalized)!;
			return typeof value === 'function' ? await value() : value;
		},
		transform: {
			order: 'pre',
			handler(code, id) {
				const normalized = normalizeId(id);
				if (virtualModules.has(normalized)) return null;
				if (styleFile.test(id)) return null;
				const dependency = dependencyFile.test(id);
				const own = sourceFile.test(id) && !dependency;
				if (!own && !dependency) return null;
				let output = code;
				if (own && obfuscation.renameClasses !== false)
					output = renameSourceClasses(output, id, classRename);
				if (obfuscation.stripConsole !== false) output = dropConsole(output, id);
				if (own && obfuscation.domNames)
					output = renameSourceDomNames(output, id, obfuscation.domNames, seed);
				output = obfuscateStrings(output, id, obfuscation, seed);
				return output === code ? null : { code: output, map: null };
			},
		},
		transformIndexHtml: {
			order: 'pre',
			handler(html) {
				return obfuscation.renameClasses !== false
					? renameHtmlClasses(html, classRename)
					: html;
			},
		},
		outputOptions(output) {
			if (options.renameFiles === false) return null;
			const extension = output.format === 'cjs' ? '.cjs' : '.js';
			return {
				...output,
				entryFileNames: (chunk) => `assets/${filename(chunk.name)}-[hash]${extension}`,
				chunkFileNames: (chunk) => `assets/${filename(chunk.name)}-[hash]${extension}`,
				assetFileNames: (asset) =>
					`assets/${filename(asset.names[0] ?? 'asset')}-[hash][extname]`,
			};
		},
		renderChunk(code, chunk) {
			if (options.phase === 'generateBundle') return null;
			const markers = new Set(code.match(/\b__(?:VITE|vite)[A-Za-z0-9_]*\b/g) ?? []);
			let transformed = transform(code, chunk.fileName, [
				...(options.reserve ?? []),
				...markers,
			]);
			if (options.escapeCharacters === false) return { code: transformed, map: null };
			for (const marker of new Set(code.match(/!~\{[^}]+\}~/g) ?? []))
				transformed = transformed.replaceAll(quote(marker).slice(1, -1), marker);
			for (const marker of markers) {
				transformed = transformed
					.replaceAll(identifier(marker), marker)
					.replaceAll(quote(marker).slice(1, -1), marker);
			}
			return { code: transformed, map: null };
		},
		augmentChunkHash() {
			if (options.phase === 'generateBundle')
				return JSON.stringify([options, map.globals, map.api, map.properties]);
		},
		generateBundle: {
			order: 'post',
			handler(_output, bundle) {
				if (options.phase === 'generateBundle') {
					const chunks = Object.values(bundle).filter((output) => output.type === 'chunk');
					const modules = Object.fromEntries(
						chunks.map((chunk) => ['/' + chunk.fileName, chunk.code]),
					);
					const { transformed } = transformModules(
						modules,
						{
							...options,
							renameFiles: false,
							preservePublicNames: options.preservePublicNames ?? true,
						},
						map,
						(file) => file.slice(1),
					);
					for (const [index, chunk] of chunks.entries())
						chunk.code = transformed[index].text;
				}
				for (const output of Object.values(bundle)) {
					if (output.type === 'chunk') {
						let code = obfuscateStrings(
							output.code,
							`/${output.fileName}`,
							obfuscation,
							seed,
						);
						if (obfuscation.hideProxy !== false)
							code = hideBuiltinProxyReferences(code, seed);
						output.code = code;
					} else if (output.fileName.endsWith('.css')) {
						output.source = obfuscateCss(String(output.source));
					} else if (/\.(?:html|js|json|webmanifest)$/.test(output.fileName)) {
						let source = obfuscateHtml(String(output.source));
						if (obfuscation.hideProxy !== false)
							source = hideBuiltinProxyReferences(source, seed);
						output.source = source;
					}
				}
				map.files = {};
				for (const [file, output] of Object.entries(bundle)) {
					if (options.wasm && output.type === 'asset' && file.endsWith('.wasm')) {
						if (typeof output.source === 'string')
							throw new Error('merp: expected binary WebAssembly asset.');
						output.source = rewriteWasm(output.source, map);
					}
					const original =
						output.type === 'chunk'
							? (output.facadeModuleId ?? output.name)
							: (output.names[0] ?? file);
					map.files[original] = file;
				}
				if (options.emitMap)
					this.emitFile({
						type: 'asset',
						fileName:
							typeof options.emitMap === 'string'
								? options.emitMap
								: 'rename-map.json',
						source: JSON.stringify(map, null, 2) + '\n',
					});
			},
		},
	};
}
export { merp };
