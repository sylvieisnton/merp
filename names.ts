import { Project, ts } from "ts-morph";
import { SourceEdits } from "./edits.js";

export interface NameMap {
	version: 1;
	api: Record<string, string>;
	globals: Record<string, string>;
	globalNamespaces?: string[];
	properties: Record<string, string>;
	exports: Record<string, Record<string, string>>;
	modules: string[];
	bindings: { file: string; original: string; obfuscated: string; kind: string }[];
	files?: Record<string, string>;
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
	if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
	if (ts.isComputedPropertyName(node) && !ts.isIdentifier(node.expression)) return key(node.expression);
}
function access(node: ts.Expression) {
	node = unwrap(node);
	if (ts.isPropertyAccessExpression(node)) return { object: node.expression, name: node.name.text };
	if (ts.isElementAccessExpression(node) && !ts.isIdentifier(node.argumentExpression)) return { object: node.expression, name: key(node.argumentExpression) };
}
const reflectionKeys = new Map([
	["Object", new Set(["defineProperty", "getOwnPropertyDescriptor", "hasOwn"])],
	["Reflect", new Set(["defineProperty", "getOwnPropertyDescriptor", "get", "set", "has", "deleteProperty"])],
]);
function reflection(call: ts.CallExpression, checker: ts.TypeChecker) {
	const callee = access(call.expression);
	return callee?.name && ts.isIdentifier(callee.object) && reflectionKeys.get(callee.object.text)?.has(callee.name) &&
		!hasBinding(checker.getSymbolAtLocation(callee.object)) ? callee.name : undefined;
}
function commonJs(node: ts.Expression, name: string, checker: ts.TypeChecker) {
	return ts.isIdentifier(node) && node.text === name && !bindingSymbol(checker, node)?.declarations?.some(declaration =>
		ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) || ts.isImportSpecifier(declaration));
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
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
			ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) &&
			globalObject(node.initializer, aliases, checker)) {
			const symbol = checker.getSymbolAtLocation(node.name);
			if (symbol) aliases.add(symbol);
		}
		if (!ts.isCallExpression(node) || !node.arguments.length) return;
		const callee = unwrap(node.expression);
		if (!ts.isFunctionExpression(callee) && !ts.isArrowFunction(callee)) return;
		for (let i = 0; i < callee.parameters.length && i < node.arguments.length; i++) {
			const root = globalObject(node.arguments[i], aliases, checker);
			const name = callee.parameters[i].name;
			if (root && ts.isIdentifier(name)) { const symbol = checker.getSymbolAtLocation(name); if (symbol) aliases.add(symbol); }
		}
	});
	return aliases;
}
export function topLevelBinding(name: ts.Node, source: ts.SourceFile) {
	let declaration = name;
	if (ts.isFunctionDeclaration(name.parent) || ts.isClassDeclaration(name.parent)) declaration = name.parent;
	let hoisted = false;
	while (declaration.parent && declaration.parent !== source) {
		if (ts.isFunctionLike(declaration.parent) || ts.isClassLike(declaration.parent)) return false;
		if (ts.isVariableDeclarationList(declaration.parent)) hoisted = !(declaration.parent.flags & ts.NodeFlags.BlockScoped);
		if (!hoisted && (ts.isBlock(declaration.parent) || ts.isCatchClause(declaration.parent) ||
			ts.isCaseBlock(declaration.parent) || ts.isForStatement(declaration.parent) ||
			ts.isForInStatement(declaration.parent) || ts.isForOfStatement(declaration.parent))) return false;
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
	preservePublic: boolean) {
	const aliasesBySource = new Map<ts.SourceFile, Set<ts.Symbol>>();
	const publications = new Map<ts.SourceFile, { name: string; value: ts.Expression }[]>();
	const add = (table: Record<string, string>, name: string) => {
		if (preservePublic) reserved.add(name);
		if (!Object.hasOwn(table, name)) {
			if (reserved.has(name) || name === "default" || name === "__esModule") table[name] = name;
			else table[name] = next();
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
			if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isStringLiteralLike(node.arguments[1]) &&
				reflection(node, checker) === "defineProperty" && globalObject(node.arguments[0], aliases, checker)) {
				const name = node.arguments[1].text;
				if (!hostGlobals.has(name) && !/^on[a-z]/.test(name)) add(map.globals, name);
			}
			if (script) {
				if (ts.isVariableDeclaration(node)) bindingNames(node.name, name => { if (topLevelBinding(name, source)) add(map.globals, name.text); });
				if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name && topLevelBinding(node.name, source)) add(map.globals, node.name.text);
			}
			if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
				const target = access(node.left);
				if (target?.name && !hostGlobals.has(target.name) && !/^on[a-z]/.test(target.name) && globalObject(target.object, aliases, checker)) {
					add(map.globals, target.name);
					if (!publications.has(source)) publications.set(source, []);
					publications.get(source)!.push({ name: target.name, value: node.right });
				}
				if (target?.name && commonJs(target.object, "exports", checker)) add(map.api, target.name);
				const receiver = target && access(target.object);
				if (target?.name && receiver?.name === "exports" && commonJs(receiver.object, "module", checker)) add(map.api, target.name);
				if (target?.name === "exports" && commonJs(target.object, "module", checker) && ts.isObjectLiteralExpression(node.right)) {
					for (const property of node.right.properties) if ("name" in property) {
						const name = key(property.name); if (name) add(map.api, name);
					}
				}
			}
		});
	}
	for (const source of sources) {
		const { namespaceKeys } = discoverNamespaces(source, checker, map, aliasesBySource.get(source)!);
		for (const name of namespaceKeys) {
			if (name === "default" || name === "__esModule" || Object.hasOwn(map.api, name)) continue;
			if (Object.hasOwn(map.properties, name)) {
				map.api[name] = map.properties[name];
				continue;
			}
			add(map.api, name);
		}
	}
	if (Object.keys(map.api).length) {
		const published = new Set(map.globalNamespaces);
		for (const [source, entries] of publications) {
			const { namespace } = discoverNamespaces(source, checker, map, aliasesBySource.get(source)!);
			for (const entry of entries) if (namespace(entry.value)) published.add(entry.name);
		}
		if (published.size) map.globalNamespaces = [...published];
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
	members?: Map<ts.Node, string>;
	scriptTemplate?: (head: string, filename: string) => boolean;
}

