import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentAttachment } from '@fluxos/contracts/agentTypes'
import type { ClipboardContent } from './hostTypes'

const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

const FILE_MIMES: Record<string, string> = {
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
}

const MAX_PASTED_FILE_BYTES = 32 * 1024 * 1024

/** Reads copied file URLs from Finder / Explorer / Wayland / X11 clipboards. */
export function readSystemClipboardPaths(): Promise<string[]> {
  const execText = (command: string, args: string[]) => new Promise<string>(resolveOut => {
    const child = execFile(command, args, { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 3_000 }, (error, stdout) => {
      resolveOut(error ? '' : (stdout ?? ''))
    })
    child.stdin?.end()
  })
  if (process.platform === 'darwin') {
    const jxa = [
      'ObjC.import("AppKit");',
      'const pb = $.NSPasteboard.generalPasteboard;',
      'const urls = pb.readObjectsForClassesOptions($([$.NSURL.class]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));',
      'const out = [];',
      'if (urls && urls.count > 0) {',
      '  for (let i = 0; i < urls.count; i++) {',
      '    const p = ObjC.unwrap(urls.objectAtIndex(i).path);',
      '    if (p) out.push(p);',
      '  }',
      '}',
      'JSON.stringify(out);',
    ].join('\n')
    return execText('osascript', ['-l', 'JavaScript', '-e', jxa]).then(raw => {
      try {
        const parsed = JSON.parse(raw.trim()) as unknown
        return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string' && p.length > 0) : []
      } catch {
        return []
      }
    })
  }
  if (process.platform === 'win32') {
    return execText('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }']).then(raw =>
      raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean),
    )
  }
  const parseUriList = (raw: string): string[] =>
    raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.startsWith('file://'))
      .flatMap(uri => {
        try { return [fileURLToPath(uri)] } catch { return [] }
      })
  return execText('wl-paste', ['--type', 'text/uri-list']).then(wl =>
    wl.trim() ? parseUriList(wl) : execText('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list', '-o']).then(parseUriList),
  )
}

/** macOS NSPasteboard (PNG + TIFF/screenshot conversion), Wayland, X11, and Windows image clipboards. */
export function readSystemClipboardImage(target: string): Promise<boolean> {
  const run = (command: string, args: string[], toFile: boolean) => new Promise<boolean>(resolveOut => {
    const child = execFile(command, args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 5_000 }, (error, stdout) => {
      if (error) { resolveOut(false); return }
      if (!toFile) {
        if (!stdout.length) { resolveOut(false); return }
        try { writeFileSync(target, stdout) } catch { resolveOut(false); return }
      }
      resolveOut(existsSync(target) && statSync(target).size > 0)
    })
    child.stdin?.end()
  })
  if (process.platform === 'darwin') {
    const jxa = [
      'ObjC.import("AppKit");',
      'const pb = $.NSPasteboard.generalPasteboard;',
      'const types = pb.types;',
      'const list = [];',
      'if (types) { for (let i = 0; i < types.count; i++) list.push(ObjC.unwrap(types.objectAtIndex(i))); }',
      'if (list.includes("public.file-url")) { "skip-file"; } else {',
      '  const pngIdx = list.indexOf("public.png");',
      '  const tiffIdx = list.indexOf("public.tiff");',
      '  const textIdx = list.indexOf("public.utf8-plain-text");',
      '  const hasPrimaryImage = pngIdx >= 0 || (tiffIdx >= 0 && (textIdx < 0 || tiffIdx < textIdx));',
      '  if (!hasPrimaryImage) { "none"; } else {',
      '    let pngData = pngIdx >= 0 ? pb.dataForType("public.png") : null;',
      '    if ((!pngData || pngData.length === 0) && tiffIdx >= 0) {',
      '      const tiff = pb.dataForType("public.tiff");',
      '      if (tiff && tiff.length > 0) {',
      '        const rep = $.NSBitmapImageRep.imageRepWithData(tiff);',
      '        if (rep) pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));',
      '      }',
      '    }',
      `    if (pngData && pngData.length > 0) { pngData.writeToFileAtomically(${JSON.stringify(target)}, true); "ok"; } else { "none"; }`,
      '  }',
      '}',
    ].join('\n')
    return run('osascript', ['-l', 'JavaScript', '-e', jxa], true)
  }
  if (process.platform === 'win32') {
    const ps = `$img = Get-Clipboard -Format Image; if ($img) { $img.Save(${JSON.stringify(target)}, [System.Drawing.Imaging.ImageFormat]::Png) }`
    return run('powershell', ['-NoProfile', '-Command', ps], true)
  }
  return run('wl-paste', ['--type', 'image/png'], false).then(found => found || run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], false))
}

/** Reads UTF-8 plain text from the system clipboard (`pbpaste`, `wl-paste`, `xclip`, `xsel`, PowerShell). */
export function readSystemClipboardText(): Promise<string> {
  const execText = (command: string, args: string[]) => new Promise<string | null>(resolveOut => {
    const child = execFile(
      command,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 3_000,
        env: { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8', LC_CTYPE: process.env.LC_CTYPE || 'UTF-8' },
      },
      (error, stdout) => {
        if (error) { resolveOut(null); return }
        resolveOut(stdout ?? '')
      },
    )
    child.stdin?.end()
  })
  if (process.platform === 'darwin') {
    return execText('pbpaste', []).then(out => out ?? '')
  }
  if (process.platform === 'win32') {
    return execText('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']).then(out => out ?? '')
  }
  return execText('wl-paste', ['--no-newline']).then(wl =>
    wl !== null
      ? wl
      : execText('xclip', ['-selection', 'clipboard', '-o']).then(xc =>
          xc !== null ? xc : execText('xsel', ['--clipboard', '--output']).then(xs => xs ?? ''),
        ),
  )
}

