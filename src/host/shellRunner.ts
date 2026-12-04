import { execFile, spawn } from 'node:child_process'
import { buildSanitizedChildEnv } from '@fluxos/platform/envScrubber'
import { createProcessTerminator, type ProcessTerminationReceipt } from '@fluxos/platform/process'
import type { WorkspaceDiffSnapshot } from '../ui/diffViewer'
import type { ShellResult } from './shellContext'

const SHELL_OUTPUT_LIMIT = 64 * 1024
const SHELL_TIMEOUT_MS = 10 * 60_000

export async function collectWorkspaceGitDiff(workspacePath: string): Promise<WorkspaceDiffSnapshot> {
  const runGit = (args: string[]) => new Promise<{ ok: boolean; stdout: string }>(resolveOut => {
    execFile('git', args, { cwd: workspacePath, encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 3_000 }, (err, stdout) => {
      resolveOut({ ok: !err, stdout: stdout ?? '' })
    })
  })
  const statusRes = await runGit(['status', '--porcelain=v1', '-uall'])
  if (!statusRes.ok) return { gitAvailable: false, files: [], totalAdded: 0, totalRemoved: 0 }
  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  const diffHead = await runGit(['diff', 'HEAD', '--no-color', '--unified=2'])
  const diffText = diffHead.ok ? diffHead.stdout : (await runGit(['diff', '--no-color', '--unified=2'])).stdout
  const branch = branchRes.ok ? branchRes.stdout.trim() : undefined
  const { parseWorkspaceGitDiff } = await import('../ui/diffViewer')
  return parseWorkspaceGitDiff(statusRes.stdout, diffText, workspacePath, branch)
}

export class ShellRunner {
  private shellResults: ShellResult[] = []
  private shell: {
    child: ReturnType<typeof spawn>
    terminate: () => Promise<ProcessTerminationReceipt>
    stopping?: Promise<void>
  } | null = null

  constructor(
    private readonly workspacePath: string,
    private readonly isDisposed: () => boolean,
  ) {}

  get running(): boolean {
    return this.shell !== null
  }

  consumePendingResults(): ShellResult[] {
    const results = this.shellResults
    this.shellResults = []
    return results
  }

  clearPendingResults(): void {
    this.shellResults = []
  }

  run(command: string): Promise<ShellResult> {
    if (this.shell) throw new Error('A shell command is still running')
    const shellExecutable = process.platform === 'win32'
      ? (process.env.COMSPEC || 'cmd.exe')
      : (process.env.SHELL || '/bin/sh')
    const shellArgs = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    const sanitizedEnv = buildSanitizedChildEnv({ baseEnv: process.env })
    const child = spawn(shellExecutable, shellArgs, {
      cwd: this.workspacePath,
      env: sanitizedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    const terminate = createProcessTerminator(child.pid, { graceMs: 250, killWaitMs: 1_200 })
    this.shell = { child, terminate }
    let output = ''
    let truncated = false
    const collect = (chunk: Buffer) => {
      if (output.length >= SHELL_OUTPUT_LIMIT) { truncated = true; return }
      output += chunk.toString('utf8')
      if (output.length > SHELL_OUTPUT_LIMIT) { output = output.slice(0, SHELL_OUTPUT_LIMIT); truncated = true }
    }
    child.stdout!.on('data', collect)
    child.stderr!.on('data', collect)
    const timeout = setTimeout(() => this.stop(), SHELL_TIMEOUT_MS)
    return new Promise<ShellResult>(resolveOut => {
      let settled = false
      const finish = (exitCode: number | null, error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (this.shell?.child === child) this.shell = null
        const text = (error ? `${output}${error.message}\n` : output) + (truncated ? '\n[output truncated]\n' : '')
        const result = { command, exitCode, output: text }
        if (!this.isDisposed()) this.shellResults.push(result)
        resolveOut(result)
      }
      child.once('error', error => finish(null, error))
      child.once('close', code => finish(code))
    })
  }

  stopAsync(): Promise<void> {
    const active = this.shell
    if (!active) return Promise.resolve()
    if (active.stopping) return active.stopping
    const child = active.child
    if (!child.pid) {
      try { child.kill('SIGTERM') } catch {}
      return Promise.resolve()
    }
    active.stopping = active.terminate()
      .then(() => undefined)
      .catch(() => {
        try { child.kill('SIGKILL') } catch {}
      })
    return active.stopping
  }

  stop(): void {
    void this.stopAsync()
  }
}
