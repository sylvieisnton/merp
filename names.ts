import { Project, ts } from "ts-morph";
import { SourceEdits } from "./edits.js";
import { wordRewriter } from "./words.js";

export interface NameMap {
	version: 1;
	api: Record<string, string>;
	globals: Record<string, string>;
	properties: Record<string, string>;
	exports: Record<string, Record<string, string>>;
	modules: string[];
	bindings: { file: string; original: string; obfuscated: string; kind: string }[];
	files?: Record<string, string>;
	words?: Record<string, string>;
	escapeCharacters?: boolean;
}
export function emptyMap(): NameMap {
	return { version: 1, api: {}, globals: {}, properties: {}, exports: {}, modules: [], bindings: [] };
}
export function walk(node: ts.Node, callback: (node: ts.Node) => void) {
	callback(node); ts.forEachChild(node, child => { walk(child, callback); });
}

export function bindingSymbol(checker: ts.TypeChecker, node: ts.Node) {
	if (ts.isIdentifier(node) && ["module", "exports", "require"].includes(node.text)) {
		const key = ts.escapeLeadingUnderscores(node.text);
		for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
			const symbol = (scope as ts.Node & { locals?: ts.SymbolTable }).locals?.get(key);
			if (symbol) return symbol;
		}
	}
	return checker.getSymbolAtLocation(node);
}
export function quote(value: string, escapeCharacters = true) {
	if (!escapeCharacters) return JSON.stringify(value);
	let result = '"';
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		result += code < 256 ? "\\x" + code.toString(16).padStart(2, "0") : "\\u" + code.toString(16).padStart(4, "0");
	}
	return result + '"';
}
export function identifier(value: string, escapeCharacters = true) {
	if (!escapeCharacters) return value;
	return Array.from(value, character => {
		const code = character.codePointAt(0)!;
		return code <= 65535 ? "\\u" + code.toString(16).padStart(4, "0") : "\\u{" + code.toString(16) + "}";
	}).join("");
}
function unwrap(node: ts.Expression): ts.Expression {
	while (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
	return node;
}
function key(node: ts.Node | undefined): string | undefined {
	if (!node) return;
	if (ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return node.text;
	if (ts.isComputedPropertyName(node) && !ts.isIdentifier(node.expression)) return key(node.expression);
}
function access(node: ts.Expression) {
	node = unwrap(node);
	if (ts.isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
	if (ts.isElementAccessExpression(node) && !ts.isIdentifier(node.argumentExpression)) return { object: node.expression, name: key(node.argumentExpression) };
}
export function hasBinding(symbol: ts.Symbol | undefined) {
	return symbol?.declarations?.some(declaration => !ts.isIdentifier(declaration) &&
		!ts.isPropertyAccessExpression(declaration) && !ts.isElementAccessExpression(declaration));
}
function globalObject(node: ts.Expression, aliases: Set<ts.Symbol>, checker: ts.TypeChecker) {
	node = unwrap(node);
	if (ts.isIdentifier(node) && ["globalThis", "self", "window", "global"].includes(node.text) &&
		!hasBinding(checker.getSymbolAtLocation(node))) return true;
	return ts.isIdentifier(node) && aliases.has(checker.getSymbolAtLocation(node)!);
}
export function globalAliases(source: ts.SourceFile, checker: ts.TypeChecker) {
	const aliases = new Set<ts.Symbol>();
	walk(source, node => {
		if (!ts.isCallExpression(node) || !node.arguments.length) return;
		const callee = unwrap(node.expression);
		if (!ts.isFunctionExpression(callee) && !ts.isArrowFunction(callee)) return;
		for (let i = 0; i < callee.parameters.length && i < node.arguments.length; i++) {
			let root = false;
			walk(node.arguments[i], part => {
				if (part.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(part) && ["globalThis", "self", "window"].includes(part.text))) root = true;
			});
			const name = callee.parameters[i].name;
			if (root && ts.isIdentifier(name)) { const symbol = checker.getSymbolAtLocation(name); if (symbol) aliases.add(symbol); }
		}
	});
	return aliases;
}
export function topLevelBinding(name: ts.Node, source: ts.SourceFile) {
	let declaration = name;
	if (ts.isFunctionDeclaration(name.parent) || ts.isClassDeclaration(name.parent)) declaration = name.parent;
	while (declaration.parent && declaration.parent !== source) {
		if (ts.isFunctionLike(declaration.parent) || ts.isClassLike(declaration.parent)) return false;
		declaration = declaration.parent;
	}
	return declaration.parent === source;
}
function bindingNames(name: ts.BindingName, callback: (node: ts.Identifier) => void) {
	if (ts.isIdentifier(name)) callback(name);
	else for (const element of name.elements) if (ts.isBindingElement(element)) bindingNames(element.name, callback);
}
const hostGlobals = new Set(["globalThis", "self", "window", "global", "fetch", "console", "location", "document", "navigator", "performance", "crypto", "localStorage", "sessionStorage", "indexedDB", "caches", "postMessage", "addEventListener", "removeEventListener", "dispatchEvent", "importScripts", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame", "WebSocket", "Worker", "SharedWorker", "XMLHttpRequest", "Request", "Response", "Headers", "URL", "URLSearchParams", "Object", "Array", "Promise", "Function", "Symbol", "JSON", "Math", "Reflect", "WebAssembly", "process", "Buffer"]);
export function discoverNames(sources: ts.SourceFile[], checker: ts.TypeChecker, map: NameMap,
	next: () => string, reserved: Set<string>, filename: (source: ts.SourceFile) => string,
	preservePublic: boolean, rewriteWord = (value: string) => value) {
	const aliasesBySource = new Map<ts.SourceFile, Set<ts.Symbol>>();
	const add = (table: Record<string, string>, name: string) => {
		const rewritten = rewriteWord(name);
		if (preservePublic && rewritten === name) reserved.add(name);
		if (!Object.hasOwn(table, name)) {
			if (reserved.has(name) || name === "default" || name === "__esModule") table[name] = name;
			else table[name] = rewritten === name ? next() : rewritten;
		}
		return table[name];
	};
	for (const source of sources) {
		const exported: Record<string, string> = {};
		const aliases = globalAliases(source, checker);
		aliasesBySource.set(source, aliases);
		for (const statement of source.statements) {
			if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause))
				for (const specifier of statement.exportClause.elements) exported[specifier.name.text] = add(map.api, specifier.name.text);
			if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamespaceExport(statement.exportClause))
				exported[statement.exportClause.name.text] = add(map.api, statement.exportClause.name.text);
			const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
			if (modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
				!modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
				if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations)
					bindingNames(declaration.name, name => { exported[name.text] = add(map.api, name.text); });
				else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) ||
					ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) && statement.name && ts.isIdentifier(statement.name))
					exported[statement.name.text] = add(map.api, statement.name.text);
			}
		}
		map.exports[filename(source)] = exported;
		const script = !ts.isExternalModule(source) && !source.fileName.endsWith(".cjs") &&
			!(source as ts.SourceFile & { commonJsModuleIndicator?: ts.Node }).commonJsModuleIndicator;
		walk(source, node => {
			if (script) {
				if (ts.isVariableDeclaration(node)) bindingNames(node.name, name => { if (topLevelBinding(name, source)) add(map.globals, name.text); });
				if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && topLevelBinding(node.name, source)) add(map.globals, node.name.text);
			}
			if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
				const target = access(node.left);
				if (target?.name && !hostGlobals.has(target.name) && !/^on[a-z]/.test(target.name) && globalObject(target.object, aliases, checker)) add(map.globals, target.name);
				if (target?.name && ts.isIdentifier(target.object) && target.object.text === "exports") add(map.api, target.name);
				const receiver = target && access(target.object);
				if (target?.name && receiver?.name === "exports" && ts.isIdentifier(receiver.object) && receiver.object.text === "module") add(map.api, target.name);
				if (target?.name === "exports" && ts.isObjectLiteralExpression(node.right)) {
					for (const property of node.right.properties) if ("name" in property) {
						const name = key(property.name); if (name) add(map.api, name);
					}
				}
			}
		});
	}
	return aliasesBySource;
}

