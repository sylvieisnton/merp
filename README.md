# Merp

## Word names

```sh
merp dist --style word --seed example --map private/rename-map.json
```

`--style word` generates names from a small list of neutral words. Merp checks
each combined name against the `obscenity` English dataset, including matches
across word boundaries. Set a seed for repeatable output, including retries
when a name is rejected.

Word style disables character escapes by default. The default `hex` style
retains character escapes. Neither style requires a runtime decoder.

## Names and callers

Merp renames bindings, private members, exports and application globals.
Static references such as `window.client` and `self["client"]` share a name.
Plain text and external URLs are not searched for matching names. To update
generated JavaScript inside untagged templates, pass a `scriptTemplate`
predicate that selects known script templates by their head and filename.
Interpolations must occur where a placeholder identifier can be parsed.

Compiled JavaScript can also rename members of local object literals and
classes with statically known uses. Set `renameLocalProperties: false` to
disable this pass. Keep reflected names with `--reserve`. Use `--property`
only for internal keys whose definitions and consumers you control: this
option applies to every matching property, regardless of receiver.

Process all callers together, or pass the saved map to `rewriteCalls` or
`--use-map` for later callers. Keep the map out of deployed output. Names
constructed dynamically or exchanged as protocol data must remain stable.

## WebAssembly

Use `--wasm --property internalFunction` to rename the corresponding field
in JavaScript and in WebAssembly imports and exports. The API equivalents
are `rewriteWasm(bytes, nameMap)` and the Vite option `wasm: true`. Only
fields in `nameMap.properties` change. Import module names, data segments,
custom sections and unrelated fields are preserved. Unsupported layouts and
name collisions fail the build.

## Vite

```ts
import { merp } from '@sylvieisnton/merp/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [merp({
		phase: 'generateBundle',
		style: 'word',
		preservePublicNames: false,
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
`preservePublicNames: false` in this phase to rename exports and globals
only when all consumers are part of the build. Pass `nameMap` as an object
or async factory to use names from a previously transformed library.

Set `renameFiles: false` to keep your own output naming rules. Merp requires
`build.sourcemap` to be disabled.
