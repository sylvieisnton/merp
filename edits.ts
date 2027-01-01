import type { ts } from "ts-morph";

export class SourceEdits {
	private readonly edits = new Map<number, { end: number; text: string }>();

	constructor(private readonly source: ts.SourceFile) {}

	add(start: number, end: number, text: string) {
		if (end - start === text.length && this.source.text.startsWith(text, start)) return;
		const previous = this.edits.get(start);
		if (previous && (previous.end !== end || previous.text !== text)) {
			throw new Error(`Conflicting edits at ${this.source.fileName}:${start}`);
		}
		this.edits.set(start, { end, text });
	}

	replace(node: ts.Node, text: string) {
		this.add(node.getStart(this.source), node.end, text);
	}

	apply() {
		const { text, fileName } = this.source;
		if (!this.edits.size) return text;
		let lastEnd = 0;
		const segments: string[] = [];
		for (const [start, edit] of [...this.edits].sort((a, b) => a[0] - b[0])) {
			if (start < lastEnd) throw new Error(`Overlapping edits in ${fileName}`);
			segments.push(text.slice(lastEnd, start), edit.text);
			lastEnd = edit.end;
		}
		segments.push(text.slice(lastEnd));
		return segments.join("");
	}
}
