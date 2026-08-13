// MonitorLog — TS port of monitorlog.cpp. Backs a running process's stdout as a
// log: spawns the cmdline through the shell (C++ uses _popen, which shells out),
// streams stdout, splits it into lines (same findNewLine rule: line ends at '\n',
// preceding '\r' stripped). Unlike FileLog, a trailing fragment with no '\n' is
// NOT indexed until a newline arrives (C++ keeps it in mLastBlockTail/lastFind).
//
// attrs = DYNAMIC_RANGE | MAY_DISCONNECT | CAN_CLEAR. Ring buffer: when the line
// count exceeds maxBlocks*BLOCK_LINE_NUM, the oldest block is dropped and
// lineBegin advances (line indices are absolute/stable, like C++).
//
// Simplification vs C++: the C++ MemBlock backend (204800-byte chunks) is an
// mmap-style optimization; here content is stored per-line in a flat array — wire
// behavior (range/getLines/getRange) is identical.

import { spawn, type ChildProcess } from 'child_process'
import { ILog, Line, hasAttr, activateAttr } from './model'
import { Range, INVALID_RANGE, LineSeg, LOG_ATTR_DYNAMIC_RANGE, LOG_ATTR_MAY_DISCONNECT, LOG_ATTR_CAN_CLEAR } from '../types'

const BLOCK_LINE_NUM = 32768 // def.h

interface Entry {
  content: Buffer
  segs?: LineSeg[] | null
}

export class MonitorLog implements ILog {
  readonly attrs = LOG_ATTR_DYNAMIC_RANGE | LOG_ATTR_MAY_DISCONNECT | LOG_ATTR_CAN_CLEAR
  attrActivated = 0

  private entries: Entry[] = []
  private lineBegin = 0 // absolute index of entries[0]
  private carry = Buffer.alloc(0) // in-progress line bytes (no '\n' yet)
  private maxBlocks = 100
  private proc: ChildProcess | null = null
  private closed = true

  setMaxBlockCount(n: number): void {
    this.maxBlocks = n
  }

  /** Spawn the cmdline through the shell (mirrors C++ _popen). Returns false only if spawn throws. */
  open(cmdline: string): boolean {
    try {
      this.proc = spawn(cmdline, { shell: true })
    } catch {
      this.proc = null
      return false
    }
    if (!this.proc || !this.proc.stdout) {
      return false
    }
    this.closed = false
    this.proc.stdout.on('data', (chunk: Buffer) => this.onData(chunk))
    // process exit / spawn error -> MAY_DISCONNECT (mirrors C++ eof branch)
    const onGone = () => activateAttr(this, LOG_ATTR_MAY_DISCONNECT, true)
    this.proc.on('exit', onGone)
    this.proc.on('error', onGone)
    this.proc.on('close', onGone)
    return true
  }

  private onData(chunk: Buffer): void {
    const buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk
    let i = 0
    while (i < buf.length) {
      const nl = buf.indexOf(0x0a, i)
      if (nl === -1) break // trailing fragment without '\n' stays in carry (not indexed)
      let contentEnd = nl
      while (contentEnd > i && buf[contentEnd - 1] === 0x0d) contentEnd-- // strip preceding '\r'
      this.appendLine(buf.subarray(i, contentEnd))
      i = nl + 1
    }
    this.carry = buf.subarray(i)
    if (this.proc) activateAttr(this, LOG_ATTR_DYNAMIC_RANGE, true)
  }

  private appendLine(content: Buffer): void {
    this.entries.push({ content })
    // ring eviction: drop the oldest block when over capacity (mirrors peekBlock)
    const maxLines = this.maxBlocks * BLOCK_LINE_NUM
    if (this.entries.length > maxLines) {
      const drop = Math.min(BLOCK_LINE_NUM, this.entries.length)
      this.entries.splice(0, drop)
      this.lineBegin += drop
    }
  }

  range(): Range {
    return this.entries.length > 0 ? { begin: this.lineBegin, end: this.lineBegin + this.entries.length - 1 } : INVALID_RANGE
  }

  lineCount(): number {
    return this.entries.length
  }

  viewLine(i: number): Line | null {
    const k = i - this.lineBegin
    if (k < 0 || k >= this.entries.length) return null
    const e = this.entries[k]
    return { offset: k, length: e.content.length, segs: e.segs }
  }

  mapToSource(i: number): number {
    return i
  }

  fromSource(srcIndex: number): number {
    return srcIndex
  }

  async readLineBytes(i: number): Promise<Buffer> {
    const k = i - this.lineBegin
    return k >= 0 && k < this.entries.length ? this.entries[k].content : Buffer.alloc(0)
  }

  resetSegs(): void {
    for (const e of this.entries) e.segs = undefined
  }

  clear(): void {
    this.entries = []
    this.carry = Buffer.alloc(0)
    this.lineBegin = 0
    activateAttr(this, LOG_ATTR_DYNAMIC_RANGE, true)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        /* ignore */
      }
      this.proc = null
    }
    this.entries = []
    this.carry = Buffer.alloc(0)
  }
}

export { hasAttr, activateAttr }
