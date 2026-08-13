// Ported from linesegment.cpp / linesegment.h.
//
// Faithfulness note: the C++ core runs regex over raw file bytes (a std::string
// of bytes), so segment offsets are BYTE offsets; the frontend's mapOffsetFromLog
// then converts byte offsets -> JS char offsets. To reproduce this in TS we keep
// all pattern/line text as latin1 strings (1 char == 1 byte), so RegExp offsets
// are byte offsets — encoding-agnostic, exactly like C++.

import { LineSeg, SegType } from './types'

/** extra for Date = strftime fmt string; for LogLevel = map<string,LogLevel>. */
export type SegmentExtra = string | Record<string, number>

export interface Segment {
  type: SegType
  name: string
  extra?: SegmentExtra
}

/**
 * Mirrors class LineSegment. formatLine runs regex_search and emits one LineSeg
 * {offset,length} per capture group (group 0 / whole match is NOT emitted).
 */
export class LineSegment {
  private regex: RegExp | null = null
  private segments: Segment[] = []

  hasPatternSet(): boolean {
    return this.regex !== null
  }

  setPattern(r: RegExp): void {
    this.regex = r
  }

  setSegments(segs: Segment[]): void {
    this.segments = segs
  }

  /**
   * @param line a latin1 byte string (so offsets are byte offsets).
   * @returns LineSeg[] one per capture group (1..n), byte offsets.
   */
  formatLine(line: string): LineSeg[] {
    if (!this.regex) return []
    // Use the indices (`d`) flag to get absolute per-group [start,end]. Runtime support
    // requires Node 16+; the TS lib here doesn't type `indices`, so cast.
    const m = this.regex.exec(line) as (RegExpExecArray & { indices?: (readonly [number, number] | undefined)[] }) | null
    if (!m || !m.indices) return []
    const segs: LineSeg[] = []
    // groups 1..n (skip 0 = whole match), mirroring C++ matches.size() loop from i=1
    for (let i = 1; i < m.indices.length; i++) {
      const ind = m.indices[i]
      if (!ind) continue
      segs.push({ offset: ind[0], length: ind[1] - ind[0] })
    }
    return segs
  }
}

/**
 * Build a RegExp mirroring C++ regex_constants::ECMAScript (+ icase when !caseSense),
 * with the `d` flag so formatLine can read per-group indices.
 * @param pattern a latin1 byte string.
 */
export function buildLineRegex(pattern: string, caseSense: boolean): RegExp {
  const flags = caseSense ? 'd' : 'id'
  return new RegExp(pattern, flags)
}
