import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { parseSync } from 'vite';
import { transformModules } from './transform.js';
import { randomWord } from './words.js';

export interface Node {
	readonly type: string;
	readonly start: number;
	readonly end: number;
	readonly [key: string]: unknown;
}

interface Edit {
	readonly end: number;
	readonly text: string;
}

function nodeName(node: Node): string {
	return typeof node.name === 'string' ? node.name : '';
}

type Rename = (name: string) => string;

export type BlockPattern = string | RegExp;

export interface DomNamesOptions {
	ids?: string[];
	idPrefixes?: string[];
	popupIds?: string[];
	actions?: string[];
	events?: string[];
	eventCallees?: string[];
	eventFiles?: RegExp[];
	idAttributes?: string[];
	actionAttributes?: string[];
	markers?: RegExp;
}

export interface ObfuscationOptions {
	blockedWords?: BlockPattern[];
	blockedProperties?: BlockPattern[];
	excludedNames?: string[];
	encodedIdentifiers?: Record<string, string>;
	hideProxy?: boolean;
	stripConsole?: boolean;
	renameClasses?: boolean;
	scrambleCssContent?: boolean;
	domNames?: DomNamesOptions;
	cssReplacements?: ReadonlyArray<readonly [string, string]>;
	maxHiddenLength?: number;
}

export function isNode(value: unknown): value is Node {
	return typeof value === 'object' && value !== null && 'type' in value;
}

export function children(node: Node): Node[] {
	return Object.values(node).flat().filter(isNode);
}

export function nameOf(node: unknown): string {
	if (!isNode(node)) return '';
	if (typeof node.name === 'string') return node.name;
	if (typeof node.value === 'string') return node.value;
	return nameOf(node.property);
}

export function parseProgram(id: string, code: string): Node {
	const { program, errors } = parseSync(id, code);
	if (errors.length > 0) throw new Error(`Could not parse ${id}: ${errors[0]?.message}`);
	return program as unknown as Node;
}

function applyEdits(code: string, edits: ReadonlyMap<number, Edit>): string {
	let output = code;
	for (const [start, { end, text }] of [...edits].sort(([a], [b]) => b - a)) {
		output = output.slice(0, start) + text + output.slice(end);
	}
	return output;
}

function testPattern(pattern: BlockPattern, value: string): boolean {
	if (typeof pattern === 'string') return value.toLowerCase().includes(pattern.toLowerCase());
	pattern.lastIndex = 0;
	return pattern.test(value);
}

function matches(patterns: readonly BlockPattern[], value: string): boolean {
	return patterns.some((pattern) => testPattern(pattern, value));
}

function wordName(seed: string, scope: string, name: string): string {
	return randomWord(`${seed}:${scope}:${name}`);
}

const generatedNames = new Map<string, string>();

export function obfuscatedName(seed: string, key: string): string {
	const cacheKey = `${seed}:${key}`;
	const cached = generatedNames.get(cacheKey);
	if (cached) return cached;
	const result = transformModules(
		{ 'name.js': 'const n = 0;' },
		{
			seed: `${seed}:name:${key}`,
			style: 'word',
			renameFiles: false,
			preservePublicNames: false,
			escapeCharacters: false,
		},
	);
	const name = result.renames[0]?.obfuscated;
	if (!name) throw new Error(`Could not generate a name for ${key}.`);
	generatedNames.set(cacheKey, name);
	return name;
}

export function encodeString(value: string, seed = 'merp'): string {
	const key = createHash('sha256').update(`${seed}:string:${value}`).digest()[0]! + 1;
	const codes = Array.from({ length: value.length }, (_, index) => value.charCodeAt(index) ^ key);
	return `String.fromCharCode(...[${codes.join(',')}].map((c)=>c^${key}))`;
}