export function writeSystemClipboardText(text: string): Promise<boolean> {
  const tryCommand = (cmd: string, args: string[]) => new Promise<boolean>(resolveOut => {
    try {
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] })
      let settled = false
      const done = (ok: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolveOut(ok) } }
      const timer = setTimeout(() => { try { child.kill() } catch {} done(false) }, 2_500)
      child.once('error', () => done(false))
      child.once('close', code => done(code === 0))
      child.stdin?.end(text, 'utf8')
    } catch {
      resolveOut(false)
    }
  })
  if (process.platform === 'darwin') return tryCommand('pbcopy', [])
  if (process.platform === 'win32') return tryCommand('clip', [])
  return tryCommand('wl-copy', []).then(ok =>
    ok || tryCommand('xclip', ['-selection', 'clipboard']).then(xok => xok || tryCommand('xsel', ['--clipboard', '--input'])),
  )
}

/** `@path` and `@"path with spaces"` mentions, each preceded by the start or whitespace. */
export function fileMentions(prompt: string): string[] {
  return [...prompt.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|(\S+))/g)].map(match => match[1] ?? match[2]!)
}

/** Existing workspace files named by `@` mentions travel with the user turn. */
export function attachmentsForMentions(workspacePath: string, prompt: string): AgentAttachment[] {
  const attachments = new Map<string, AgentAttachment>()
  for (const mention of fileMentions(prompt)) {
    const path = resolve(workspacePath, mention)
    const inside = relative(workspacePath, path)
    if (!inside || inside.startsWith('..') || isAbsolute(inside) || attachments.has(path)) continue
    let size: number
    try {
      const stat = statSync(path)
      if (!stat.isFile()) continue
      size = stat.size
    } catch {
      continue
    }
    const image = IMAGE_MIMES[extname(path).toLowerCase()]
    const id = `mention-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`
    attachments.set(path, { id, type: image ? 'image' : 'file', path, mime: image ?? 'text/plain', filename: basename(path), size })
  }
  return [...attachments.values()]
}

/** An existing image file (for example a path dropped into the terminal) as an attachment. */
export function imageAttachment(path: string): AgentAttachment | null {
  const mime = IMAGE_MIMES[extname(path).toLowerCase()]
  if (!mime) return null
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size === 0) return null
    return {
      id: `image-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`,
      type: 'image',
      path,
      mime,
      filename: basename(path),
      size: stat.size,
    }
  } catch {
    return null
  }
}

/** Resolves any existing local file (image or document/code file) into an `AgentAttachment`. */
export function fileAttachment(path: string): AgentAttachment | null {
  const resolved = resolve(path)
  const image = imageAttachment(resolved)
  if (image) return image
  try {
    const stat = statSync(resolved)
    if (!stat.isFile() || stat.size > MAX_PASTED_FILE_BYTES) return null
    const ext = extname(resolved).toLowerCase()
    const mime = FILE_MIMES[ext] ?? 'text/plain'
    return {
      id: `file-${createHash('sha256').update(resolved).digest('hex').slice(0, 16)}`,
      type: 'file',
      path: resolved,
      mime,
      filename: basename(resolved),
      size: stat.size,
    }
  } catch {
    return null
  }
}

export async function pasteImage(
  overlayRoot: string,
  readClipboardImage: (target: string) => Promise<boolean>,
): Promise<AgentAttachment | null> {
  const directory = join(overlayRoot, 'pasted-images')
  mkdirSync(directory, { recursive: true })
  const target = join(directory, `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.png`)
  if (!await readClipboardImage(target)) {
    try { unlinkSync(target) } catch {}
    return null
  }
  return imageAttachment(target)
}

export async function pasteClipboard(
  deps: {
    overlayRoot: string
    readClipboardImage: (target: string) => Promise<boolean>
    readClipboardPaths: () => Promise<string[]>
    readClipboardText: () => Promise<string>
  },
  options: { textOnly?: boolean } = {},
): Promise<ClipboardContent> {
  if (options.textOnly) {
    const text = await deps.readClipboardText()
    if (text) return { kind: 'text', text }
    const paths = (await deps.readClipboardPaths()).filter(p => Boolean(p.trim()))
    if (paths.length) return { kind: 'text', text: paths.join(' ') }
    return { kind: 'empty' }
  }
  const rawPaths = await deps.readClipboardPaths()
  const validFiles = rawPaths.filter(candidate => {
    try {
      const stat = statSync(candidate)
      return stat.isFile() && stat.size >= 0
    } catch {
      return false
    }
  })
  if (validFiles.length > 0) {
    return { kind: 'files', paths: validFiles }
  }
  const image = await pasteImage(deps.overlayRoot, deps.readClipboardImage)
  if (image) return { kind: 'image', attachment: image }
  const text = await deps.readClipboardText()
  if (text) return { kind: 'text', text }
  return { kind: 'empty' }
}
