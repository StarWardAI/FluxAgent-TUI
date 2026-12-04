export interface ViewportRow { readonly key: string; readonly height?: number }
export interface ViewportRange { readonly start: number; readonly end: number; readonly offset: number; readonly total: number; readonly following: boolean }

const viewportDimension = (value: number) => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
const rowHeight = (row: ViewportRow) => Math.max(1, viewportDimension(row.height || 1))

/** Reading anchors use semantic keys and local row offsets, never an array position. */
export class TranscriptViewportModel {
  private rows: ViewportRow[] = []
  private prefix = [0]
  private viewportHeight: number
  private top = 0
  private tail = true
  constructor(height = 1) { this.viewportHeight = viewportDimension(height) }
  get offset(): number { return this.top }
  get following(): boolean { return this.tail }
  get total(): number { return this.prefix.at(-1)! }
  get height(): number { return this.viewportHeight }
  private get maximum(): number { return Math.max(0, this.total - this.viewportHeight) }

  setRows(rows: readonly ViewportRow[]): void {
    let shared = 0
    while (shared < rows.length && shared < this.rows.length
      && rows[shared]!.key === this.rows[shared]!.key && rowHeight(rows[shared]!) === this.rows[shared]!.height) shared++
    // Spinner and status frames usually reuse all row geometry. Avoid allocating
    // another history index or freezing thousands of identical row records.
    if (shared === rows.length && shared === this.rows.length) return
    if (shared === this.rows.length) {
      for (let index = shared; index < rows.length; index++) {
        const row = Object.freeze({ key: rows[index]!.key, height: rowHeight(rows[index]!) })
        this.rows.push(row); this.prefix.push(this.prefix.at(-1)! + row.height)
      }
      if (this.tail) this.top = this.maximum
      return
    }
    const range = this.range, anchor = this.rows[range.start]?.key, local = this.top - (this.prefix[range.start] || 0)
    const nextRows = this.rows.slice(0, shared), nextPrefix = this.prefix.slice(0, shared + 1)
    for (let index = shared; index < rows.length; index++) {
      const row = Object.freeze({ key: rows[index]!.key, height: rowHeight(rows[index]!) })
      nextRows.push(row); nextPrefix.push(nextPrefix.at(-1)! + row.height)
    }
    this.rows = nextRows; this.prefix = nextPrefix
    const index = anchor === undefined ? -1 : range.start < shared ? range.start : this.rows.findIndex(row => row.key === anchor)
    if (this.tail) this.top = this.maximum
    else this.top = Math.max(0, Math.min(this.maximum, index >= 0 ? this.prefix[index]! + Math.min(local, this.rows[index]!.height! - 1) : this.top))
  }

  resize(height: number): void { this.viewportHeight = viewportDimension(height); this.top = this.tail ? this.maximum : Math.min(this.top, this.maximum) }
  scroll(delta: number, followAtBottom = true): void {
    if (!Number.isFinite(delta)) return
    if (!delta) { if (!followAtBottom) this.tail = false; return }
    this.top = Math.max(0, Math.min(this.maximum, this.top + Math.trunc(delta)))
    this.tail = followAtBottom && delta > 0 && this.top === this.maximum
  }
  followTail(): void { this.tail = true; this.top = this.maximum }
  pinOffset(offset: number, followAtBottom = true): void {
    const clamped = Math.max(0, Math.min(this.maximum, viewportDimension(offset)))
    this.top = clamped
    this.tail = this.maximum === 0 ? followAtBottom : (followAtBottom && clamped === this.maximum)
  }
  get range(): ViewportRange {
    let low = 0, high = this.rows.length
    while (low < high) { const middle = (low + high) >>> 1; if (this.prefix[middle + 1]! <= this.top) low = middle + 1; else high = middle }
    const start = low
    while (low < this.rows.length && this.prefix[low]! < this.top + this.viewportHeight) low++
    return { start, end: low, offset: this.top - (this.prefix[start] || 0), total: this.total, following: this.tail }
  }
}