export function hideBuiltinProxyReferences(code: string, seed = 'merp'): string {
	const proxy = `globalThis[${encodeString('Proxy', seed)}]`;
	return code
		.replace(/\btypeof Proxy\b/g, `typeof ${proxy}`)
		.replace(/\bnew Proxy\(/g, `new (${proxy})(`)
		.replace(/\binstanceof Proxy\b/g, `instanceof ${proxy}`);
}

export function dropConsole(code: string, id: string): string {
	if (!code.includes('console')) return code;
	const edits = new Map<number, Edit>();

	function visit(node: Node): void {
		const callee = node.type === 'CallExpression' ? node.callee : undefined;
		if (
			isNode(callee) &&
			callee.type === 'MemberExpression' &&
			nameOf(callee.object) === 'console'
		) {
			edits.set(node.start, { end: node.end, text: 'void 0' });
			return;
		}
		for (const child of children(node)) visit(child);
	}

	visit(parseProgram(id, code));
	return applyEdits(code, edits);
}

export function renameCssIds(css: string, options: DomNamesOptions, renameId: Rename): string {
	const ids = new Set(options.ids ?? []);
	return css.replace(
		/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^)]*\)|\/\*[\s\S]*?\*\/)|#([a-z][\w-]*)/g,
		(match, skipped: string | undefined, name: string | undefined) =>
			skipped || !name || !ids.has(name) ? match : `#${renameId(name)}`,
	);
}

export function renameSourceDomNames(
	code: string,
	id: string,
	options: DomNamesOptions,
	seed: string,
): string {
	const ids = new Set(options.ids ?? []);
	const prefixes = options.idPrefixes ?? [];
	const popupIds = new Set(options.popupIds ?? []);
	const actions = new Set(options.actions ?? []);
	const events = new Set(options.events ?? []);
	const eventCallees = new Set(options.eventCallees ?? []);
	const idAttributes = new Set(options.idAttributes ?? ['id']);
	const actionAttributes = new Set(options.actionAttributes ?? ['data-action']);
	const eventFiles = options.eventFiles ?? [];
	const shortcuts = eventFiles.some((file) => {
		file.lastIndex = 0;
		return file.test(id);
	});
	const renameId: Rename = (name) => wordName(seed, 'id', name);
	const renameAction: Rename = (name) => wordName(seed, 'action', name);
	const renameEvent: Rename = (name) => wordName(seed, 'event', name);
	const renameMarker: Rename = (name) => wordName(seed, 'marker', name);
	const program = parseProgram(id, code);
	const edits = new Map<number, Edit>();

	function renameIdSelectors(source: string): string {
		return source.replace(/(?<=^["'`]?|[\s,>+~(])#([a-z][\w-]*)/g, (match, name: string) =>
			ids.has(name) ? `#${renameId(name)}` : match,
		);
	}

	function replace(node: Node, value: string): void {
		edits.set(node.start, { end: node.end, text: JSON.stringify(value) });
	}

	function renameValue(node: unknown, names: ReadonlySet<string>, rename: Rename): void {
		if (!isNode(node)) return;
		if (node.type === 'Literal') {
			if (typeof node.value === 'string' && names.has(node.value))
				replace(node, rename(node.value));
		} else if (node.type === 'ConditionalExpression') {
			renameValue(node.consequent, names, rename);
			renameValue(node.alternate, names, rename);
		} else if (node.type === 'JSXExpressionContainer') {
			renameValue(node.expression, names, rename);
		}
	}

	function assertKnownId(node: unknown): void {
		if (!isNode(node) || node.type !== 'Literal' || typeof node.value !== 'string') return;
		if (!ids.has(node.value))
			throw new Error(`Unregistered element id "${node.value}": ${id}`);
	}

	function visit(node: Node): void {
		switch (node.type) {
			case 'JSXAttribute': {
				const name = nameOf(node.name);
				if (idAttributes.has(name)) {
					if (name === 'id') assertKnownId(node.value);
					renameValue(node.value, ids, renameId);
				} else if (actionAttributes.has(name)) {
					const value = node.value;
					if (
						isNode(value) &&
						value.type === 'Literal' &&
						typeof value.value === 'string' &&
						actions.has(value.value)
					)
						replace(value, renameAction(value.value));
				}
				break;
			}
			case 'CallExpression':
			case 'NewExpression': {
				const callee = nameOf(node.callee);
				const first = (node.arguments as Node[])[0];
				if (callee === '$' || callee === 'getElementById') {
					assertKnownId(first);
					renameValue(first, ids, renameId);
				} else if (eventCallees.has(callee)) {
					renameValue(first, events, renameEvent);
				}
				break;
			}
			case 'BinaryExpression': {
				const left = node.left as Node;
				if (left.type === 'MemberExpression' && nameOf(left.property) === 'id')
					renameValue(node.right, ids, renameId);
				break;
			}
			case 'AssignmentExpression':
				if (nameOf(node.left) === 'id') renameValue(node.right, ids, renameId);
				break;
			case 'VariableDeclarator':
				if (/Id$/.test(nameOf(node.id))) renameValue(node.init, ids, renameId);
				break;
			case 'Property':
				if (nameOf(node.key) === 'id') renameValue(node.value, popupIds, renameId);
				break;
			case 'TemplateLiteral': {
				const quasis = node.quasis as Node[];
				for (const quasi of quasis) {
					const source = code.slice(quasi.start, quasi.end);
					let text = renameIdSelectors(source);
					const prefix = prefixes.find((value) =>
						new RegExp(`^\`?${value}`).test(source),
					);
					if (prefix && quasis.length > 1) text = text.replace(prefix, renameId(prefix));
					if (text !== source) edits.set(quasi.start, { end: quasi.end, text });
				}
				break;
			}
			case 'Literal':
				if (typeof node.value !== 'string') break;
				if (shortcuts && actions.has(node.value)) {
					replace(node, renameAction(node.value));
				} else if (/(?:^|[\s,>+~(])#[a-z]/.test(node.value)) {
					const source = code.slice(node.start, node.end);
					const text = renameIdSelectors(source);
					if (text !== source) edits.set(node.start, { end: node.end, text });
				}
				break;
		}
		for (const child of children(node)) visit(child);
	}

	visit(program);
	let output = applyEdits(code, edits);
	if (options.markers) {
		options.markers.lastIndex = 0;
		output = output.replace(options.markers, (name) => renameMarker(name));
	}
	return output;
}

const classKey = /^class$|Class(?:Name)?$|^className$/;
const selectorKey = /selector$/i;
const selectorMethods = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches']);
const classListMethods = new Set(['add', 'remove', 'toggle', 'contains', 'replace']);

export function renameCssClasses(css: string, rename: Rename): string {
	return css.replace(
		/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^)]*\)|\/\*[\s\S]*?\*\/)|\.(-?[_a-zA-Z][\w-]*)/g,
		(match, skipped: string | undefined, name: string | undefined) =>
			skipped || !name ? match : `.${rename(name)}`,
	);
}

