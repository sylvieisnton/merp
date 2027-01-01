import { Project, ts } from "ts-morph";
import { createHash } from "node:crypto";
import path from "node:path";
import { randomWord } from "./words.js";
import { localProperties } from "./properties.js";
import { SourceEdits } from "./edits.js";
import { bindingSymbol, emptyMap, discoverNames, hasBinding, topLevelBinding, transformNames, walk, type NameMap } from "./names.js";
import { createReferenceRewriter, createSelector, planFiles } from "./paths.js";

export interface TransformOptions {
	include?: string[];
	seed?: string;
	style?: "hex" | "word";
	renameLocalProperties?: boolean;
	scriptTemplate?: (head: string, filename: string) => boolean;
	reserve?: string[];
	properties?: string[];
	escapeCharacters?: boolean;
	renameFiles?: boolean;
	preservePublicNames?: boolean;
	preserveSource?: boolean;
}

export interface Rename { file: string; original: string; obfuscated: string; kind: "binding" | "property" }
const runtimeKeys = new Set(["constructor", "__proto__", "prototype", "then", "toJSON", "toString", "valueOf"]);

export function nameStyle(style: TransformOptions["style"] = "hex") {
	if (style !== "hex" && style !== "word") throw new Error("Name style must be hex or word.");
	return style;
}

function reserveSourceNames(node: ts.Node, reserved: Set<string>) {
	if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) {
		walk(node, part => { if (ts.isIdentifier(part)) reserved.add(part.text); });
	}
	if (ts.isParameter(node) && ts.isIdentifier(node.name) && ts.isParameterPropertyDeclaration(node, node.parent)) {
		reserved.add(node.name.text);
	}
	if (!ts.isIdentifier(node)) return;
	const parent = node.parent;
	if (!ts.isVariableDeclaration(parent) && !ts.isFunctionDeclaration(parent) && !ts.isClassDeclaration(parent)) return;
	const declaration = ts.isVariableDeclaration(parent) ? parent.parent.parent : parent;
	if (ts.isModuleBlock(declaration.parent) && ts.canHaveModifiers(declaration) &&
		ts.getModifiers(declaration)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
		reserved.add(node.text);
	}
}

function createNameGenerator(options: TransformOptions, occupied: Set<string>, reserved: Set<string>) {
	let counter = 0;
	if (options.style === "word") {
		return () => {
			for (let attempt = 0; attempt < 10000; attempt++) {
				const word = randomWord(options.seed === undefined ? undefined : `${options.seed}:binding:${counter++}`);
				const name = options.preserveSource ? word[0].toUpperCase() + word.slice(1) : word;
				if (!occupied.has(name) && !reserved.has(name)) {
					occupied.add(name);
					return name;
				}
			}
			throw new Error("Could not generate a unique word identifier.");
		};
	}
	return () => {
		let name: string;
		do {
			name = "_0x" + createHash("sha256").update(`${options.seed ?? "merp"}:${counter++}`).digest("hex").slice(0, 12);
		} while (occupied.has(name) || reserved.has(name));
		occupied.add(name);
		return name;
	};
}

