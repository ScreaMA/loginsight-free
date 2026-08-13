// Core smoke test: spawns the standalone TS core (core-ts/dist/main.js) and
// exercises the full command flow against the bundled test assets. No C++
// dependency — this validates the TS core on its own.
//
// Run: npm run build:core-ts && node core-ts/test/smoke.mjs
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'

const ROOT = path.resolve(import.meta.dirname, '..')
const ASSETS = path.join(ROOT, 'test', 'assets')
const b64 = (s) => Buffer.from(s, 'latin1').toString('base64')

const proc = spawn('node', [path.join(ROOT, 'dist', 'main.js')], { stdio: ['pipe', 'pipe', 'pipe'] })
proc.stderr.on('data', (d) => process.stderr.write('[core err] ' + d))

let buf = ''
const pending = new Map()
const events = []
proc.stdout.on('data', (d) => {
  buf += d.toString()
  const parts = buf.split('\n'); buf = parts.pop()
  for (const l of parts) {
    if (!l.trim()) continue
    let j; try { j = JSON.parse(l) } catch { continue }
    if (j.state === 2) continue // Future (progress) — ignored by the frontend too
    if (j.cmd === 'rangeChanged' || j.cmd === 'disconnected') { events.push(j); continue }
    const w = pending.get(String(j.id))
    if (w) { pending.delete(String(j.id)); w.resolve(j) }
  }
})

let _id = 0
function call(o, t = 20000) {
  const id = `c${++_id}`
  o.id = id
  return new Promise((resolve) => {
    pending.set(id, { resolve })
    proc.stdin.write(JSON.stringify(o) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ id, state: -1, why: 'timeout' }) } }, t)
  })
}
function assert(cond, msg) {
  if (!cond) { console.error('  ✗ FAIL:', msg); fails++; return false }
  console.log('  ✓', msg); return true
}

let fails = 0
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'li-smoke-'))

try {
  // openFile on a normal log
  const o = await call({ cmd: 'openFile', path: b64(path.join(ASSETS, '204800.log')) }, 30000)
  assert(o.state === 0, 'openFile 204800.log -> Ok')
  assert(o.range?.begin === 0 && o.range?.end > 0, `openFile range {0,${o.range?.end}} (lines > 0)`)
  const end = o.range.end

  // getRange
  const gr = await call({ cmd: 'getRange', logId: 1 })
  assert(gr.state === 0 && gr.range.end === end, 'getRange matches openFile range')

  // getLines: first 3 lines, content is a string (empty lines are valid), index 0..2, line === index (root log)
  const gl = await call({ cmd: 'getLines', logId: 1, range: { begin: 0, end: 2 } })
  assert(gl.state === 0 && gl.lines.length === 3, 'getLines returns 3 lines')
  assert(gl.lines.every((l) => typeof l.content === 'string' && l.index >= 0 && l.line === l.index), 'getLines content is string & line===index (root; empty lines ok)')

  // filter: "chromium" substring, case-sensitive -> sublog logId 2
  const f = await call({ cmd: 'filter', logId: 1, regex: false, pattern: b64('chromium'), caseSense: true, reverse: false })
  assert(f.state === 0 && f.logId === 2 && f.range.end >= 0, `filter "chromium" -> sublog ${f.logId}, ${f.range.end + 1} matches`)

  // sublog getLines: line field is the SOURCE line index (>= own index, can differ)
  const sgl = await call({ cmd: 'getLines', logId: 2, range: { begin: 0, end: Math.min(2, f.range.end) } })
  assert(sgl.state === 0 && sgl.lines.length > 0, 'sublog getLines returns matched lines')
  assert(sgl.lines.every((l) => Buffer.from(l.content, 'base64').toString('latin1').toLowerCase().includes('chromium')), 'sublog lines contain "chromium" (content is base64 in spawn mode)')

  // mapLine: sublog own index 0 -> every log's index
  const ml = await call({ cmd: 'mapLine', logId: 2, index: 0 })
  assert(ml.state === 0 && ml.lines.length >= 2, `mapLine -> ${ml.lines.length} entries`)
  assert(ml.lines.some((l) => l.logId === 1) && ml.lines.some((l) => l.logId === 2), 'mapLine covers root + sublog')

  // syncLogs: returns ranges for root + sublog
  const sl = await call({ cmd: 'syncLogs' })
  assert(sl.state === 0 && sl.ranges.length >= 2, `syncLogs -> ${sl.ranges.length} ranges`)

  // search forward: "keepAlive" found
  const s1 = await call({ cmd: 'search', logId: 1, fromLine: 0, fromChar: 0, toLine: end, reverse: false, regex: false, pattern: b64('keepAlive'), caseSense: true })
  assert(s1.state === 0 && s1.found === true && typeof s1.index === 'number' && s1.len > 0, `search fwd "keepAlive" found @line ${s1.index}`)

  // search reverse: found (a different/last match)
  const s2 = await call({ cmd: 'search', logId: 1, fromLine: end, fromChar: 0, toLine: 0, reverse: true, regex: false, pattern: b64('keepAlive'), caseSense: true })
  assert(s2.state === 0 && s2.found === true, `search rev "keepAlive" found @line ${s2.index}`)

  // search not found
  const s3 = await call({ cmd: 'search', logId: 1, fromLine: 0, fromChar: 0, toLine: end, reverse: false, regex: false, pattern: b64('ZZZ_NOPE_ZZZ'), caseSense: true })
  assert(s3.state === 0 && s3.found === false, 'search "ZZZ_NOPE_ZZZ" not found')

  // exportLog: lines [0..1] to a file, file non-empty
  const expPath = path.join(tmp, 'export.txt')
  const ex = await call({ cmd: 'exportLog', logId: 1, path: b64(expPath), from: 0, to: 1, all: false })
  assert(ex.state === 0 && fs.existsSync(expPath) && fs.statSync(expPath).size > 0, 'exportLog writes non-empty file')

  // closeLog
  const cl = await call({ cmd: 'closeLog', logId: 1 })
  assert(cl.state === 0, 'closeLog -> Ok')

  // openMultiFile: a.log + b.log + c.log
  const mf = await call({ cmd: 'openMultiFile', files: ['a.log', 'b.log', 'c.log'].map((n) => b64(path.join(ASSETS, 'multi', n))) }, 15000)
  assert(mf.state === 0 && mf.range?.end === 5, `openMultiFile 3 files -> ${mf.range?.end + 1} lines (expected 6)`)

  // empty.log -> openFile fails (can't mmap/index 0 bytes)
  const eo = await call({ cmd: 'openFile', path: b64(path.join(ASSETS, 'empty.log')) })
  assert(eo.state === 1, 'openFile empty.log -> Fail (0-byte file)')

  // Phase 1 commands still work
  const ir = await call({ cmd: 'initRegister', uid: 'test-uid', mydir: b64(tmp) })
  assert(ir.state === 0 && ir.rstate === 2, `initRegister -> rstate=2 (registered), left=${ir.left}`)
  const ts = await call({ cmd: 'testSyntax', pattern: b64('(\\d{2}):(\\d{2})'), lines: [b64('12:34'), b64('no match')], caseSense: true })
  assert(ts.state === 0 && ts.segs[0].length === 2 && ts.segs[1].length === 0, 'testSyntax: 2 segs on "12:34", 0 on "no match"')

  console.log(`\n${fails === 0 ? '✅ ALL SMOKE TESTS PASSED' : `❌ ${fails} FAILURES`}`)
} finally {
  try { fs.rmSync(tmp, { recursive: true }) } catch {}
  proc.kill()
  process.exit(fails === 0 ? 0 : 1)
}