function arraySource(pattern: ts.ArrayBindingPattern, index: number) {
	const declaration = pattern.parent;
	if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return;
	let value = unwrap(declaration.initializer);
	if (ts.isCallExpression(value)) {
		const callee = access(value.expression);
		if (!callee || (callee.name !== "all" && callee.name !== "allSettled")) return;
		const first = value.arguments[0];
		if (!first) return;
		value = unwrap(first);
	}
	if (!ts.isArrayLiteralExpression(value)) return;
	const element = value.elements[index];
	return element && ts.isExpression(element) ? element : undefined;
}
function bindingSource(pattern: ts.ObjectBindingPattern): ts.Expression | undefined {
	if (ts.isVariableDeclaration(pattern.parent)) return pattern.parent.initializer;
	if (ts.isBindingElement(pattern.parent) && pattern.parent.name === pattern &&
		ts.isArrayBindingPattern(pattern.parent.parent)) {
		const array = pattern.parent.parent;
		return arraySource(array, array.elements.indexOf(pattern.parent));
	}
	return;
}
function mapped(table: Record<string, string>, name: string) {
	return Object.hasOwn(table, name) ? table[name] : undefined;
}

function discoverNamespaces(source: ts.SourceFile, checker: ts.TypeChecker, map: NameMap, globals: Set<ts.Symbol>) {
	const globalNamespaces = new Set(map.globalNamespaces);
	const descriptorObjects = new Set<ts.ObjectLiteralExpression>();
	const namespaceKeys = new Set<string>();
	const symbols = (node: ts.Node) => bindingSymbol(checker, node);
	const initializers = new Map<ts.Symbol, ts.Expression[]>();
	const namespaceParams = new Set<ts.Symbol>();
	const activeSymbols = new Set<ts.Symbol>();
	const activeFunctions = new Set<ts.Node>();
	function internalImport(specifier: string) {
		return specifier.startsWith(".") || map.modules.includes(specifier);
	}
	function addInitializer(name: ts.Identifier, value: ts.Expression) {
		const symbol = symbols(name);
		if (!symbol) return;
		const values = initializers.get(symbol);
		if (values) values.push(value);
		else initializers.set(symbol, [value]);
	}
	function staticPropertyName(node: ts.ObjectLiteralElementLike) {
		if (ts.isShorthandPropertyAssignment(node)) return node.name.text;
		if (!("name" in node) || !node.name) return;
		if (ts.isComputedPropertyName(node.name)) {
			const expression = unwrap(node.name.expression);
			if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) return expression.text;
			return;
		}
		return key(node.name);
	}
	function collectObjectKeys(node: ts.ObjectLiteralExpression) {
		for (const property of node.properties) {
			const name = staticPropertyName(property);
			if (name !== undefined) namespaceKeys.add(name);
		}
	}
	function isNamespaceDescriptor(property: ts.ObjectLiteralElementLike) {
		if (ts.isGetAccessorDeclaration(property) || ts.isMethodDeclaration(property)) return true;
		if (!ts.isPropertyAssignment(property)) return false;
		const value = unwrap(property.initializer);
		return ts.isArrowFunction(value) || ts.isFunctionExpression(value);
	}
	function isNamespaceObject(node: ts.ObjectLiteralExpression) {
		if (!node.properties.length) return false;
		let mappedAll = true;
		let descriptorAll = true;
		for (const property of node.properties) {
			if (ts.isSpreadAssignment(property)) return false;
			const name = staticPropertyName(property);
			if (name === undefined) return false;
			if (!mapped(map.api, name)) mappedAll = false;
			if (!isNamespaceDescriptor(property)) descriptorAll = false;
		}
		return mappedAll || descriptorAll;
	}
	function functionReturnsNamespace(node: ts.FunctionLikeDeclaration) {
		const body = node.body;
		if (!body) return false;
		if (!ts.isBlock(body)) return namespace(body);
		if (activeFunctions.has(node)) return false;
		activeFunctions.add(node);
		let found = false;
		let invalid = false;
		const visit = (part: ts.Node) => {
			if (part !== body && (ts.isFunctionLike(part) || ts.isClassLike(part))) return;
			if (ts.isReturnStatement(part)) {
				if (!part.expression) return;
				if (namespace(part.expression)) found = true;
				else invalid = true;
				return;
			}
			ts.forEachChild(part, visit);
		};
		visit(body);
		activeFunctions.delete(node);
		return found && !invalid;
	}
	function namespace(node: ts.Expression): boolean {
		node = unwrap(node);
		if (ts.isIdentifier(node)) {
			const symbol = symbols(node);
			if (commonJs(node, "exports", checker)) return true;
			if (symbol) {
				if (namespaceParams.has(symbol)) return true;
				const values = initializers.get(symbol);
				if (values && !activeSymbols.has(symbol)) {
					activeSymbols.add(symbol);
					const result = values.some(value => namespace(value));
					activeSymbols.delete(symbol);
					if (result) return true;
				}
			}
			return globalNamespaces.has(node.text) && !hasBinding(symbol);
		}
		const target = access(node);
		if (target?.name === "exports" && commonJs(target.object, "module", checker)) return true;
		if (target?.name && globalObject(target.object, globals, checker) && globalNamespaces.has(target.name)) return true;
		if (ts.isObjectLiteralExpression(node)) {
			const result = isNamespaceObject(node);
			if (result) collectObjectKeys(node);
			return result;
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) return namespace(node.right);
		if (ts.isCommaListExpression(node)) {
			const last = node.elements[node.elements.length - 1];
			return last ? namespace(last) : false;
		}
		if (ts.isConditionalExpression(node)) return namespace(node.whenTrue) && namespace(node.whenFalse);
		if (ts.isCallExpression(node)) {
			if ((node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) && node.expression.text === "require")) && !!node.arguments[0] &&
				(!ts.isStringLiteral(node.arguments[0]) || internalImport(node.arguments[0].text))) return true;
			const callee = access(node.expression);
			const callback = node.arguments[0];
			if (callee?.name === "then" && callback &&
				(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && functionReturnsNamespace(callback)) return true;
			const first = callback && unwrap(callback);
			if (first && ts.isObjectLiteralExpression(first) && isNamespaceObject(first)) {
				collectObjectKeys(first);
				return true;
			}
			if (first && (ts.isArrowFunction(first) || ts.isFunctionExpression(first)) && functionReturnsNamespace(first)) return true;
		}
		return false;
	}
	walk(source, node => {
		if (ts.isCallExpression(node) && node.arguments.length) {
			const callee = access(node.expression);
			const callback = node.arguments[0];
			if (callee?.name === "then" && ts.isCallExpression(callee.object) &&
				callee.object.expression.kind === ts.SyntaxKind.ImportKeyword && namespace(callee.object) &&
				(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters.length) {
				const name = callback.parameters[0].name;
				if (ts.isIdentifier(name)) {
					const symbol = symbols(name);
					if (symbol) namespaceParams.add(symbol);
				}
			}
		}
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && internalImport(node.moduleSpecifier.text)) {
			const bindings = node.importClause?.namedBindings;
			if (bindings && ts.isNamespaceImport(bindings)) {
				const symbol = symbols(bindings.name);
				if (symbol) namespaceParams.add(symbol);
			}
		}
		if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isObjectLiteralExpression(node.arguments[1])) {
			const callee = access(node.expression);
			const exportHelper = (ts.isIdentifier(node.expression) && /export/i.test(node.expression.text)) || callee?.name === "d";
			const object = node.arguments[1];
			if (exportHelper && object.properties.some(property => "name" in property && mapped(map.api, key(property.name) ?? ""))) {
				descriptorObjects.add(object);
				if (ts.isIdentifier(node.arguments[0])) {
					const symbol = symbols(node.arguments[0]);
					if (symbol) namespaceParams.add(symbol);
				}
			}
		}
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			addInitializer(node.name, node.initializer);
		}
		if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
			if (ts.isIdentifier(node.left)) addInitializer(node.left, node.right);
			if (ts.isObjectLiteralExpression(node.right) && access(node.left)?.name === "exports" && namespace(node.left)) descriptorObjects.add(node.right);
		}
		if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && ts.isArrayLiteralExpression(node.expression)) {
			for (const declaration of node.initializer.declarations) {
				if (!ts.isIdentifier(declaration.name)) continue;
				for (const element of node.expression.elements) {
					if (ts.isExpression(element)) addInitializer(declaration.name, element);
				}
			}
		}
	});
	walk(source, node => {
		if (!ts.isObjectBindingPattern(node)) return;
		const value = bindingSource(node);
		if (!value || !namespace(value)) return;
		for (const element of node.elements) {
			if (!ts.isBindingElement(element) || element.dotDotDotToken) continue;
			const name = key(element.propertyName ?? element.name);
			if (name !== undefined) namespaceKeys.add(name);
		}
	});
	return { namespace, internalImport, descriptorObjects, namespaceKeys };
}