export function renameHtmlClasses(html: string, rename: Rename): string {
	return html.replace(
		/(\sclass=\\?(["']))((?:(?!\2)[^<>\\])*)/g,
		(_match, prefix: string, _quote: string, names: string) =>
			`${prefix}${renameClassList(names, rename)}`,
	);
}

function renameClassList(source: string, rename: Rename): string {
	return source.replace(/-?[_a-zA-Z][\w-]*/g, (name) => rename(name));
}

function renameSelector(source: string, rename: Rename): string {
	return source.replace(
		/(\[(?:"[^"]*"|'[^']*'|[^\]"'])*\])|\.(-?[_a-zA-Z][\w-]*)/g,
		(match, attribute: string | undefined, name: string | undefined) =>
			attribute || !name ? match : `.${rename(name)}`,
	);
}

function assertWholeNames(template: Node, id: string): void {
	const quasis = template.quasis as readonly { value: { cooked: string } }[];
	quasis.forEach(({ value }, index) => {
		const splitsBefore = index > 0 && /^[\w-]/.test(value.cooked);
		const splitsAfter = index < quasis.length - 1 && /[\w-]$/.test(value.cooked);
		if (splitsBefore || splitsAfter) {
			throw new Error(`Class names must not be assembled from fragments: ${id}`);
		}
	});
}

export function renameSourceClasses(code: string, id: string, rename: Rename): string {
	const program = parseProgram(id, code);
	const edits = new Map<number, Edit>();

	function edit(node: Node, transform: (source: string, rename: Rename) => string): void {
		const source = code.slice(node.start, node.end);
		const text = transform(source, rename);
		if (text !== source) edits.set(node.start, { end: node.end, text });
	}

	function visitValue(node: unknown, kind: 'list' | 'selector'): void {
		if (!isNode(node)) return;
		const transform = kind === 'list' ? renameClassList : renameSelector;
		switch (node.type) {
			case 'Literal':
				if (typeof node.value === 'string') edit(node, transform);
				return;
			case 'TemplateLiteral':
				if (kind === 'list') assertWholeNames(node, id);
				for (const quasi of node.quasis as Node[]) edit(quasi, transform);
				for (const expression of node.expressions as Node[]) visitValue(expression, kind);
				return;
			case 'ConditionalExpression':
				visitValue(node.consequent, kind);
				visitValue(node.alternate, kind);
				return;
			case 'LogicalExpression':
				if (node.operator !== '&&') visitValue(node.left, kind);
				visitValue(node.right, kind);
				return;
			case 'BinaryExpression':
				if (node.operator !== '+') return;
				visitValue(node.left, kind);
				visitValue(node.right, kind);
				return;
			case 'ArrayExpression':
				for (const element of node.elements as unknown[]) visitValue(element, kind);
				return;
			case 'ObjectExpression':
				for (const property of node.properties as Node[]) {
					const key = property.key;
					if (!isNode(key)) continue;
					if (key.type === 'Literal') edit(key, transform);
					else if (!property.computed) {
						const name = nameOf(key);
						const renamed = rename(name);
						const value = property.shorthand ? `:${name}` : '';
						edits.set(key.start, {
							end: key.end,
							text: `${JSON.stringify(renamed)}${value}`,
						});
					}
				}
				return;
			case 'JSXExpressionContainer':
			case 'ParenthesizedExpression':
			case 'TSAsExpression':
			case 'TSNonNullExpression':
				visitValue(node.expression, kind);
		}
	}

	function visitReturns(node: Node): void {
		if (node.type === 'ReturnStatement') visitValue(node.argument, 'list');
		for (const child of children(node)) visitReturns(child);
	}

	function visitNamed(name: string, value: unknown): void {
		if (classKey.test(name)) visitValue(value, 'list');
		else if (selectorKey.test(name)) visitValue(value, 'selector');
	}

	function visit(node: Node): void {
		switch (node.type) {
			case 'JSXAttribute':
				visitNamed(nameOf(node.name), node.value);
				break;
			case 'Property':
				visitNamed(nameOf(node.key), node.value);
				break;
			case 'VariableDeclarator':
				visitNamed(nameOf(node.id), node.init);
				break;
			case 'AssignmentExpression':
				visitNamed(nameOf(node.left), node.right);
				break;
			case 'FunctionDeclaration':
				if (classKey.test(nameOf(node.id))) visitReturns(node);
				break;
			case 'CallExpression': {
				const callee = node.callee as Node;
				const method = nameOf(callee.property);
				const args = node.arguments as Node[];
				if (selectorMethods.has(method)) visitValue(args[0], 'selector');
				if (classKey.test(nameOf(callee))) {
					for (const argument of args) visitValue(argument, 'list');
				}
				if (classListMethods.has(method) && nameOf(callee.object) === 'classList') {
					for (const argument of args) visitValue(argument, 'list');
				}
				break;
			}
			case 'Literal':
				if (typeof node.value === 'string' && node.value.includes('class=')) {
					edit(node, renameHtmlClasses);
				}
				break;
			case 'TemplateElement':
				if (code.slice(node.start, node.end).includes('class='))
					edit(node, renameHtmlClasses);
				break;
		}
		for (const child of children(node)) visit(child);
	}

	visit(program);
	return applyEdits(code, edits);
}

function isImportOrType(node: Node, parent: Node | undefined): boolean {
	if (!parent) return false;
	if (parent.type.startsWith('Import') || parent.type.startsWith('Export'))
		return parent.source === node;
	if (parent.type.startsWith('TS')) return parent.type === 'TSLiteralType';
	if (parent.type === 'CallExpression' && (parent.arguments as Node[])[0] === node) {
		const callee = parent.callee;
		if (isNode(callee) && callee.type === 'Import') return true;
		if (
			isNode(callee) &&
			callee.type === 'Identifier' &&
			callee.name === 'require'
		)
			return true;
	}
	return false;
}

function encodedValue(values: Record<string, string>, name: string): string | undefined {
	const value: unknown = Object.hasOwn(values, name) ? values[name] : undefined;
	return typeof value === 'string' && value ? value : undefined;
}

export function obfuscateStrings(
	code: string,
	id: string,
	options: ObfuscationOptions,
	seed: string,
): string {
	const link = /\b(?:https?|wss?):\/\/[\w-]+\.[\w-]/i;
	const blockedWords = options.blockedWords ?? [];
	const blockedProperties = options.blockedProperties ?? blockedWords;
	const excludedNames = new Set(options.excludedNames ?? []);
	const encodedIdentifiers = options.encodedIdentifiers ?? {};
	const maxHiddenLength = options.maxHiddenLength ?? 4096;
	const edits = new Map<number, Edit>();
	const encodes = (value: string): boolean =>
		value.length <= maxHiddenLength && (link.test(value) || matches(blockedWords, value));
	const hidesProperty = (name: string): boolean =>
		!excludedNames.has(name) && matches(blockedProperties, name);

	function visit(node: Node, parent: Node | undefined): void {
		if (node.type === 'Literal') {
			if (typeof node.value === 'string' && !isImportOrType(node, parent)) {
				const propertyKey =
					parent?.type === 'Property' &&
					parent.key === node &&
					parent.computed !== true &&
					parent.shorthand !== true;
				const memberProperty =
					parent?.type === 'MemberExpression' &&
					parent.property === node &&
					parent.computed === true;
				if (propertyKey) {
					if (encodes(node.value) || hidesProperty(node.value)) {
						edits.set(node.start, {
							end: node.end,
							text: `[${encodeString(node.value, seed)}]`,
						});
					}
				} else if (encodes(node.value) || (memberProperty && hidesProperty(node.value))) {
					const text = encodeString(node.value, seed);
					edits.set(node.start, {
						end: node.end,
						text: parent?.type === 'JSXAttribute' ? `{${text}}` : text,
					});
				}
			}
		} else if (node.type === 'TemplateLiteral' && parent?.type !== 'TaggedTemplateExpression') {
			for (const quasi of node.quasis as Node[]) {
				const { cooked, raw } = quasi.value as { cooked: string; raw: string };
				if (!encodes(cooked)) continue;
				const start = quasi.start + code.slice(quasi.start, quasi.end).indexOf(raw);
				edits.set(start, {
					end: start + raw.length,
					text: `\${${encodeString(cooked, seed)}}`,
				});
			}
		} else if (node.type === 'Identifier' && encodedValue(encodedIdentifiers, nodeName(node))) {
			edits.set(node.start, {
				end: node.end,
				text: encodeString(encodedValue(encodedIdentifiers, nodeName(node))!, seed),
			});
		} else if (
			options.hideProxy !== false &&
			node.type === 'Identifier' &&
			node.name === 'Proxy' &&
			!parent?.type.startsWith('TS') &&
			((parent?.type === 'NewExpression' && parent.callee === node) ||
				(parent?.type === 'MemberExpression' && parent.object === node) ||
				(parent?.type === 'UnaryExpression' && parent.operator === 'typeof') ||
				(parent?.type === 'BinaryExpression' &&
					parent.right === node &&
					parent.operator === 'instanceof'))
		) {
			edits.set(node.start, {
				end: node.end,
				text: `globalThis[${encodeString('Proxy', seed)}]`,
			});
		} else if (
			node.type === 'MemberExpression' &&
			node.computed !== true &&
			isNode(node.property) &&
			node.property.type === 'Identifier' &&
			hidesProperty(nameOf(node.property))
		) {
			const property = node.property;
			const object = node.object as Node;
			edits.set(object.end, {
				end: property.end,
				text: `[${encodeString(nameOf(property), seed)}]`,
			});
		} else if (
			node.type === 'Property' &&
			node.computed !== true &&
			node.shorthand !== true &&
			isNode(node.key) &&
			node.key.type === 'Identifier' &&
			hidesProperty(nameOf(node.key))
		) {
			const key = node.key;
			edits.set(key.start, {
				end: key.end,
				text: `[${encodeString(nameOf(key), seed)}]`,
			});
		}
		for (const child of children(node)) visit(child, node);
	}

	visit(parseProgram(id, code), undefined);
	return applyEdits(code, edits);
}

export function hideCssNames(
	css: string,
	replacements: ReadonlyArray<readonly [string, string]> = [],
): string {
	let output = css;
	for (const [from, to] of replacements) output = output.replaceAll(from, to);
	return output;
}

export function hideHtmlCssNames(
	html: string,
	replacements: ReadonlyArray<readonly [string, string]> = [],
): string {
	if (replacements.length === 0) return html;
	return html.replace(
		/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
		(_match, open: string, css: string, close: string) =>
			`${open}${hideCssNames(css, replacements)}${close}`,
	);
}

const letters = 'abcdefghijklmnopqrstuvwxyz';
const digits = '0123456789';
export const alphabet = letters + letters.toUpperCase() + digits;

function shuffle(characters: string, seed: string): string {
	const result = [...characters];
	for (let index = result.length - 1; index > 0; index--) {
		const digest = createHash('sha256')
			.update(`${seed}:glyph:${characters}:${index}`)
			.digest();
		const other = digest.readUInt32BE(0) % index;
		[result[index], result[other]] = [result[other]!, result[index]!];
	}
	return result.join('');
}

export function scrambleAlphabet(seed = 'merp'): string {
	const lower = shuffle(letters, seed);
	return lower + lower.toUpperCase() + shuffle(digits, seed);
}

export function scrambleCssContent(css: string, map = scrambleAlphabet()): string {
	return css.replace(
		/(\bcontent\s*:\s*)(["'])((?:(?!\2)[^\\])*)\2/g,
		(_match, prefix: string, quote: string, text: string) => {
			const scrambled = text.replace(
				/[A-Za-z0-9]/g,
				(char) => map[alphabet.indexOf(char)]!,
			);
			return `${prefix}${quote}${scrambled}${quote}`;
		},
	);
}

const headerSize = 48;
const cmapTag = 0;
const glyfTag = 10;
const locaTag = 11;
const explicitTag = 63;

export function readCmap(table: Buffer): Map<number, number> {
	const mapping = new Map<number, number>();
	const count = table.readUInt16BE(2);
	for (let record = 0; record < count; record++) {
		const offset = table.readUInt32BE(8 + record * 8);
		const format = table.readUInt16BE(offset);
		if (format === 4) {
			const segments = table.readUInt16BE(offset + 6) / 2;
			const ends = offset + 14;
			const starts = ends + segments * 2 + 2;
			const deltas = starts + segments * 2;
			const ranges = deltas + segments * 2;
			for (let segment = 0; segment < segments; segment++) {
				const start = table.readUInt16BE(starts + segment * 2);
				const end = table.readUInt16BE(ends + segment * 2);
				const delta = table.readUInt16BE(deltas + segment * 2);
				const range = table.readUInt16BE(ranges + segment * 2);
				for (let code = start; code <= end && code < 0xffff; code++) {
					let glyph = range
						? table.readUInt16BE(ranges + segment * 2 + range + (code - start) * 2)
						: code;
					if (!range || glyph) glyph = (glyph + delta) & 0xffff;
					if (glyph) mapping.set(code, glyph);
				}
			}
		} else if (format === 12) {
			const groups = table.readUInt32BE(offset + 12);
			for (let group = 0; group < groups; group++) {
				const at = offset + 16 + group * 12;
				const start = table.readUInt32BE(at);
				const end = table.readUInt32BE(at + 4);
				const glyph = table.readUInt32BE(at + 8);
				for (let code = start; code <= end; code++)
					mapping.set(code, glyph + code - start);
			}
		}
	}
	return mapping;
}

function writeCmap(mapping: ReadonlyMap<number, number>): Buffer {
	const entries = [...mapping].sort(([a], [b]) => a - b);
	const groups: { start: number; end: number; glyph: number }[] = [];
	for (const [code, glyph] of entries) {
		const last = groups.at(-1);
		if (last && code === last.end + 1 && glyph === last.glyph + code - last.start)
			last.end = code;
		else groups.push({ start: code, end: code, glyph });
	}
	const table = Buffer.alloc(12 + 16 + groups.length * 12);
	table.writeUInt16BE(1, 2);
	table.writeUInt16BE(3, 4);
	table.writeUInt16BE(10, 6);
	table.writeUInt32BE(12, 8);
	table.writeUInt16BE(12, 12);
	table.writeUInt32BE(16 + groups.length * 12, 16);
	table.writeUInt32BE(groups.length, 24);
	groups.forEach(({ start, end, glyph }, index) => {
		table.writeUInt32BE(start, 28 + index * 12);
		table.writeUInt32BE(end, 32 + index * 12);
		table.writeUInt32BE(glyph, 36 + index * 12);
	});
	return table;
}

function readBase128(data: Buffer, offset: number): { value: number; next: number } {
	let value = 0;
	let next = offset;
	let byte: number;
	do {
		byte = data[next++]!;
		value = value * 128 + (byte & 0x7f);
	} while (byte & 0x80);
	return { value, next };
}

function writeBase128(value: number): Buffer {
	const bytes = [value % 128];
	for (let rest = Math.floor(value / 128); rest; rest = Math.floor(rest / 128))
		bytes.unshift((rest % 128) | 0x80);
	return Buffer.from(bytes);
}

const align = (size: number): number => (size + 3) & ~3;

function openWoff2(font: Buffer) {
	const directory: Buffer[] = [];
	const lengths: number[] = [];
	let cmapIndex = -1;
	let offset = headerSize;
	for (let index = 0; index < font.readUInt16BE(12); index++) {
		const start = offset;
		const flags = font[offset++]!;
		const tag = flags & 0x3f;
		if (tag === explicitTag) offset += 4;
		const original = readBase128(font, offset);
		offset = original.next;
		let length = original.value;
		const version = flags >> 6;
		const transformed = tag === glyfTag || tag === locaTag ? version !== 3 : version !== 0;
		if (transformed) {
			const size = readBase128(font, offset);
			offset = size.next;
			length = size.value;
		}
		if (tag === cmapTag) cmapIndex = index;
		directory.push(font.subarray(start, offset));
		lengths.push(length);
	}
	if (cmapIndex < 0) throw new Error('The font has no cmap table.');
	const data = brotliDecompressSync(font.subarray(offset, offset + font.readUInt32BE(20)));
	let position = 0;
	const tables: Buffer[] = lengths.map((length) =>
		Buffer.from(data.subarray(position, (position += length))),
	);
	return { directory, tables, cmapIndex };
}

export function scrambleFont(font: Buffer, map: string): Buffer {
	const { directory, tables, cmapIndex } = openWoff2(font);
	const original = readCmap(tables[cmapIndex]!);
	const mapping = new Map(original);
	[...alphabet].forEach((char, index) => {
		const glyph = original.get(char.charCodeAt(0));
		if (!glyph) throw new Error(`The font is missing "${char}".`);
		mapping.set(map.charCodeAt(index), glyph);
	});
	const cmap = writeCmap(mapping);
	const sizeChange = align(cmap.length) - align(tables[cmapIndex]!.length);
	tables[cmapIndex] = cmap;
	directory[cmapIndex] = Buffer.concat([Buffer.from([cmapTag]), writeBase128(cmap.length)]);
	const compressed = brotliCompressSync(Buffer.concat(tables), {
		params: { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_FONT },
	});
	const entries = Buffer.concat(directory);
	const header = Buffer.from(font.subarray(0, headerSize));
	const length = align(headerSize + entries.length + compressed.length);
	header.writeUInt32BE(length, 8);
	header.writeUInt32BE(header.readUInt32BE(16) + sizeChange, 16);
	header.writeUInt32BE(compressed.length, 20);
	header.fill(0, 28);
	const output = Buffer.alloc(length);
	Buffer.concat([header, entries, compressed]).copy(output);
	return output;
}

export function scrambledFont(
	file: string,
	seed = 'merp',
): { map: string; data: string } {
	const map = scrambleAlphabet(seed);
	return {
		map,
		data: scrambleFont(readFileSync(file), map).toString('base64'),
	};
}
