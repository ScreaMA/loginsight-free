// Log data model — TS port of log.h / range.h / ILog.
// Simplification vs C++: the C++ Block/BlockLogView structure exists only to enable
// mmap random access in 32768-line chunks. With the user's "no mmap" decision we use
// a flat Line[] with absolute byte offsets — O(1) random access, wire-faithful.

import type { Range, LineSeg } from '../types'

export interface Line {
  /** Absolute byte offset of this line's content within its backing file (excludes \r\n). */
  offset: number
  /** Content length in bytes (excludes the trailing \r\n). */
  length: number
  /** Cached segmentation result; undefined = not yet computed, null = computed-empty. */
  segs?: LineSeg[] | null
}

export interface ILog {
  /** LOG_ATTR_* bitmask (DYNAMIC_RANGE | MAY_DISCONNECT | CAN_CLEAR). */
  readonly attrs: number
  /** Activated-attr bitmask (set by watchers when the attr fires). */
  attrActivated: number
  /** [begin,end] inclusive, 0-based line indices; {1,0} when empty. */
  range(): Range
  /** Number of lines (range length). */
  lineCount(): number
  /** The Line object for this log's own 0-based index i (null if out of range). */
  viewLine(i: number): Line | null
  /** Map this log's own line index -> root/source line index. */
  mapToSource(i: number): number
  /** Map root/source line index -> this log's own index (or -1 if not present). */
  fromSource(srcIndex: number): number
  /** Read content bytes for own-index i. */
  readLineBytes(i: number): Promise<Buffer>
  /**
   * Stream every line's content (in order) to `reader`. Return true from reader to stop
   * early (cancel). Used by the filter pass. Root FileLog streams in large chunks; SubLog
   * iterates its matched lines.
   */
  forEachLineContent?(reader: (content: Buffer, lineIndex: number) => boolean | void): Promise<void>
  /** Reset cached segs on all lines (setLineSegment). */
  resetSegs(): void
  /** Release resources (root logs). */
  close(): void
  clear(): void
}

export function hasAttr(log: ILog, attr: number): boolean {
  return (log.attrs & attr) === attr
}

export function isAttrActivated(log: ILog, attr: number): boolean {
  return (log.attrActivated & attr) > 0
}

export function activateAttr(log: ILog, attr: number, v: boolean): void {
  if (v) log.attrActivated |= attr
  else log.attrActivated &= ~attr
}
