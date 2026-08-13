// SubLog — TS port of sublog.cpp. A filtered view over a parent log: stores the
// parent line indices that match the filter (sorted ascending) + an own-range
// offset (myFrom) used when the front is clipped during sync. Flat model (no
// FilterBlock structure — it was a C++ mmap-parent-block optimization).

import { ILog } from './model'
import { Range, LogId } from '../types'
import { FilterFn } from '../calc/search'

const INVALID_RANGE: Range = { begin: 1, end: 0 }
const INVALID = Number.MAX_SAFE_INTEGER // stand-in for InvalidLogLine

export class SubLog implements ILog {
  readonly attrs = 0 // SubLog has no DYNAMIC_RANGE/MAY_DISCONNECT/CAN_CLEAR
  attrActivated = 0

  private parent: ILog
  private matched: number[] = [] // parent line indices that match (ascending)
  private myFrom = 0 // own range begin (increases when front is clipped)
  private filter: FilterFn
  private mapRange: Range = INVALID_RANGE // parent range at last sync

  constructor(parent: ILog, filter: FilterFn) {
    this.parent = parent
    this.filter = filter
  }

  /** Build the sublog by filtering every parent line. */
  async build(): Promise<void> {
    this.matched = []
    this.myFrom = 0
    this.mapRange = this.parent.range()
    if (this.parent.forEachLineContent) {
      await this.parent.forEachLineContent((content, lineIndex) => {
        if (this.filter(content)) this.matched.push(lineIndex)
        return false
      })
    } else {
      const count = this.parent.lineCount()
      for (let i = 0; i < count; i++) {
        const content = await this.parent.readLineBytes(i)
        if (this.filter(content)) this.matched.push(i)
      }
    }
  }

  range(): Range {
    return this.matched.length > 0 ? { begin: this.myFrom, end: this.myFrom + this.matched.length - 1 } : INVALID_RANGE
  }

  lineCount(): number {
    return this.matched.length
  }

  private ownToParent(ownIdx: number): number {
    const k = ownIdx - this.myFrom
    return k >= 0 && k < this.matched.length ? this.matched[k] : -1
  }

  viewLine(ownIdx: number) {
    const p = this.ownToParent(ownIdx)
    return p >= 0 ? this.parent.viewLine(p) : null
  }

  mapToSource(ownIdx: number): number {
    const p = this.ownToParent(ownIdx)
    return p >= 0 ? this.parent.mapToSource(p) : 0
  }

  /** parent/source line index -> this log's own index (nearest if not exact). -1 if empty. */
  fromSource(parentIdx: number): number {
    if (this.matched.length === 0) return -1
    let lo = 0
    let hi = this.matched.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const v = this.matched[mid]
      if (v === parentIdx) return this.myFrom + mid
      if (v < parentIdx) lo = mid + 1
      else hi = mid - 1
    }
    // not found: nearest (clamped insertion point), mirroring C++ "最接近行"
    const pos = Math.max(0, Math.min(this.matched.length - 1, lo))
    return this.myFrom + pos
  }

  async readLineBytes(ownIdx: number): Promise<Buffer> {
    const p = this.ownToParent(ownIdx)
    return p >= 0 ? this.parent.readLineBytes(p) : Buffer.alloc(0)
  }

  async forEachLineContent(reader: (content: Buffer, lineIndex: number) => boolean | void): Promise<void> {
    for (let k = 0; k < this.matched.length; k++) {
      const content = await this.parent.readLineBytes(this.matched[k])
      if (reader(content, this.myFrom + k) === true) return
    }
  }

  resetSegs(): void {
    // SubLog shares parent Line objects; the parent's resetSegs covers them.
    this.parent.resetSegs()
  }

  clear(): void {
    this.matched = []
    this.myFrom = 0
    this.mapRange = INVALID_RANGE
  }

  close(): void {
    /* parent owns the fd */
  }

  // ---- syncParent (syncLogs step) ----

  /** Re-sync against the parent's current range: clip dropped front, filter appended tail. */
  syncParent(): void {
    const cur = this.parent.range()
    const [clip, append] = detectChange(this.mapRange, cur)
    if (rangeValid(clip)) this.dropByParentRange(clip)
    if (rangeValid(append)) void this.appendByParentRange(append)
    this.mapRange = cur
  }

  private dropByParentRange(r: Range): void {
    // Only front drops occur: remove matched lines with parent index <= r.end.
    let removed = 0
    const kept: number[] = []
    for (const p of this.matched) {
      if (p <= r.end) removed++
      else kept.push(p)
    }
    this.matched = kept
    this.myFrom += removed
  }

  private async appendByParentRange(r: Range): Promise<void> {
    // Filter parent lines [r.begin..r.end], append matches.
    const lo = Math.max(0, r.begin)
    const hi = r.end
    for (let i = lo; i <= hi; i++) {
      if (i >= this.parent.lineCount()) break
      const content = await this.parent.readLineBytes(i)
      if (this.filter(content)) this.matched.push(i)
    }
  }
}

function rangeValid(r: Range): boolean {
  return r.end >= r.begin
}

/** Mirrors sublog.cpp detectChange: clip = front-trimmed range; append = new tail range. */
function detectChange(old: Range, now: Range): [Range, Range] {
  if (!rangeValid(old)) return [INVALID_RANGE, now]
  const clip: Range = now.begin === old.begin ? INVALID_RANGE : { begin: old.begin, end: now.begin - 1 }
  let append: Range = { begin: old.end + 1, end: now.end }
  if (append.begin < now.begin) append.begin = now.begin
  return [clip, append]
}

export type { LogId }