export function transformModules(
	modules: Record<string, string>, options: TransformOptions = {}, nameMap: NameMap = emptyMap(),
	relative: (filename: string) => string = filename => path.basename(filename), assets: string[] = [],
) {
	nameStyle(options.style);
	const requestedProperties = new Set(options.properties ?? []);
	for (const name of requestedProperties) if (runtimeKeys.has(name)) throw new Error(`Cannot mangle runtime hook ${name}`);
	if (nameMap.version !== 1 || !nameMap.api || !nameMap.globals || !nameMap.properties || !nameMap.exports ||
		!Array.isArray(nameMap.modules) || !Array.isArray(nameMap.bindings)) throw new Error("Unsupported rename map.");
	const reserved = new Set(options.reserve ?? []);
	const escapeCharacters = options.escapeCharacters ?? nameMap.escapeCharacters ?? options.style !== "word";
	if (!escapeCharacters || nameMap.escapeCharacters !== undefined) nameMap.escapeCharacters = escapeCharacters;

	const entries = Object.entries(modules);
	const jsFiles = entries.map(([file]) => path.resolve(file));
	const originals = new Map(jsFiles.map(file => [file, relative(file)]));
	if (originals.size !== jsFiles.length) throw new Error("Module paths overlap.");
	const original = (file: string) => originals.get(file)!;
	const selectedFiles = new Set(jsFiles.filter(createSelector(options.include, original)));
	for (const asset of assets) {
		const file = path.resolve(asset);
		originals.set(file, relative(file));
	}
	const project = new Project({
		skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true,
		compilerOptions: {
			allowJs: true, checkJs: false, noLib: true, noResolve: true,
			target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext
		},
	});
	const sources = jsFiles.map((file, index) => project.createSourceFile(file, entries[index][1], { overwrite: true }).compilerNode);
	const selectedSources = sources.filter(source => selectedFiles.has(source.fileName));
	const checker = project.getTypeChecker().compilerObject;
	const occupied = new Set<string>();
	for (const source of sources) {
		const selected = selectedFiles.has(source.fileName);
		if (options.preserveSource && /\.[jt]sx$/i.test(source.fileName)) {
			reserved.add("React");
			for (const pragma of source.text.matchAll(/@jsx(?:Frag)?\s+([A-Za-z_$][\w$]*)/g)) reserved.add(pragma[1]);
		}
		walk(source, node => {
			if (options.preserveSource) reserveSourceNames(node, reserved);
			if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) ||
				(ts.isStringLiteralLike(node) && node.text.length < 128)) occupied.add(node.text);
			if (selected && (ts.isWithStatement(node) ||
				(ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval"))) {
				throw new Error(`Dynamic scope (eval/with) in ${source.fileName}; bundle without direct eval before obfuscating.`);
			}
		});
	}
	const filenames = planFiles(originals, selectedFiles, options, nameMap);
	const rewriteReference = createReferenceRewriter(originals, filenames, !!options.preserveSource);
	for (const table of [nameMap.api, nameMap.globals, nameMap.properties]) for (const name of Object.values(table)) occupied.add(name);
	const symbolNames = new Map<ts.Symbol, string>();
	const renames: Rename[] = [];
	const nextName = createNameGenerator(options, occupied, reserved);
	function record(name: ts.BindingName | ts.PrivateIdentifier | undefined, source: ts.SourceFile) {
		if (!name) return;
		if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
			for (const element of name.elements) if (ts.isBindingElement(element)) record(element.name, source);
			return;
		}
		if (reserved.has(name.text)) return;
		const symbol = bindingSymbol(checker, name);
		if (!symbol || symbolNames.has(symbol)) return;
		const globalName = ts.isIdentifier(name) && topLevelBinding(name, source) && !ts.isExternalModule(source) && !source.fileName.endsWith(".cjs") &&
			Object.hasOwn(nameMap.globals, name.text) ? nameMap.globals[name.text] : undefined;
		const obfuscated = globalName ?? (ts.isPrivateIdentifier(name) ? "#" : "") + nextName();
		symbolNames.set(symbol, obfuscated);
		renames.push({
			file: original(source.fileName), original: name.text, obfuscated,
			kind: ts.isPrivateIdentifier(name) ? "property" : "binding"
		});
	}
	const sourcePath = (source: ts.SourceFile) => original(source.fileName);
	if (options.include !== undefined) {
		const untouched = sources.filter(source => !selectedFiles.has(source.fileName));
		discoverNames(untouched, checker, emptyMap(), nextName, reserved, sourcePath, true);
	}
	const preservePublic = !!options.preservePublicNames || options.include !== undefined;
	const aliases = discoverNames(selectedSources, checker, nameMap, nextName, reserved, sourcePath, preservePublic);
	for (const source of selectedSources) walk(source, node => {
		if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node) ||
			ts.isFunctionExpression(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node) ||
			ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isTypeParameterDeclaration(node) || ts.isEnumDeclaration(node) ||
			ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) record(node.name, source);
		if (ts.isModuleDeclaration(node) && ts.isIdentifier(node.name)) record(node.name, source);
		if ((ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) &&
			ts.isPrivateIdentifier(node.name)) record(node.name, source);
	});
	for (const original of requestedProperties) {
		if (reserved.has(original) || Object.hasOwn(nameMap.properties, original)) continue;
		const obfuscated = nextName();
		nameMap.properties[original] = obfuscated;
		renames.push({ file: "*", original, obfuscated, kind: "property" });
	}

	const transformed = sources.map(source => {
		const filename = source.fileName;
		const rewritePath = (value: string, node: ts.Node) => rewriteReference(value, filename, isModuleSpecifier(node));
		if (!selectedFiles.has(filename)) return { filename, text: rewriteSourceReferences(source, rewritePath) };
		const members = options.renameLocalProperties === false || options.preserveSource ? undefined :
			localProperties(source, checker, name => {
				if (runtimeKeys.has(name) || reserved.has(name) || Object.hasOwn(nameMap.properties, name)) return;
				const obfuscated = nextName();
				renames.push({ file: original(filename), original: name, obfuscated, kind: "property" });
				return obfuscated;
			});
		const text = transformNames(source, {
			checker, map: nameMap, rewritePath, globalAliases: aliases.get(source),
			preserveSource: options.preserveSource,
			escapeCharacters, members, scriptTemplate: options.scriptTemplate,
			local(node) {
				const symbol = bindingSymbol(checker, node);
				const local = symbol && symbolNames.get(symbol);
				if (local) return local;
				if (ts.isIdentifier(node) && Object.hasOwn(nameMap.globals, node.text) && !hasBinding(symbol)) return nameMap.globals[node.text];
			},
			exportLocal(node) {
				const symbol = checker.getExportSpecifierLocalTargetSymbol(node);
				return symbol && symbolNames.get(symbol);
			},
		});
		return { filename, text };
	});
	for (const rename of renames) nameMap.bindings.push(rename);
	return { transformed, filenames, renames, nameMap, rewriteReference };
}

function isModuleSpecifier(node: ts.Node) {
	const parent = node.parent;
	return ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) ||
		(ts.isCallExpression(parent) && parent.arguments[0] === node &&
			(parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(parent.expression) && parent.expression.text === "require")));
}

function rewriteSourceReferences(source: ts.SourceFile, rewrite: (value: string, node: ts.Node) => string) {
	const edits = new SourceEdits(source);
	walk(source, node => {
		if (!ts.isStringLiteral(node) && !ts.isNoSubstitutionTemplateLiteral(node)) return;
		const value = rewrite(node.text, node);
		if (value !== node.text) edits.replace(node, JSON.stringify(value));
	});
	return edits.apply();
}
