/* eslint-disable no-control-regex -- Terminal input decoding intentionally parses escape and OSC control bytes. */
import { setDetectedColorScheme } from './theme.js'

export interface InputKey {
  name: string
  text?: string
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  super?: boolean
  paste?: boolean
  row?: number
  column?: number
  button?: number
  clickCount?: 1 | 2 | 3
}

const CSI_KEYS: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'tab' }
const TILDE_KEYS: Record<string, string> = { '1': 'home', '2': 'insert', '3': 'delete', '4': 'end', '5': 'pageup', '6': 'pagedown', '7': 'home', '8': 'end' }
const MULTI_CLICK_MS = 420

/** Decode complete terminal sequences before dispatch. Paste is one edit, never a series of commands. */
export class InputDecoder {
  private pending = ''
  private pasted: string | null = null
  private escapeTimer?: ReturnType<typeof setTimeout>
  private lastClickAt = 0
  private lastClickCol = -99
  private lastClickRow = -99
  private lastClickCount: 1 | 2 | 3 = 1
  private leftPressed = false

  constructor(private readonly emit: (key: InputKey) => void) {}

  discardPendingEscape(): void {
    if (this.pending !== '\x1b') return
    clearTimeout(this.escapeTimer)
    this.pending = ''
  }

  write(data: string): void {
    clearTimeout(this.escapeTimer)
    // Unbracketed multi-line paste safety (e.g. legacy SSH/tmux without ?2004h):
    // typed Enter in raw mode sends `\r`, whereas pasted multi-line text contains `\n`.
    if (this.pasted === null && !this.pending && data.length >= 2 && !data.includes('\x1b') && data.includes('\n')) {
      let hasControl = false
      for (let idx = 0; idx < data.length; idx++) {
        const c = data.charCodeAt(idx)
        if ((c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0x7f) {
          hasControl = true
          break
        }
      }
      if (!hasControl) {
        this.emit({ name: 'text', text: data, paste: true })
        return
      }
    }
    this.pending += data
    while (this.pending) {
      if (this.pasted !== null) {
        const end = this.pending.indexOf('\x1b[201~')
        if (end < 0) {
          // Retain a possible split closing marker, even when its bytes arrive separately.
          let suffix = 0
          for (let size = 1; size < 6; size++) if (this.pending.endsWith('\x1b[201~'.slice(0, size))) suffix = size
          this.pasted += this.pending.slice(0, this.pending.length - suffix)
          this.pending = this.pending.slice(this.pending.length - suffix)
          return
        }
        const text = this.pasted + this.pending.slice(0, end)
        this.pasted = null
        this.pending = this.pending.slice(end + 6)
        this.emit({ name: 'text', text, paste: true })
        continue
      }
      if (this.pending.startsWith('\x1b[200~')) {
        this.pasted = ''
        this.pending = this.pending.slice(6)
        continue
      }
      if (this.pending[0] === '\x1b') {
        const osc = /^\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/.exec(this.pending)
        if (osc) {
          this.pending = this.pending.slice(osc[0].length)
          const bgMatch = /^11;rgb:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})/i.exec(osc[1] ?? '')
          if (bgMatch) {
            const norm = (hex: string) => parseInt(hex, 16) / (16 ** hex.length - 1)
            const luminance = 0.299 * norm(bgMatch[1]!) + 0.587 * norm(bgMatch[2]!) + 0.114 * norm(bgMatch[3]!)
            setDetectedColorScheme(luminance > 0.55 ? 'light' : 'dark')
            this.emit({ name: 'themechange' })
          }
          continue
        }
        if (/^\x1b\][^\x07\x1b]*\x1b?$/.test(this.pending)) {
          this.escapeTimer = setTimeout(() => { this.pending = '' }, 50)
          return
        }
        const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(this.pending)
        if (mouse) {
          this.pending = this.pending.slice(mouse[0].length)
          const code = Number(mouse[1])
          const column = Math.max(0, Number(mouse[2]) - 1)
          const row = Math.max(0, Number(mouse[3]) - 1)
          const shift = Boolean(code & 4)
          const alt = Boolean(code & 8)
          const ctrl = Boolean(code & 16)
          const isMotion = Boolean(code & 32)
          const isWheel = Boolean(code & 64)
          const button = code & 3
          const pressed = mouse[4] === 'M'

          if (isWheel) {
            if (button === 0 || button === 1) {
              this.emit({ name: button === 1 ? 'wheeldown' : 'wheelup', column, row, shift, alt, ctrl })
            }
            continue
          }
          if (isMotion) {
            if (button === 0 && (this.leftPressed || pressed)) {
              this.emit({
                name: 'mousedrag',
                button: 0,
                column,
                row,
                shift,
                alt,
                ctrl,
                clickCount: this.lastClickCount,
              })
            }
            continue
          }
          if (pressed) {
            if (button === 0) {
              const now = Date.now()
              const near = Math.abs(column - this.lastClickCol) <= 1 && row === this.lastClickRow
              if (!shift && now - this.lastClickAt <= MULTI_CLICK_MS && near) {
                this.lastClickCount = this.lastClickCount === 1 ? 2 : this.lastClickCount === 2 ? 3 : 1
              } else {
                this.lastClickCount = 1
              }
              this.lastClickAt = now
              this.lastClickCol = column
              this.lastClickRow = row
              this.leftPressed = true
              this.emit({
                name: 'mousedown',
                button: 0,
                column,
                row,
                shift,
                alt,
                ctrl,
                clickCount: this.lastClickCount,
              })
            } else if (button === 1) {
              this.emit({ name: 'middleclick', button: 1, column, row, shift, alt, ctrl })
            } else if (button === 2) {
              this.emit({ name: 'rightclick', button: 2, column, row, shift, alt, ctrl })
            }
          } else {
            const wasLeft = button === 0 || (button === 3 && this.leftPressed)
            if (wasLeft) {
              this.leftPressed = false
              this.emit({
                name: 'mouseup',
                button: 0,
                column,
                row,
                shift,
                alt,
                ctrl,
                clickCount: this.lastClickCount,
              })
            }
          }
          continue
        }
        const csi = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(this.pending)
        if (csi) {
          this.pending = this.pending.slice(csi[0].length)
          const args = csi[1]!.split(';')
          const final = csi[3]!
          if (csi[2]) continue
          const modifier = Number((args[1] ?? '1').split(':')[0]) - 1
          const flags = {
            shift: Boolean(modifier & 1),
            alt: Boolean(modifier & 2),
            ctrl: Boolean(modifier & 4),
            ...(modifier & 8 ? { super: true } : {}),
          }
          const name = final === '~' ? TILDE_KEYS[args[0]!] : CSI_KEYS[final]
          // Kitty keyboard / modifyOtherKeys (Shift+Enter, Cmd/Super+C/V, Ctrl+Shift+C/V/Z, etc.).
          if (final === 'u' || (final === '~' && args[0] === '27')) {
            if (args[1]?.split(':')[1] === '3') continue // Kitty key release.
            const code = Number(final === 'u' ? args[0] : args[2])
            const isAsciiLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
            const key = code === 13
              ? 'enter'
              : code === 27
                ? 'escape'
                : code === 9
                  ? 'tab'
                  : code === 127 || code === 8
                    ? 'backspace'
                    : (flags.ctrl || flags.super) && isAsciiLetter
                      ? String.fromCodePoint(code).toLowerCase()
                      : (flags.ctrl && (code === 95 || code === 47))
                        ? '_'
                        : 'text'
            if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
              this.emit({
                name: key,
                text: key === 'text' ? String.fromCodePoint(code) : undefined,
                ...flags,
              })
            }
          } else if (name) this.emit({ name, ...flags, shift: final === 'Z' || flags.shift })
          // Unknown terminal replies and control sequences are consumed, never inserted.
          continue
        }
        const ss3 = /^\x1bO([A-DFH])/.exec(this.pending)
        if (ss3) {
          this.pending = this.pending.slice(3)
          this.emit({ name: CSI_KEYS[ss3[1]!]! })
          continue
        }
        if (this.pending === '\x1b' || /^\x1b(?:\[[0-?]*[ -/]*|O)$/.test(this.pending)) {
          this.escapeTimer = setTimeout(() => {
            if (this.pending === '\x1b') this.emit({ name: 'escape' })
            this.pending = ''
          }, 40)
          return
        }
        const afterEscape = this.pending.length > 1 ? String.fromCodePoint(this.pending.codePointAt(1)!) : undefined
        if (afterEscape) {
          this.pending = this.pending.slice(1 + afterEscape.length)
          this.emit({ name: afterEscape === '\r' || afterEscape === '\n' ? 'enter' : afterEscape === '\x7f' ? 'backspace' : 'text', text: afterEscape, alt: true })
        } else this.pending = ''
        continue
      }
      const character = String.fromCodePoint(this.pending.codePointAt(0)!)
      this.pending = this.pending.slice(character.length)
      const code = character.charCodeAt(0)
      if (character === '\r') {
        if (this.pending.startsWith('\n')) this.pending = this.pending.slice(1)
        this.emit({ name: 'enter' })
      } else if (character === '\n') this.emit({ name: 'j', ctrl: true })
      else if (character === '\t') this.emit({ name: 'tab' })
      else if (character === '\x7f' || character === '\b') this.emit({ name: 'backspace' })
      else if (code === 31) this.emit({ name: '_', ctrl: true })
      else if (code > 0 && code < 27) this.emit({ name: String.fromCharCode(code + 96), ctrl: true })
      else if (code >= 32) this.emit({ name: 'text', text: character })
    }
  }

  dispose(): void {
    clearTimeout(this.escapeTimer)
    this.pending = ''
    this.pasted = null
    this.leftPressed = false
  }
}