export function transformNames(source: ts.SourceFile, options: NameTransformOptions) {
	const { checker, map } = options;
	const encodeString = (value: string) => quote(value, options.escapeCharacters !== false);
	const encodeIdentifier = (value: string) => identifier(value, options.escapeCharacters !== false);
	const hasJsx = /\.[jt]sx$/i.test(source.fileName);
	const globals = options.globalAliases ?? globalAliases(source, checker);
	const { namespace, internalImport, descriptorObjects } = discoverNamespaces(source, checker, map, globals);
	const edits = new SourceEdits(source);
	const exports: string[] = [];
	const publicName = (name: string) => mapped(map.api, name) ?? name;
	const scripts = new Map<ts.Node, string>();
	function script(node: ts.TemplateExpression) {
		const pieces = [node.head, ...node.templateSpans.map(span => span.literal)];
		let separator = "__MERP_INTERPOLATION__";
		while (pieces.some(piece => piece.text.includes(separator))) separator += "_";
		const code = pieces.map(piece => piece.text).join(separator);
		const rewritten = rewriteCalls(code, { ...map, escapeCharacters: false }).split(separator);
		if (rewritten.length !== pieces.length) throw new Error("Cannot safely rewrite script interpolation.");
		pieces.forEach((piece, index) => scripts.set(piece, rewritten[index]));
	}
	function edit(node: ts.Node, text: string) { edits.replace(node, text); }
	function local(node: ts.Identifier | ts.PrivateIdentifier) {
		const replacement = options.local(node);
		if (replacement) return replacement;
		return ts.isPrivateIdentifier(node) ? "#" + encodeIdentifier(node.text.slice(1)) : encodeIdentifier(node.text);
	}
	function runtimeKey(name: string, object?: ts.Expression, exported = false) {
		if (object && mapped(map.globals, name) && globalObject(object, globals, checker)) return map.globals[name];
		if (mapped(map.api, name) && (exported || (object && namespace(object)))) return map.api[name];
		return mapped(map.properties, name) ?? name;
	}
	function assignmentReceiver(member: ts.Node) {
		const object = member.parent;
		if (!ts.isObjectLiteralExpression(object)) return;
		if (ts.isBinaryExpression(object.parent) && object.parent.left === object &&
			object.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return object.parent.right;
		return object;
	}
	function propertyKey(node: ts.Node, name: string, exported = false) {
		const actual = options.members?.get(node) ?? runtimeKey(name, assignmentReceiver(node.parent), exported);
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
		if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent) &&
			options.scriptTemplate?.(node.head.text, source.fileName)) script(node);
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
				else if (!/^[a-z]/.test(node.text)) edit(node, options.local(node) ?? node.text);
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
			const name = options.members?.get(node.name) ?? runtimeKey(node.name.text, node.expression);
			edits.add(node.expression.end, node.end, `${node.questionDotToken ? "?." : ""}[${encodeString(name)}]`);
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
					const initializer = ts.isObjectBindingPattern(parent.parent) ? bindingSource(parent.parent) : undefined;
					edit(node, `[${encodeString(runtimeKey(node.text, initializer))}]`);
				} else edit(node, propertyKey(node, node.text, ts.isObjectLiteralExpression(parent.parent) && descriptorObjects.has(parent.parent)));
			} else if (ts.isBindingElement(parent) && parent.name === node && !parent.propertyName && !parent.dotDotDotToken && ts.isObjectBindingPattern(parent.parent)) {
				const initializer = bindingSource(parent.parent);
				edit(node, `[${encodeString(runtimeKey(node.text, initializer))}]: ${local(node)}`);
			} else if (ts.isQualifiedName(parent) && parent.right === node) edit(node, runtimeKey(node.text, parent.left as ts.Expression));
			else edit(node, local(node));
		}
		if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
			const parent = node.parent;
			if (ts.isTaggedTemplateExpression(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return;
			if (ts.isStringLiteral(node) && ts.isExpressionStatement(parent) && node.text === "use strict") return;
			const property = (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
				ts.isGetAccessor(parent) || ts.isSetAccessor(parent)) && parent.name === node;
			if (property) edit(node, propertyKey(node, node.text, ts.isObjectLiteralExpression(parent.parent) && descriptorObjects.has(parent.parent)));
			else if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
				edit(node, encodeString(options.members?.get(node) ?? runtimeKey(node.text, parent.expression)));
			else if (ts.isBindingElement(parent) && parent.propertyName === node) {
				const initializer = ts.isObjectBindingPattern(parent.parent) ? bindingSource(parent.parent) : undefined;
				edit(node, `[${encodeString(runtimeKey(node.text, initializer))}]`);
			}
			else if (ts.isComputedPropertyName(parent)) {
				const receiver = ts.isBindingElement(parent.parent) && ts.isObjectBindingPattern(parent.parent.parent)
					? bindingSource(parent.parent.parent)
					: assignmentReceiver(parent.parent);
				const exported = ts.isObjectLiteralExpression(parent.parent.parent) && descriptorObjects.has(parent.parent.parent);
				edit(node, encodeString(options.members?.get(node) ?? runtimeKey(node.text, receiver, exported)));
			}
			else if (ts.isCallExpression(parent) && parent.arguments[1] === node && reflection(parent, checker))
				edit(node, encodeString(runtimeKey(node.text, parent.arguments[0])));
			else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.InKeyword && parent.left === node)
				edit(node, encodeString(runtimeKey(node.text, parent.right)));
			else if (ts.isNoSubstitutionTemplateLiteral(node) && options.scriptTemplate?.(node.text, source.fileName)) {
				edit(node, encodeString(rewriteCalls(node.text, { ...map, escapeCharacters: false })));
			} else if (ts.isStringLiteralLike(node) && node.text.length < 4096) {
				edit(node, encodeString(options.rewritePath?.(node.text, node) ?? node.text));
			}
		}
		if ((ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && !ts.isTaggedTemplateExpression((ts.isTemplateSpan(node.parent) ? node.parent.parent : node.parent).parent)) {
			const content = encodeString(scripts.get(node) ?? node.text).slice(1, -1)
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
		checker, map, escapeCharacters: map.escapeCharacters,
		local(node) {
			if (!ts.isIdentifier(node)) return;
			const symbol = checker.getSymbolAtLocation(node);
			if (!hasBinding(symbol))
				return Object.hasOwn(map.globals, node.text) ? map.globals[node.text] : undefined;
		},
		exportLocal(node) { return (node.propertyName ?? node.name).text; },
	});
}
