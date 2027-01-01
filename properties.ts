import { ts } from "ts-morph";
import { walk } from "./names.js";

type Owner = ts.ObjectLiteralExpression | ts.ClassDeclaration;

function localDeclaration(node: ts.VariableStatement | ts.ClassDeclaration) {
	return ts.isBlock(node.parent) || (ts.isSourceFile(node.parent) && ts.isExternalModule(node.parent) &&
		!ts.getModifiers(node)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword));
}

function constant(node: ts.Node) {
	return ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
		ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) &&
		ts.isVariableStatement(node.parent.parent) && localDeclaration(node.parent.parent) ? node.name : undefined;
}

function memberKey(name: ts.PropertyName) {
	if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name;
	if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) return name.expression;
}

export function localProperties(source: ts.SourceFile, checker: ts.TypeChecker, allocate: (key: string) => string | undefined) {
	const result = new Map<ts.Node, string>();
	const owners = new Map<ts.Symbol, Owner>();
	const instances = new Map<ts.Symbol, ts.ClassDeclaration>();
	const invalid = new Set<Owner>();
	const uses = new Map<Owner, Map<string, ts.Node[]>>();
	const methods = new Map<Owner, Set<string>>();
	const names = new Set<string>();
	function register(name: ts.Identifier, owner: Owner) {
		const symbol = checker.getSymbolAtLocation(name);
		if (!symbol) return;
		names.add(name.text);
		owners.set(symbol, owner);
		uses.set(owner, new Map());
		methods.set(owner, new Set());
	}
	walk(source, node => {
		if (ts.isClassDeclaration(node) && node.name && !node.heritageClauses && localDeclaration(node))
			register(node.name, node);
		if (ts.isObjectLiteralExpression(node)) {
			const name = constant(node.parent);
			if (name && ts.isVariableDeclaration(node.parent) && node.parent.initializer === node) register(name, node);
		}
	});
	if (!owners.size) return result;
	function record(owner: Owner, key: ts.Identifier | ts.StringLiteralLike) {
		const table = uses.get(owner)!;
		const nodes = table.get(key.text);
		if (nodes) nodes.push(key);
		else table.set(key.text, [key]);
	}
	function reference(owner: Owner, node: ts.Node) {
		const parent = node.parent;
		let key: ts.Identifier | ts.StringLiteralLike;
		if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
			if (ts.isPrivateIdentifier(parent.name)) return;
			key = parent.name;
		} else if (ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteralLike(parent.argumentExpression)) {
			key = parent.argumentExpression;
		} else {
			invalid.add(owner);
			return;
		}
		const called = ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
		if (methods.get(owner)!.has(key.text) !== called ||
			(ts.isBinaryExpression(parent.parent) && parent.parent.left === parent &&
				parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isFunctionExpression(parent.parent.right)))
			invalid.add(owner);
		record(owner, key);
	}
	for (const owner of owners.values()) {
		const members = ts.isClassDeclaration(owner) ? owner.members : owner.properties;
		for (const member of members) {
			if (!ts.isMethodDeclaration(member)) continue;
			const key = memberKey(member.name);
			if (key) methods.get(owner)!.add(key.text);
		}
		for (const member of members) {
			if (ts.canHaveModifiers(member) && ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)) {
				invalid.add(owner);
				break;
			}
			if (!ts.isConstructorDeclaration(member)) {
				if (!member.name || ts.isShorthandPropertyAssignment(member) || ts.isSpreadAssignment(member)) {
					invalid.add(owner);
					break;
				}
				if (!ts.isPrivateIdentifier(member.name)) {
					const key = memberKey(member.name);
					if (!key) { invalid.add(owner); break; }
					record(owner, key);
				}
			}
			walk(member, part => {
				if (ts.isConstructorDeclaration(member) && ts.isReturnStatement(part) && part.expression) invalid.add(owner);
				if (part.kind === ts.SyntaxKind.ThisKeyword) {
					if (ts.isPropertyAssignment(member) || ts.isPropertyDeclaration(member)) {
						invalid.add(owner);
						return;
					}
					let scope = part.parent;
					while (scope !== member && (!ts.isFunctionLike(scope) || ts.isArrowFunction(scope)) && !ts.isClassLike(scope)) scope = scope.parent;
					if (scope === member) reference(owner, part);
				}
			});
		}
	}
	for (const [symbol, owner] of owners) {
		if (ts.isClassDeclaration(owner)) instances.set(symbol, owner);
	}
	function symbolOf(node: ts.Identifier) {
		return ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
	}
	if (instances.size) walk(source, node => {
		if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || !names.has(node.expression.text)) return;
		const owner = instances.get(symbolOf(node.expression)!);
		if (!owner) return;
		const name = constant(node.parent);
		const symbol = name && checker.getSymbolAtLocation(name);
		if (name && symbol) {
			names.add(name.text);
			owners.set(symbol, owner);
		} else reference(owner, node);
	});
	walk(source, node => {
		if (!ts.isIdentifier(node) || !names.has(node.text)) return;
		const parent = node.parent;
		if ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
			((ts.isVariableDeclaration(parent) || ts.isClassDeclaration(parent)) && parent.name === node)) return;
		const symbol = ts.isExportSpecifier(parent) ? checker.getExportSpecifierLocalTargetSymbol(parent) : symbolOf(node);
		const owner = symbol && owners.get(symbol);
		if (!owner || invalid.has(owner)) return;
		if (instances.has(symbol)) {
			if (!ts.isNewExpression(parent) || parent.expression !== node) invalid.add(owner);
		} else reference(owner, node);
	});
	for (const [owner, table] of uses) {
		if (invalid.has(owner)) continue;
		for (const [name, nodes] of table) {
			if (!nodes.some(node => {
				const member = ts.isComputedPropertyName(node.parent) ? node.parent.parent : node.parent;
				return member.parent === owner;
			})) continue;
			const replacement = allocate(name);
			if (replacement) for (const node of nodes) result.set(node, replacement);
		}
	}
	return result;
}
