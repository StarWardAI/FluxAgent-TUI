import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const tuiRoot = resolve(__dirname, '..')
const fluxOsRoot = resolve(tuiRoot, '..', 'FluxOs')
const releaseOutDir = resolve(tuiRoot, 'dist-release')
const stageDir = join(releaseOutDir, 'fluxagent-tui')

function copyFilteredDist(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyFilteredDist(srcPath, destPath)
      continue
    }
    if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.ts.map') || entry.name.endsWith('.js.map') || entry.name.endsWith('.mjs.map')) {
      continue
    }
    cpSync(srcPath, destPath)
  }
}

if (!existsSync(join(tuiRoot, 'dist', 'cli.mjs'))) {
  throw new Error('Missing dist/cli.mjs — run `npm run build` in FluxAgent-TUI first.')
}
if (!existsSync(join(fluxOsRoot, 'packages', 'agent-runtime', 'dist', 'index.js'))) {
  throw new Error('Missing FluxOs dist — run `npm run build` in ../FluxOs first.')
}

rmSync(releaseOutDir, { recursive: true, force: true })
mkdirSync(stageDir, { recursive: true })

// 1. Copy prebuilt TUI bundle + runtime support scripts + legal docs
copyFilteredDist(join(tuiRoot, 'dist'), join(stageDir, 'dist'))
mkdirSync(join(stageDir, 'scripts'), { recursive: true })
cpSync(
  join(tuiRoot, 'scripts', 'fix-node-pty-permissions.mjs'),
  join(stageDir, 'scripts', 'fix-node-pty-permissions.mjs'),
)
for (const doc of ['LICENSE', 'NOTICE', 'README.md']) {
  if (existsSync(join(tuiRoot, doc))) {
    cpSync(join(tuiRoot, doc), join(stageDir, doc))
  }
}

// 2. Vendor all 9 prebuilt @fluxos/* runtime packages (runtime JS + assets only)
const fluxPackagesDir = join(fluxOsRoot, 'packages')
const vendorFluxDir = join(stageDir, 'vendor', 'fluxos')
mkdirSync(vendorFluxDir, { recursive: true })

const pkgDirs = readdirSync(fluxPackagesDir).filter(name =>
  statSync(join(fluxPackagesDir, name)).isDirectory()
  && existsSync(join(fluxPackagesDir, name, 'package.json')),
)

const fluxDepsForRoot = {}
for (const dirName of pkgDirs.sort()) {
  const srcPkgDir = join(fluxPackagesDir, dirName)
  const destPkgDir = join(vendorFluxDir, dirName)
  mkdirSync(destPkgDir, { recursive: true })

  const rawPkg = JSON.parse(readFileSync(join(srcPkgDir, 'package.json'), 'utf8'))
  const rewrittenDeps = {}
  for (const [depName, depVer] of Object.entries(rawPkg.dependencies ?? {})) {
    if (depName.startsWith('@fluxos/')) {
      const sibling = depName.slice('@fluxos/'.length)
      rewrittenDeps[depName] = `file:../${sibling}`
    } else {
      rewrittenDeps[depName] = depVer
    }
  }

  const cleanSubPkg = {
    name: rawPkg.name,
    version: rawPkg.version,
    description: rawPkg.description,
    type: rawPkg.type,
    license: rawPkg.license,
    sideEffects: rawPkg.sideEffects ?? false,
    exports: rawPkg.exports,
    engines: rawPkg.engines,
    ...(Object.keys(rewrittenDeps).length > 0 ? { dependencies: rewrittenDeps } : {}),
  }
  writeFileSync(join(destPkgDir, 'package.json'), `${JSON.stringify(cleanSubPkg, null, 2)}\n`, 'utf8')
  copyFilteredDist(join(srcPkgDir, 'dist'), join(destPkgDir, 'dist'))
  fluxDepsForRoot[rawPkg.name] = `file:./vendor/fluxos/${dirName}`
}

// 3. Emit standalone runtime package.json (zero devDependencies, zero TypeScript build step)
const tuiPkg = JSON.parse(readFileSync(join(tuiRoot, 'package.json'), 'utf8'))
const runtimeDeps = { ...fluxDepsForRoot }
for (const [depName, depVer] of Object.entries(tuiPkg.dependencies ?? {})) {
  if (!depName.startsWith('@fluxos/')) {
    runtimeDeps[depName] = depVer
  }
}

const releasePkg = {
  name: '@fluxagent/tui',
  version: tuiPkg.version,
  private: true,
  type: 'module',
  description: tuiPkg.description,
  author: tuiPkg.author,
  license: tuiPkg.license,
  repository: tuiPkg.repository,
  bin: {
    fluxagent: 'dist/cli.mjs',
  },
  fluxOsVersion: tuiPkg.fluxOsVersion,
  fluxOsRevision: tuiPkg.fluxOsRevision,
  scripts: {
    postinstall: 'node scripts/fix-node-pty-permissions.mjs',
  },
  dependencies: runtimeDeps,
  optionalDependencies: tuiPkg.optionalDependencies ?? {},
  engines: tuiPkg.engines,
}
writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`, 'utf8')

// 4. Create deterministic release tarball + SHA256SUMS.txt
const tarballName = 'fluxagent-tui.tar.gz'
const versionedTarballName = `fluxagent-tui-v${tuiPkg.version}.tar.gz`
const tarballPath = join(releaseOutDir, tarballName)
const versionedTarballPath = join(releaseOutDir, versionedTarballName)

execFileSync('tar', ['-czf', tarballPath, '-C', releaseOutDir, 'fluxagent-tui'], {
  stdio: 'inherit',
  env: { ...process.env, COPYFILE_DISABLE: '1' },
})
cpSync(tarballPath, versionedTarballPath)

const sha256 = filePath => createHash('sha256').update(readFileSync(filePath)).digest('hex')
const sums = [
  `${sha256(tarballPath)}  ${tarballName}`,
  `${sha256(versionedTarballPath)}  ${versionedTarballName}`,
].join('\n') + '\n'
writeFileSync(join(releaseOutDir, 'SHA256SUMS.txt'), sums, 'utf8')

const sizeKb = (statSync(tarballPath).size / 1024).toFixed(1)
console.log(`Packaged ${tarballName} (${sizeKb} KiB) + SHA256SUMS.txt in ${releaseOutDir}`)