interface NameTransformOptions {
	checker: ts.TypeChecker;
	map: NameMap;
	local: (node: ts.Node) => string | undefined;
	exportLocal: (node: ts.ExportSpecifier) => string | undefined;
	globalAliases?: Set<ts.Symbol>;
	rewritePath?: (value: string, node: ts.Node) => string;
	preserveSource?: boolean;
	escapeCharacters?: boolean;
	rewriteWord: (value: string) => string;
}

function mapped(table: Record<string, string>, name: string) {
	return Object.hasOwn(table, name) ? table[name] : undefined;
}

function discoverNamespaces(source: ts.SourceFile, checker: ts.TypeChecker, map: NameMap, globals: Set<ts.Symbol>) {
	const namespaces = new Set<ts.Symbol>();
	const descriptorObjects = new Set<ts.ObjectLiteralExpression>();
	const symbols = (node: ts.Node) => bindingSymbol(checker, node);
	function namespace(node: ts.Expression): boolean {
		node = unwrap(node);
		if (ts.isIdentifier(node)) {
			const symbol = symbols(node);
			if (node.text === "exports" && !symbol?.declarations?.some(declaration =>
				ts.isParameter(declaration) || ts.isVariableDeclaration(declaration))) return true;
			return (!!symbol && namespaces.has(symbol)) ||
				(!!mapped(map.globals, node.text) && !hasBinding(symbol));
		}
		const target = access(node);
		if (target?.name === "exports" && ts.isIdentifier(target.object) && target.object.text === "module" &&
			!symbols(target.object)?.declarations?.some(declaration => ts.isParameter(declaration) || ts.isVariableDeclaration(declaration))) return true;
		if (target?.name && globalObject(target.object, globals, checker) && mapped(map.globals, target.name)) return true;
		return ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
			(ts.isIdentifier(node.expression) && node.expression.text === "require")) && !!node.arguments[0] &&
			(!ts.isStringLiteral(node.arguments[0]) || internalImport(node.arguments[0].text));
	}
	function internalImport(specifier: string) {
		return specifier.startsWith(".") || map.modules.includes(specifier);
	}
	const aliases = new Map<ts.Symbol, ts.Symbol[]>();
	function markNamespace(name: ts.Identifier) {
		const symbol = symbols(name);
		if (symbol) namespaces.add(symbol);
	}
	function trackAlias(name: ts.Identifier, value: ts.Expression) {
		if (namespace(value)) {
			markNamespace(name);
			return;
		}
		const expression = unwrap(value);
		if (!ts.isIdentifier(expression)) return;
		const from = symbols(expression);
		const to = symbols(name);
		if (!from || !to) return;
		const targets = aliases.get(from);
		if (targets) targets.push(to);
		else aliases.set(from, [to]);
	}
	walk(source, node => {
		if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.name.text === "exports") markNamespace(node.name);
		if (ts.isCallExpression(node) && node.arguments.length) {
			const callee = access(node.expression);
			const callback = node.arguments[0];
			if (callee?.name === "then" && ts.isCallExpression(callee.object) &&
				callee.object.expression.kind === ts.SyntaxKind.ImportKeyword && namespace(callee.object) &&
				(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length) {
				const name = callback.parameters[0].name;
				if (ts.isIdentifier(name)) markNamespace(name);
			}
		}
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && internalImport(node.moduleSpecifier.text)) {
			const bindings = node.importClause?.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) markNamespace(bindings.name);
		}
		if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isObjectLiteralExpression(node.arguments[1])) {
			const callee = access(node.expression);
			const exportHelper = (ts.isIdentifier(node.expression) && /export/i.test(node.expression.text)) || callee?.name === "d";
			const object = node.arguments[1];
			if (exportHelper && object.properties.some(property => "name" in property && mapped(map.api, key(property.name) ?? ""))) {
				descriptorObjects.add(object);
				if (ts.isIdentifier(node.arguments[0])) markNamespace(node.arguments[0]);
			}
		}
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			trackAlias(node.name, node.initializer);
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			if (ts.isIdentifier(node.left)) trackAlias(node.left, node.right);
			if (ts.isObjectLiteralExpression(node.right) && access(node.left)?.name === "exports") descriptorObjects.add(node.right);
		}
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && ts.isArrayLiteralExpression(node.expression)) {
			for (const declaration of node.initializer.declarations) {
				if (!ts.isIdentifier(declaration.name)) continue;
				for (const element of node.expression.elements) trackAlias(declaration.name, element);
			}
		}
	});
	for (const symbol of namespaces) {
		for (const alias of aliases.get(symbol) ?? []) namespaces.add(alias);
	}
	return { namespace, internalImport, descriptorObjects };
}

