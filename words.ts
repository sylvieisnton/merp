import { createHash } from "node:crypto";
import { englishDataset, englishRecommendedTransformers, RegExpMatcher } from "obscenity";

const vocabulary = `
	acorn amber apple aqua arch ash atlas autumn bay beam bee bell birch bloom blue boat
	breeze brook bud cake cedar chalk cherry clay cloud coast coral crane creek dawn dew dune
	earth echo elm fern field fin fir flake leaf fog fox frost fruit gem glade glow
	gold grape green grove gull hill honey ice iris ivy jade kite lake lemon lime lotus
	maple mint mist moon moss oak ocean olive opal orbit otter owl palm peach pear pine
	plum pond pool rain ray reed ridge river rock rose ruby sage sand sea seed shell
	shore sky snow solar spring star stone sun teal tide tree tulip vale vine wave wind
`.trim().split(/\s+/);

const english = englishDataset.build();
const profanity = new RegExpMatcher({
	...englishRecommendedTransformers,
	blacklistedTerms: english.blacklistedTerms.map(({ id, pattern }) => ({
		id,
		pattern: { ...pattern, requireWordBoundaryAtStart: false, requireWordBoundaryAtEnd: false },
	})),
});

function wordCandidate(key?: string): string {
	const digest = key === undefined ? undefined : createHash("sha256").update(key).digest();
	let result = "";
	for (let i = 0; i < 3; i++) {
		const index = digest ? digest.readUInt32LE(i * 4) % vocabulary.length : Math.floor(Math.random() * vocabulary.length);
		result += vocabulary[index];
	}
	return result;
}

export function randomWord(key?: string): string {
	for (let attempt = 0; attempt < 100; attempt++) {
		const candidate = wordCandidate(key === undefined || attempt === 0 ? key : `${key}:${attempt}`);
		if (!profanity.hasMatch(candidate)) return candidate;
	}
	throw new Error("Could not generate a clean word name.");
}
