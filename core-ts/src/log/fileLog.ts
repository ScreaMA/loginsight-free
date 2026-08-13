// FileLog — TS port of filelog.cpp. Backs a log file with a flat Line[] index of
// absolute byte offsets, built by streaming the file in chunks. Tailing re-stats
// size and indexes appended bytes, firing DYNAMIC_RANGE (rangeChanged) /
// MAY_DISCONNECT (disconnected) attrs.

import fs from 'fs'
import { Line, ILog, hasAttr, activateAttr } from './model'
import { Range, LineSeg, LOG_ATTR_DYNAMIC_RANGE, LOG_ATTR_MAY_DISCONNECT } from '../types'

const INVALID_RANGE: Range = { begin: 1, end: 0 }

const CHUNK = 4 * 1024 * 1024 // 4MB streaming read for index build

export class FileLog implements ILog {
  readonly attrs = LOG_ATTR_DYNAMIC_RANGE | LOG_ATTR_MAY_DISCONNECT
  attrActivated = 0

  private fd: number = -1
  private size = 0
  private path = ''
  private lines: Line[] = []
  private closed = true
  private tailTimer: NodeJS.Timeout | null = null
  private tailing = false

  open(path: string): boolean {
    try {
      this.fd = fs.openSync(path, 'r')
      this.size = fs.statSync(path).size
    } catch {
      return false
    }
    // C++ createMapOfFile fails on a 0-byte file (can't mmap size 0) -> open fails.
    if (this.size === 0) {
      try {
        fs.closeSync(this.fd)
      } catch {
        /* ignore */
      }
      this.fd = -1
      return false
    }
    this.path = path
    this.lines = []
    this.closed = false
    return true
  }

  /**
   * Index [startOffset, endOffset) of the file, appending Line{offset,length} to this.lines.
   * Streams in chunks with a carry buffer so lines spanning chunk boundaries are joined.
   * Mirrors C++ FileLog::buildBlock + findNewLine: a line ends at '\n'; a preceding '\r'
   * is stripped from content; a trailing fragment with no '\n' IS indexed as a line
   * (findNewLine returns end, and buildBlock still pushes that last line).
   */
  private async indexBytes(startOffset: number, endOffset: number): Promise<void> {
    let carry = Buffer.alloc(0) // in-progress line bytes carried from the previous chunk
    let fileOffset = startOffset
    while (fileOffset < endOffset) {
      const readLen = Math.min(CHUNK, endOffset - fileOffset)
      const chunk = Buffer.allocUnsafe(readLen)
      await new Promise<void>((resolve, reject) => {
        fs.read(this.fd, chunk, 0, readLen, fileOffset, (e) => (e ? reject(e) : resolve()))
      })
      const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk
      const base = fileOffset - carry.length // absolute offset of combined[0]
      let lineStart = 0
      let i = 0
      while (i < combined.length) {
        const nl = combined.indexOf(0x0a, i)
        if (nl === -1) break
        // strip a preceding '\r' (handles \r\n and \r\r\n)
        let contentEnd = nl
        while (contentEnd > lineStart && combined[contentEnd - 1] === 0x0d) contentEnd--
        this.lines.push({ offset: base + lineStart, length: contentEnd - lineStart })
        lineStart = nl + 1
        i = nl + 1
      }
      carry = combined.subarray(lineStart) // bytes after the last '\n' (the in-progress line)
      fileOffset += readLen
    }
    // trailing fragment with no '\n': index it (C++ does — findNewLine strip loop is skipped
    // when newline==end, so a trailing '\r' here is kept, matching C++).
    if (carry.length > 0) {
      this.lines.push({ offset: endOffset - carry.length, length: carry.length })
    }
  }

  /** Stream the whole file, building the flat Line[] index. Async (non-blocking). */
  async buildBlocks(_onProgress?: () => void): Promise<void> {
    this.lines = []
    await this.indexBytes(0, this.size)
    this.startTailWatcher()
  }

