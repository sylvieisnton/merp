import { build } from 'esbuild';
import { chmod, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const entryPoints = { index: 'index.ts', vite: 'vite.ts', cli: 'cli.ts' };
await rm('dist', { recursive: true, force: true });
await build({
	entryPoints, outdir: 'dist', bundle: true,
	packages: 'external', platform: 'node', format: 'esm', target: 'node20'
});
await build({
	entryPoints: { index: entryPoints.index, vite: entryPoints.vite }, outdir: 'dist', bundle: true,
	packages: 'external', platform: 'node', format: 'cjs', target: 'node20', outExtension: { '.js': '.cjs' }
});
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
for (const name of ['index', 'vite']) {
	const sourceName = path.basename(entryPoints[name], '.ts');
	if (sourceName !== name)
		await writeFile(`dist/${name}.d.ts`, `export * from './${sourceName}.js';\n` +
			(name === 'vite' ? `export { default } from './${sourceName}.js';\n` : ''));
}
await chmod('dist/cli.js', 0o755);
