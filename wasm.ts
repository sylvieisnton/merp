import type { NameMap } from "./names.js";

function size(value: number) {
	const bytes = [];
	do {
		const low = value & 127;
		value >>>= 7;
		bytes.push(value ? low | 128 : low);
	} while (value);
	return Buffer.from(bytes);
}

export function rewriteWasm(input: Uint8Array, map: Pick<NameMap, "properties">): Uint8Array {
	const bytes = Buffer.from(input);
	const original = new WebAssembly.Module(bytes);
	const output: Buffer[] = [bytes.subarray(0, 8)];
	let offset = 8;
	function uint() {
		let value = 0;
		for (let shift = 0; shift < 35 && offset < bytes.length; shift += 7) {
			const byte = bytes[offset++];
			value += (byte & 127) * 2 ** shift;
			if (byte < 128) return value;
		}
		throw new Error("Unsupported WebAssembly integer.");
	}
	function limits() {
		const flags = uint();
		if (flags & ~3) throw new Error("Unsupported WebAssembly limits.");
		uint();
		if (flags & 1) uint();
	}
	function valueType() {
		const type = bytes[offset++];
		if (type === 0x63 || type === 0x64) uint();
	}
	function descriptor() {
		switch (bytes[offset++]) {
			case 0: uint(); break;
			case 1: valueType(); limits(); break;
			case 2: limits(); break;
			case 3: valueType(); offset++; break;
			case 4: offset++; uint(); break;
			default: throw new Error("Unsupported WebAssembly import descriptor.");
		}
	}
	const imported = WebAssembly.Module.imports(original);
	const exported = WebAssembly.Module.exports(original);
	const rename = (name: string) => Object.hasOwn(map.properties, name) ? map.properties[name] : name;
	const fields = new Map<string, string>();
	for (const entry of imported) {
		const key = JSON.stringify([entry.module, rename(entry.name)]);
		if (fields.has(key) && fields.get(key) !== entry.name) throw new Error("WebAssembly import names collide.");
		fields.set(key, entry.name);
	}
	if (new Set(exported.map(entry => rename(entry.name))).size !== exported.length)
		throw new Error("WebAssembly export names collide.");
	while (offset < bytes.length) {
		const start = offset;
		const section = bytes[offset++];
		const length = uint();
		const end = offset + length;
		const entries = section === 2 ? imported : section === 7 ? exported : [];
		if (!entries.some(entry => rename(entry.name) !== entry.name)) {
			output.push(bytes.subarray(start, end));
			offset = end;
			continue;
		}
		const parts: Buffer[] = [];
		let last = offset;
		if (uint() !== entries.length) throw new Error("Unsupported WebAssembly section layout.");
		for (const entry of entries) {
			if (section === 2) {
				const moduleLength = uint();
				offset += moduleLength;
			}
			const field = offset;
			const fieldLength = uint();
			if (bytes.toString("utf8", offset, offset + fieldLength) !== entry.name)
				throw new Error("Unexpected WebAssembly field.");
			offset += fieldLength;
			const name = rename(entry.name);
			if (name !== entry.name) {
				const encoded = Buffer.from(name);
				parts.push(bytes.subarray(last, field), size(encoded.length), encoded);
				last = offset;
			}
			if (section === 2) descriptor();
			else { offset++; uint(); }
		}
		if (offset !== end) throw new Error("Unsupported WebAssembly section layout.");
		parts.push(bytes.subarray(last, end));
		const payload = Buffer.concat(parts);
		output.push(Buffer.from([section]), size(payload.length), payload);
	}
	const result = Buffer.concat(output);
	if (!WebAssembly.validate(result)) throw new Error("Invalid rewritten WebAssembly.");
	return result;
}