  range(): Range {
    return this.lines.length > 0 ? { begin: 0, end: this.lines.length - 1 } : INVALID_RANGE
  }

  lineCount(): number {
    return this.lines.length
  }

  viewLine(i: number): Line | null {
    return i >= 0 && i < this.lines.length ? this.lines[i] : null
  }

  mapToSource(i: number): number {
    return i
  }
  fromSource(srcIndex: number): number {
    return srcIndex
  }

  async readLineBytes(i: number): Promise<Buffer> {
    const line = this.viewLine(i)
    if (!line) return Buffer.alloc(0)
    return this.readBytes(line.offset, line.length)
  }

  /** Read [offset, offset+length) bytes from the file. */
  async readBytes(offset: number, length: number): Promise<Buffer> {
    if (length <= 0) return Buffer.alloc(0)
    const buf = Buffer.allocUnsafe(length)
    await new Promise<void>((resolve, reject) => {
      fs.read(this.fd, buf, 0, length, offset, (e) => (e ? reject(e) : resolve()))
    })
    return buf
  }

  resetSegs(): void {
    for (const l of this.lines) l.segs = undefined
  }

  /**
   * Stream every line's content in order to `reader` (return true to stop). Reads the
   * file in large chunks and slices per line via the prebuilt index — one pass, few
   * syscalls. Used by the filter pass over a root FileLog.
   */
  async forEachLineContent(reader: (content: Buffer, lineIndex: number) => boolean | void): Promise<void> {
    const n = this.lines.length
    let idx = 0
    let chunkStart = 0
    while (chunkStart < this.size && idx < n) {
      const chunkLen = Math.min(CHUNK, this.size - chunkStart)
      const chunk = await this.readBytes(chunkStart, chunkLen)
      const chunkEnd = chunkStart + chunkLen
      while (idx < n) {
        const line = this.lines[idx]
        if (line.offset >= chunkEnd) break // line starts in a later chunk
        let content: Buffer
        if (line.offset + line.length <= chunkEnd) {
          // fully within this chunk
          const rel = line.offset - chunkStart
          content = chunk.subarray(rel, rel + line.length)
        } else {
          // spans the chunk boundary (rare; very long line) -> read directly
          content = await this.readBytes(line.offset, line.length)
        }
        if (reader(content, idx) === true) return
        idx++
      }
      chunkStart = chunkEnd
    }
  }

  clear(): void {
    // FileLog has CAN_CLEAR=false; clear is a no-op (only MonitorLog clears).
  }

  close(): void {
    if (this.closed) return
    if (this.tailTimer) {
      clearInterval(this.tailTimer)
      this.tailTimer = null
    }
    try {
      fs.closeSync(this.fd)
    } catch {
      /* ignore */
    }
    this.closed = true
  }

  // ---- tailing (onFileNewContent) ----

  private startTailWatcher(): void {
    if (this.tailTimer) return
    this.tailTimer = setInterval(() => this.checkTail(), 500)
    if (this.tailTimer.unref) this.tailTimer.unref()
  }

  private async checkTail(): Promise<void> {
    if (this.tailing || this.closed) return
    let newSize: number
    try {
      newSize = fs.statSync(this.path).size
    } catch {
      return
    }
    if (newSize <= this.size) return
    this.tailing = true
    const oldSize = this.size
    try {
      // index appended bytes [oldSize, newSize) independently (mirrors C++ onFileNewContent,
      // which buildBlocks only the viewOfNewContent slice).
      await this.indexBytes(oldSize, newSize)
      this.size = newSize
      activateAttr(this, LOG_ATTR_DYNAMIC_RANGE, true)
    } catch {
      activateAttr(this, LOG_ATTR_MAY_DISCONNECT, true)
    } finally {
      this.tailing = false
    }
  }

  // setLineSegment needs to reset segs (exposed via ILog.resetSegs, already public).
  _setSegs(i: number, segs: LineSeg[] | null): void {
    const l = this.viewLine(i)
    if (l) l.segs = segs
  }
}

export { hasAttr }