export function transformNames(source: ts.SourceFile, options: NameTransformOptions) {
	const { checker, map, rewriteWord } = options;
	const encodeString = (value: string) => quote(value, options.escapeCharacters !== false);
	const encodeIdentifier = (value: string) => identifier(value, options.escapeCharacters !== false);
	const hasJsx = /\.[jt]sx$/i.test(source.fileName);
	const globals = options.globalAliases ?? globalAliases(source, checker);
	const { namespace, internalImport, descriptorObjects } = discoverNamespaces(source, checker, map, globals);
	const edits = new SourceEdits(source);
	const exports: string[] = [];
	const publicName = (name: string) => mapped(map.api, name) ?? rewriteWord(name);
	function embedded(value: string, node: ts.Node) {
		const path = options.rewritePath?.(value, node) ?? value;
		const parent = node.parent;
		if (path !== value || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) ||
			(ts.isCallExpression(parent) && parent.arguments[0] === node &&
				(parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
					(ts.isIdentifier(parent.expression) && parent.expression.text === "require"))) ||
			/^(?:[a-z][\w+.-]*:\/\/|\/\/|data:|blob:|mailto:)/i.test(value)) return path;
		if (value.length >= 4096 || !/[.(\[]/.test(value)) return rewriteWord(value);
		value = value.replace(/\b(importScripts|import|require|fetch|new\s+(?:Worker|SharedWorker|URL))\(\s*(["'])([^"'\n]+)\2/g,
			(match, _call: string, _quote: string, filename: string) => {
				const rewritten = options.rewritePath?.(filename, node) ?? filename;
				return rewritten === filename ? match : match.replace(filename, rewritten);
			});
		value = value.replace(/(?<![\w$])([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*)|\s*\[\s*(["'])([^"']+)\3\s*\])/g,
			(match, original: string, member: string | undefined, _quote: string, indexed: string) => {
				const generated = mapped(map.globals, original);
				const key = member ?? indexed;
				return generated ? `${generated}[${JSON.stringify(mapped(map.properties, key) ?? publicName(key))}]` : match;
			});
		return rewriteWord(value);
	}
	function edit(node: ts.Node, text: string) { edits.replace(node, text); }
	function local(node: ts.Identifier | ts.PrivateIdentifier) {
		const replacement = options.local(node);
		if (replacement) return replacement;
		return ts.isPrivateIdentifier(node) ? "#" + encodeIdentifier(rewriteWord(node.text.slice(1))) : encodeIdentifier(rewriteWord(node.text));
	}
	function runtimeKey(name: string, object?: ts.Expression, exported = false) {
		if (mapped(map.properties, name)) return map.properties[name];
		if (object && mapped(map.globals, name) && globalObject(object, globals, checker)) return map.globals[name];
		if (mapped(map.api, name) && (exported || (object && namespace(object)))) return map.api[name];
		return rewriteWord(name);
	}
	function propertyKey(node: ts.Node, name: string, exported = false) {
		const actual = runtimeKey(name, undefined, exported);
		return ts.isPropertyAssignment(node.parent) && name === "__proto__" ? encodeString(actual) : `[${encodeString(actual)}]`;
	}
	function publicBindings(name: ts.BindingName) {
		bindingNames(name, node => { exports.push(`${local(node)} as ${publicName(node.text)}`); });
	}
	for (const statement of source.statements) {
		const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
		const exportToken = modifiers?.find(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
		if (!exportToken || modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword)) continue;
		if (modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword)) continue;
		const before = exports.length;
		if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) publicBindings(declaration.name);
		else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) publicBindings(statement.name);
		else if ((ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && statement.name)
			exports.push(`type ${local(statement.name)} as ${publicName(statement.name.text)}`);
		else if ((ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) && ts.isIdentifier(statement.name)) publicBindings(statement.name);
		if (exports.length !== before) edit(exportToken, "");
	}
	walk(source, node => {
		if (ts.isNamespaceExport(node)) { edit(node.name, publicName(node.name.text)); return; }
		if (ts.isIdentifier(node) && node.text === "const" && ts.isTypeReferenceNode(node.parent) &&
			node.parent.typeName === node) return;
		if (ts.isIdentifier(node) && ts.isMetaProperty(node.parent)) return;
		if (ts.isIdentifier(node) && ts.isModuleDeclaration(node.parent) &&
			(node.parent.flags & ts.NodeFlags.GlobalAugmentation)) return;
		let jsxTag: ts.Node | undefined;
		for (let parent = hasJsx && (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) ? node.parent : undefined; parent; parent = parent.parent) {
			if (ts.isJsxOpeningElement(parent) || ts.isJsxClosingElement(parent) || ts.isJsxSelfClosingElement(parent)) {
				if (node.pos >= parent.tagName.pos && node.end <= parent.tagName.end) jsxTag = parent.tagName;
				break;
			}
			if (ts.isJsxExpression(parent) || ts.isStatement(parent)) break;
		}
		if (jsxTag) {
			if (ts.isIdentifier(node)) {
				if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
					edit(node, runtimeKey(node.text, node.parent.expression));
				else if (!/^[a-z]/.test(node.text)) edit(node, options.local(node) ?? rewriteWord(node.text));
			}
			return;
		}
		if (node.parent && ts.isJsxNamespacedName(node.parent)) return;
		if (node.parent && ts.isJsxAttribute(node.parent)) {
			if (node.parent.name === node && ts.isIdentifier(node)) edit(node, runtimeKey(node.text));
			return;
		}
		if (ts.isShorthandPropertyAssignment(node)) {
			const name = node.name.text;
			const symbol = checker.getShorthandAssignmentValueSymbol(node);
			const declaration = symbol?.valueDeclaration;
			const value = declaration && "name" in declaration ? options.local((declaration as ts.VariableDeclaration).name) : undefined;
			edit(node.name, `${propertyKey(node.name, name, descriptorObjects.has(node.parent))}: ${value ?? local(node.name)}`);
			return;
		}
		if (ts.isExportSpecifier(node)) {
			const declaration = node.parent.parent;
			const reexport = ts.isExportDeclaration(declaration) && declaration.moduleSpecifier;
			const imported = node.propertyName ?? node.name;
			const value = reexport ? (ts.isStringLiteral(reexport) && internalImport(reexport.text) ? publicName(imported.text) : encodeIdentifier(imported.text)) : options.exportLocal(node) ?? local(imported as ts.Identifier);
			edit(node, `${node.isTypeOnly ? "type " : ""}${value} as ${publicName(node.name.text)}`);
			return;
		}
		if (ts.isImportSpecifier(node)) {
			const declaration = node.parent.parent.parent;
			const specifier = ts.isImportDeclaration(declaration) && ts.isStringLiteral(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : "";
			const original = (node.propertyName ?? node.name).text;
			edit(node, `${node.isTypeOnly ? "type " : ""}${internalImport(specifier) ? publicName(original) : encodeIdentifier(original)} as ${local(node.name)}`);
			return;
		}
		if (ts.isPropertyAccessExpression(node) && !ts.isPrivateIdentifier(node.name)) {
			edits.add(node.expression.end, node.end, `${node.questionDotToken ? "?." : ""}[${encodeString(runtimeKey(node.name.text, node.expression))}]`);
			return;
		}
		if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
			const parent = node.parent;
			if (ts.isShorthandPropertyAssignment(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isNamespaceExport(parent) ||
				(ts.isPropertyAccessExpression(parent) && parent.name === node && !ts.isPrivateIdentifier(node))) return;
			const property = ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
				ts.isPropertySignature(parent) || ts.isMethodSignature(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node) ||
				(ts.isBindingElement(parent) && parent.propertyName === node);
			if (property && !ts.isPrivateIdentifier(node)) {
				if (ts.isBindingElement(parent)) {
					const declaration = parent.parent.parent;
					const initializer = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
					edit(node, `[${encodeString(runtimeKey(node.text, initializer))}]`);
				} else edit(node, propertyKey(node, node.text, ts.isObjectLiteralExpression(parent.parent) && descriptorObjects.has(parent.parent)));
			} else if (ts.isBindingElement(parent) && parent.name === node && !parent.propertyName && !parent.dotDotDotToken && ts.isObjectBindingPattern(parent.parent)) {
				const declaration = parent.parent.parent;
				const initializer = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
				edit(node, `[${encodeString(runtimeKey(node.text, initializer))}]: ${local(node)}`);
			} else if (ts.isQualifiedName(parent) && parent.right === node) edit(node, runtimeKey(node.text, parent.left as ts.Expression));
			else edit(node, local(node));
		}
		if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
			const parent = node.parent;
			if (ts.isStringLiteral(node) && ts.isExpressionStatement(parent) && node.text === "use strict") return;
			const property = (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
				ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node;
			if (property) edit(node, propertyKey(node, node.text, ts.isObjectLiteralExpression(parent.parent) && descriptorObjects.has(parent.parent)));
			else if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
				edit(node, encodeString(runtimeKey(node.text, parent.expression)));
			else if (ts.isBindingElement(parent) && parent.propertyName === node) edit(node, propertyKey(node, node.text));
			else if (ts.isComputedPropertyName(parent)) edit(node, encodeString(runtimeKey(node.text)));
			else if (ts.isCallExpression(parent) && parent.arguments[1] === node && access(parent.expression)?.name &&
				["defineProperty", "getOwnPropertyDescriptor", "get", "set", "has", "hasOwn"].includes(access(parent.expression)!.name!))
				edit(node, encodeString(runtimeKey(node.text, parent.arguments[0])));
			else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword && parent.left === node)
				edit(node, encodeString(runtimeKey(node.text, parent.right)));
			else if (ts.isStringLiteral(node) && (node.text.length < 4096 || map.words)) {
				const value = embedded(node.text, node);
				if (node.text.length < 4096 || value !== node.text) edit(node, encodeString(value));
			}
		}
		if (ts.isNoSubstitutionTemplateLiteral(node) && !ts.isTaggedTemplateExpression(node.parent)) edit(node, encodeString(embedded(node.text, node)));
		if ((ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && !ts.isTaggedTemplateExpression((ts.isTemplateSpan(node.parent) ? node.parent.parent : node.parent).parent)) {
			const content = encodeString(embedded(node.text, node)).slice(1, -1)
				.replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
			edit(node, (ts.isTemplateHead(node) ? "`" : "}") + content + (ts.isTemplateTail(node) ? "`" : "${"));
		}
	});
	let text = edits.apply();
	if (exports.length) text += `\nexport { ${[...new Set(exports)].join(", ")} };\n`;
	return validateOutput(source.fileName, text, options.preserveSource);
}

function validateOutput(filename: string, text: string, preserveSource = false) {
	const scriptKind = /\.tsx$/i.test(filename) ? ts.ScriptKind.TSX : /\.jsx$/i.test(filename) ? ts.ScriptKind.JSX :
		/\.[cm]?ts$/i.test(filename) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
	const parsed = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, false, scriptKind);
	const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
	if (diagnostics.length) throw new Error(`Invalid transformed source: ${filename}\n` + diagnostics.map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")).join("\n"));
	if (preserveSource || !/\/[/*]/.test(text)) return text;
	const comments = new SourceEdits(parsed);
	walk(parsed, node => {
		for (const range of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])])
			comments.add(range.pos, range.end, "");
	});
	return comments.apply();
}

export function rewriteCalls(code: string, map: NameMap) {
	if (map.version !== 1) throw new Error("Unsupported rename map.");
	const project = new Project({
		useInMemoryFileSystem: true, skipFileDependencyResolution: true,
		compilerOptions: { allowJs: true, noLib: true, noResolve: true, target: ts.ScriptTarget.ESNext }
	});
	const source = project.createSourceFile("caller.js", code).compilerNode;
	const checker = project.getTypeChecker().compilerObject;
	return transformNames(source, {
		checker, map, rewriteWord: wordRewriter(map.words), escapeCharacters: map.escapeCharacters,
		local(node) {
			if (!ts.isIdentifier(node)) return;
			const symbol = checker.getSymbolAtLocation(node);
			if (!hasBinding(symbol))
				return Object.hasOwn(map.globals, node.text) ? map.globals[node.text] : undefined;
		},
		exportLocal(node) { return (node.propertyName ?? node.name).text; },
	});
}
