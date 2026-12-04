import { build } from 'esbuild'
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
await build({
  entryPoints: ['src/cli.ts'],
  outdir: 'dist',
  splitting: true,
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
})
const cliBody = readFileSync('dist/cli.mjs', 'utf8')
if (!cliBody.startsWith('#!')) {
  writeFileSync('dist/cli.mjs', `#!/usr/bin/env node\n${cliBody}`)
}
chmodSync('dist/cli.mjs', 0o755)
