# Merp

## Word names

```sh
merp dist --style word --word aurora --seed example --map private/rename-map.json
```

`--style word` generates names from a small list of neutral words. Merp checks
each combined name against the `obscenity` English dataset, including matches
across word boundaries. Set a seed for repeatable output, including retries
when a name is rejected.

Word style disables character escapes by default. The default `hex` style
without `--word` retains character escapes.

Use `--word` once per distinctive internal term shared by multiple files.
For example, `aurora` in `$aurora`, `AuroraClient`, `runAurora()` and
`"aurora:ready"` gets the same build-time alias, with case adjusted. There
is no runtime decoder. This explicitly renames matching public names even
when other public names are preserved. Use `--property` instead to rename a
single property without rewriting string contents.

Process all callers together, or pass the saved map to `rewriteCalls` or
`--use-map` for later callers. Keep the map out of deployed output. Terms
match substrings, so avoid common words, platform APIs and names used by
unmodified code. Module paths are handled by file renaming, not term
replacement. External URLs, tagged templates, regexes and binary assets
are not general text replacement targets. Do not combine terms with a
partial `--include` selection.

## Vite

```ts
import { merp } from '@sylvieisnton/merp/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [merp({
		phase: 'generateBundle',
		style: 'word',
		words: ['aurora'],
		seed: 'example',
	})],
});
```

Merp obfuscates during `renderChunk` by default. Use `phase: 'generateBundle'`
when Vite or another plugin needs to read the original chunk code to finalize
imports or preload dependencies. Merp then runs in a `post` bundle hook.
Register plugins that consume the obfuscated code after Merp and use `post`
bundle hooks for them as well.

In `generateBundle`, Merp processes all chunks together. Set
`preservePublicNames: false` in this phase to rename other exports and
globals too, only when all consumers are part of the build.

Set `renameFiles: false` to keep your own output naming rules. Merp requires
`build.sourcemap` to be disabled.
