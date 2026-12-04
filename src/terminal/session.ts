import { StringDecoder } from 'node:string_decoder'
import type { TerminalOutput } from './renderer.js'

interface TerminalInput {
  on(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  removeListener(event: 'data', listener: (chunk: string | Buffer) => void): unknown
  isRaw?: boolean
  setRawMode?(raw: boolean): unknown
  resume?(): unknown
  pause?(): unknown
  isPaused?(): boolean
}

export interface TerminalSessionOptions {
  input: TerminalInput
  output: TerminalOutput
  onInput(data: string): void
  onResize?(columns: number, rows: number): void
  onResume?(): void
  onInterrupt?(signal: string): void
  handleSignals?: boolean
  mouseTracking?: boolean
  probeBackground?: boolean
}

const MOUSE_ENABLE = '\x1b[?1000h\x1b[?1002h\x1b[?1006h'
const MOUSE_DISABLE = '\x1b[?1000l\x1b[?1002l\x1b[?1006l'

/** Own raw mode and screen state as a reversible resource, including partial startup failure. */
export class TerminalSession {
  private active = false
  private raw = false
  private paused = false
  private decoder = new StringDecoder('utf8')
  private readonly data = (chunk: string | Buffer) => {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (text) {
      try { this.options.onInput(text) }
      catch (error) { try { this.stop() } catch {} throw error }
    }
  }
  private readonly resize = () => this.options.onResize?.(this.options.output.columns || 80, this.options.output.rows || 24)
  private readonly exit = () => this.stop()
  private readonly sigint = () => this.interrupt('SIGINT', 130)
  private readonly sigterm = () => this.interrupt('SIGTERM', 143)
  private readonly sighup = () => this.interrupt('SIGHUP', 129)
  private readonly sigcont = () => {
    if (!this.active) return
    this.options.input.setRawMode?.(true)
    this.options.output.write(
      '\x1b[?1049h\x1b[?25l\x1b[?2004h'
      + (this.options.mouseTracking ? MOUSE_ENABLE : '')
      + '\x1b[0m\x1b[2J\x1b[H',
    )
    this.resize()
    this.options.onResume?.()
  }
  constructor(private readonly options: TerminalSessionOptions) {}

  start(): void {
    if (this.active) return
    this.raw = this.options.input.isRaw || false
    this.paused = this.options.input.isPaused?.() || false
    this.decoder = new StringDecoder('utf8')
    this.active = true
    try {
      this.options.input.setRawMode?.(true)
      this.options.input.on('data', this.data)
      this.options.output.on?.('resize', this.resize)
      if (this.options.handleSignals !== false) {
        process.on('exit', this.exit)
        process.on('SIGINT', this.sigint)
        process.on('SIGTERM', this.sigterm)
        process.on('SIGHUP', this.sighup)
        process.on('SIGCONT', this.sigcont)
      }
      const osc11 = this.options.probeBackground ? '\x1b]11;?\x07' : ''
      this.options.output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h' + (this.options.mouseTracking ? MOUSE_ENABLE : '') + '\x1b[0m\x1b[2J\x1b[H' + osc11)
      this.options.input.resume?.()
    } catch (error) { try { this.stop() } catch {} throw error }
  }

  private interrupt(signal: string, code: number): void {
    this.stop()
    if (this.options.onInterrupt) this.options.onInterrupt(signal)
    else process.exit(code)
  }

  /** Safely suspends alternate screen, raw mode & mouse protocols around an external interactive editor. */
  async suspendAround<T>(task: () => Promise<T> | T): Promise<T> {
    if (!this.active) return await task()
    this.options.input.removeListener('data', this.data)
    try {
      this.options.output.write(
        '\x1b[?2026l\x1b[0m'
        + (this.options.mouseTracking ? MOUSE_DISABLE : '')
        + '\x1b[?2004l\x1b[?25h\x1b[?1049l',
      )
      this.options.input.setRawMode?.(false)
      this.options.input.pause?.()
    } catch {}
    try {
      return await task()
    } finally {
      if (this.active) {
        this.decoder = new StringDecoder('utf8')
        this.options.input.setRawMode?.(true)
        this.options.input.on('data', this.data)
        this.options.output.write(
          '\x1b[?1049h\x1b[?25l\x1b[?2004h'
          + (this.options.mouseTracking ? MOUSE_ENABLE : '')
          + '\x1b[0m\x1b[2J\x1b[H',
        )
        this.options.input.resume?.()
        this.resize()
        this.options.onResume?.()
      }
    }
  }

  stop(): void {
    if (!this.active) return
    this.active = false
    this.options.input.removeListener('data', this.data)
    this.options.output.removeListener?.('resize', this.resize)
    process.removeListener('exit', this.exit)
    process.removeListener('SIGINT', this.sigint)
    process.removeListener('SIGTERM', this.sigterm)
    process.removeListener('SIGHUP', this.sighup)
    process.removeListener('SIGCONT', this.sigcont)
    try { this.options.output.write('\x1b[?2026l\x1b[0m' + (this.options.mouseTracking ? MOUSE_DISABLE : '') + '\x1b[?2004l\x1b[?25h\x1b[?1049l') }
    finally { try { this.options.input.setRawMode?.(this.raw) } finally { if (this.paused) this.options.input.pause?.() } }
  }
}
