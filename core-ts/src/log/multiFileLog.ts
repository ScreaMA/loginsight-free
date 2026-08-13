// MultiFileLog — TS port of multifilelog.cpp. Concatenates several FileLogs into a
// single logical log: own line index N maps across the child files sequentially
// (file 0 holds lines [0,c0-1], file 1 holds [c0,c0+c1-1], ...). Identity
// mapToSource/fromSource (SourceLog). attrs = 0 (no tailing/disconnect/clear).

import fs from 'fs'
import { ILog, Line, hasAttr, activateAttr } from './model'
import { Range, INVALID_RANGE } from '../types'
import { FileLog } from './fileLog'

export class MultiFileLog implements ILog {
  readonly attrs = 0
  attrActivated = 0

  private children: FileLog[] = []
  /** startOwnIdx[i] = global line index where file i begins; startOwnIdx[0]=0. */
  private startOwnIdx: number[] = []
  private count = 0
  private closed = true

  /** Open each path (ordered). Returns false if any file fails to open (C++ returns false). */
  open(paths: string[]): boolean {
    this.children = []
    this.startOwnIdx = []
    this.count = 0
    for (const path of paths) {
      const log = new FileLog()
      if (!log.open(path)) return false
      this.children.push(log)
    }
    this.closed = false
    return true
  }

  /** Build blocks for every child in parallel (C++ Promise::all), then accumulate counts. */
  async buildBlocks(): Promise<void> {
    await Promise.all(this.children.map((c) => c.buildBlocks()))
    let acc = 0
    for (const c of this.children) {
      this.startOwnIdx.push(acc)
      acc += c.lineCount()
    }
    this.count = acc
  }

  range(): Range {
    return this.count > 0 ? { begin: 0, end: this.count - 1 } : INVALID_RANGE
  }

  lineCount(): number {
    return this.count
  }

  /** Locate which child file owns global line `i`; returns {child, localIdx} or null. */
  private locate(i: number): { child: FileLog; localIdx: number } | null {
    if (i < 0 || i >= this.count) return null
    // binary search the last startOwnIdx <= i
    let lo = 0
    let hi = this.startOwnIdx.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.startOwnIdx[mid] <= i) lo = mid
      else hi = mid - 1
    }
    return { child: this.children[lo], localIdx: i - this.startOwnIdx[lo] }
  }

  viewLine(i: number): Line | null {
    const loc = this.locate(i)
    return loc ? loc.child.viewLine(loc.localIdx) : null
  }

  mapToSource(i: number): number {
    return i
  }

  fromSource(srcIndex: number): number {
    return srcIndex
  }

  async readLineBytes(i: number): Promise<Buffer> {
    const loc = this.locate(i)
    return loc ? loc.child.readLineBytes(loc.localIdx) : Buffer.alloc(0)
  }

  resetSegs(): void {
    for (const c of this.children) c.resetSegs()
  }

  close(): void {
    for (const c of this.children) c.close()
    this.closed = true
  }

  clear(): void {
    /* attrs=0 -> CAN_CLEAR not set; never cleared */
  }
}

export { hasAttr, activateAttr }
