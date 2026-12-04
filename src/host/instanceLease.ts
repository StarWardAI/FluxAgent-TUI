import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { withFileLockSync } from '@fluxos/platform/fileIO'

/**
 * Several terminal windows can share one data directory. Kernel recovery marks
 * unfinished runs as interrupted. A terminal may recover its leased conversation,
 * or check all conversations when it is the only live terminal.
 */

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

interface LeaseOwner {
  pid: number
  token?: string
}

function readOwner(path: string): LeaseOwner | null {
  try {
    const raw = readFileSync(path, 'utf8').trim()
    if (!raw) return null
    if (/^\d+$/.test(raw)) {
      const pid = Number(raw)
      return Number.isInteger(pid) && pid > 0 ? { pid } : null
    }
    const value = JSON.parse(raw) as unknown
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      return { pid: value }
    }
    if (value && typeof value === 'object') {
      const obj = value as { pid?: unknown; token?: unknown }
      if (typeof obj.pid === 'number' && Number.isInteger(obj.pid) && obj.pid > 0) {
        return {
          pid: obj.pid,
          ...(typeof obj.token === 'string' ? { token: obj.token } : {}),
        }
      }
    }
    return null
  } catch {
    return null
  }
}

function createExclusive(path: string, token: string): boolean {
  let descriptor: number
  try {
    descriptor = openSync(path, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    writeSync(descriptor, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }))
  } finally {
    closeSync(descriptor)
  }
  return true
}

class LeaseConflictError extends Error {
  constructor(readonly ownerPid: number) {
    super(`This conversation is open in another FluxAgent terminal (pid ${ownerPid})`)
    this.name = 'LeaseConflictError'
  }
}

export class InstanceLeases {
  private readonly instancesRoot: string
  private readonly desktopInstancesRoot: string
  private readonly conversationsRoot: string
  private readonly desktopConversationsRoot: string
  private readonly held = new Set<string>()
  private readonly instancePath: string
  private readonly token = randomUUID()

  constructor(dataRoot: string) {
    this.instancesRoot = join(dataRoot, 'terminal-instances')
    this.desktopInstancesRoot = join(dataRoot, 'desktop-instances')
    this.conversationsRoot = join(dataRoot, 'terminal-leases')
    this.desktopConversationsRoot = join(dataRoot, 'desktop-leases')
    this.instancePath = join(this.instancesRoot, `${process.pid}-${this.token}.json`)
    mkdirSync(this.instancesRoot, { recursive: true, mode: 0o700 })
    mkdirSync(this.conversationsRoot, { recursive: true, mode: 0o700 })
  }

  /** Registers this process and reports whether it is the only live FluxAgent instance (TUI or Desktop). */
  register(): { sole: boolean } {
    createExclusive(this.instancePath, this.token)
    const others = this.countLiveInstancesIn(this.instancesRoot)
      + this.countLiveInstancesIn(this.desktopInstancesRoot)
    return { sole: others === 0 }
  }

  private countLiveInstancesIn(directory: string): number {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      return 0
    }
    let live = 0
    for (const name of names) {
      if (name.startsWith('.') || name.endsWith('.acquire')) continue
      const path = join(directory, name)
      if (path === this.instancePath) continue
      const owner = readOwner(path)
      if (owner !== null && processAlive(owner.pid)) {
        live++
      } else {
        try { rmSync(path, { force: true }) } catch {}
      }
    }
    return live
  }

  acquire(conversationId: string): void {
    if (this.held.has(conversationId)) return
    const path = this.leasePath(conversationId)
    withFileLockSync(`${path}.acquire`, () => {
      const desktopOwner = readOwner(this.desktopLeasePath(conversationId))
      if (desktopOwner && desktopOwner.token !== this.token && processAlive(desktopOwner.pid)) {
        throw new LeaseConflictError(desktopOwner.pid)
      }
      const owner = readOwner(path)
      if (!owner || owner.token !== this.token) {
        if (owner && processAlive(owner.pid)) throw new LeaseConflictError(owner.pid)
        rmSync(path, { force: true })
        if (!createExclusive(path, this.token)) throw new Error(`Could not acquire the conversation lease for ${conversationId}`)
      }
      this.held.add(conversationId)
    })
  }

  isHeldElsewhere(conversationId: string): boolean {
    if (this.held.has(conversationId)) return false
    const owner = readOwner(this.leasePath(conversationId))
    if (owner !== null && owner.token !== this.token && processAlive(owner.pid)) return true
    const desktopOwner = readOwner(this.desktopLeasePath(conversationId))
    return desktopOwner !== null && desktopOwner.token !== this.token && processAlive(desktopOwner.pid)
  }

  release(conversationId: string): void {
    if (!this.held.delete(conversationId)) return
    rmSync(this.leasePath(conversationId), { force: true })
  }

  releaseAll(): void {
    for (const id of [...this.held]) this.release(id)
    rmSync(this.instancePath, { force: true })
  }

  private leasePath(conversationId: string): string {
    return join(this.conversationsRoot, `${encodeURIComponent(conversationId)}.json`)
  }

  private desktopLeasePath(conversationId: string): string {
    return join(this.desktopConversationsRoot, `${encodeURIComponent(conversationId)}.json`)
  }
}
