#!/usr/bin/env node
import { parseArgs } from "node:util";
import manifest from "./package.json" with { type: "json" };
import { obfuscate, type ObfuscateOptions } from "./index.js";

const help = `merp v${manifest.version} — JavaScript and TypeScript obfuscator

Usage
  merp [targets...] [options]

Targets can be files, source directories, compiled outputs, or projects.
With no targets, merp processes the current directory.

Input and output
  --input <mode>           auto, source, or compiled. Default: auto.
                           Auto prefers build outputs, then discovers source.
  --out <directory>        Output directory. Default: obfuscated.
  --include <path>         Obfuscate only this file/subdirectory within each target.
                           Repeatable; other files retain names and update imports.
                           Public exports and globals stay unchanged.
  --no-filenames           Keep file basenames instead of renaming them.

Names and compatibility
  --style <style>          hex or word, for all generated names. Default: hex.
  --seed <value>           Seed for reproducible names.
  --word <term>            Rename a shared internal term in names and strings. Repeatable.
  --reserve <name>         Keep a reflected binding or API name. Repeatable.
  --property <name>        Rename an internal property and its accesses. Repeatable.
  --preserve-public        Keep public exports and application globals unchanged.
  --no-escapes             Keep readable strings and identifiers. Default with --style word or --word.

Bundling
  --bundle                 Bundle entry points and compile source to ESM.
                           Omit this option to retain source syntax with --input source.
  --platform <platform>    browser, node, or neutral. Default: browser.
  --external <package>     Leave a dependency out of the bundle. Repeatable.

Rename maps
  --map <file>             Write the map here. Default: <output>/rename-map.json.
  --use-map <file>         Reuse public names and filenames from an existing map.

Help
  --help                   Show this help.
  --version                Show the installed version.

Examples
  merp src --input source --style word --out output
  merp dist --input compiled --include assets/js --style hex
  merp src/main.ts --bundle --preserve-public --out output
  merp server/main.ts --bundle --platform node --external express
  merp src --input source --reserve reflectedName --property internalKey
  merp consumer/dist --use-map output/rename-map.json --out consumer-output

Use -- before a target whose name starts with a dash.
`;

function choice(option: string, value: string | undefined, choices: readonly string[]) {
	if (value !== undefined && !choices.includes(value))
		throw new Error(`Invalid --${option} value ${JSON.stringify(value)}. Choose ${choices.join(" or ")}.`);
}

try {
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2), allowPositionals: true, options: {
			out: { type: "string" }, seed: { type: "string" }, reserve: { type: "string", multiple: true },
			include: { type: "string", multiple: true },
			style: { type: "string" }, input: { type: "string" }, word: { type: "string", multiple: true },
			bundle: { type: "boolean" }, platform: { type: "string" }, external: { type: "string", multiple: true },
			"no-escapes": { type: "boolean" }, "no-filenames": { type: "boolean" }, "preserve-public": { type: "boolean" },
			property: { type: "string", multiple: true }, map: { type: "string" }, "use-map": { type: "string" },
			help: { type: "boolean" }, version: { type: "boolean" },
		}
	});
	if (values.help) console.log(help);
	else if (values.version) console.log(manifest.version);
	else {
		choice("style", values.style, ["hex", "word"]);
		choice("input", values.input, ["auto", "source", "compiled"]);
		choice("platform", values.platform, ["browser", "node", "neutral"]);
		const result = await obfuscate({
			targets: positionals.length ? positionals : ["."], outDir: values.out,
			include: values.include,
			style: values.style as ObfuscateOptions["style"],
			bundle: values.bundle, platform: values.platform as ObfuscateOptions["platform"], external: values.external,
			input: values.input as ObfuscateOptions["input"], renameFiles: !values["no-filenames"],
			preservePublicNames: values["preserve-public"],
			escapeCharacters: values["no-escapes"] ? false : undefined, words: values.word,
			seed: values.seed, reserve: values.reserve, properties: values.property, mapFile: values.map, useMap: values["use-map"]
		});
		const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`;
		console.log(`Obfuscated ${count(result.renames.length, "name")} in ${count(result.files, "file")} (+${count(result.assets, "asset")}) → ${result.outDir}`);
		console.log(`Rename map → ${result.mapFile}`);
	}
} catch (error) {
	console.error(`merp: ${error instanceof Error ? error.message : error}`);
	console.error("Run merp --help for usage and examples.");
	process.exitCode = 1;
}
