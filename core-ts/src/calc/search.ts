// Search strategies — TS port of calculation.cpp createFilter / createFind.
// All operate on the line content as a latin1 byte-string (Buffer -> toString('latin1')),
// so offsets are byte offsets (matching C++ std::string-of-bytes semantics).

export interface FindRet {
  /** byte offset of the match in the line; meaningful only when len > 0 */
  offset: number
  /** match length; len > 0 means "found" (mirrors FindRet::operator bool) */
  len: number
}

export const FIND_FAILED: FindRet = { offset: 0, len: 0 }

/** A filter predicate: does the line match the filter? */
export type FilterFn = (content: Buffer) => boolean
/** A find function: returns the match position/length (len>0 => found). */
export type FindFn = (content: Buffer) => FindRet

const latin1 = (b: Buffer): string => b.toString('latin1')
// ASCII-only case fold (A-Z -> a-z); mirrors Windows StrStrI for the byte string
// (high bytes untouched). For typical ASCII logs this matches C++ exactly.
const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32))

// ---- filters (boolean) ----

function strFilter(pattern: string, caseSense: boolean, reverse: boolean): FilterFn {
  const p = caseSense ? pattern : fold(pattern)
  return (b) => {
    const s = caseSense ? latin1(b) : fold(latin1(b))
    const hit = s.indexOf(p) !== -1
    return reverse ? !hit : hit
  }
}

function regexFilter(re: RegExp, reverse: boolean): FilterFn {
  return (b) => {
    const hit = re.test(latin1(b))
    return reverse ? !hit : hit
  }
}

export function createFilter(pattern: Buffer, caseSense: boolean, reverse: boolean): FilterFn {
  return strFilter(latin1(pattern), caseSense, reverse)
}

export function createRegexFilter(pattern: Buffer, caseSense: boolean, reverse: boolean): FilterFn {
  const re = new RegExp(latin1(pattern), caseSense ? '' : 'i')
  return regexFilter(re, reverse)
}

// ---- finders (return position+length) ----

function strFind(pattern: string, caseSense: boolean, reverse: boolean): FindFn {
  const p = caseSense ? pattern : fold(pattern)
  return (b) => {
    const s = caseSense ? latin1(b) : fold(latin1(b))
    const pos = reverse ? s.lastIndexOf(p) : s.indexOf(p)
    if (pos === -1) return FIND_FAILED
    return { offset: pos, len: p.length }
  }
}

function regexFind(re: RegExp, reverse: boolean): FindFn {
  if (!reverse) {
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
    return (b) => {
      const s = latin1(b)
      const m = r.exec(s)
      if (!m || m[0].length === 0) return FIND_FAILED
      return { offset: m.index, len: m[0].length }
    }
  }
  // reverse: last match across the whole line
  const r = new RegExp(re.source, (re.flags.includes('g') ? re.flags : re.flags + 'g').replace('d', ''))
  return (b) => {
    const s = latin1(b)
    let m: RegExpExecArray | null
    let last: FindRet = FIND_FAILED
    while ((m = r.exec(s)) !== null) {
      if (m[0].length > 0) last = { offset: m.index, len: m[0].length }
      if (m.index === r.lastIndex) r.lastIndex++ // avoid zero-width loop
    }
    return last
  }
}

export function createFind(pattern: Buffer, caseSense: boolean, reverse: boolean): FindFn {
  return strFind(latin1(pattern), caseSense, reverse)
}

export function createRegexFind(pattern: Buffer, caseSense: boolean, reverse: boolean): FindFn {
  const re = new RegExp(latin1(pattern), caseSense ? 'g' : 'gi')
  return regexFind(re, reverse)
}
