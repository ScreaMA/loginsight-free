// Pure core logic — no base64, no JSON-lines, no stdin/stdout.
// Takes/returns plain JS values (byte-strings where the original C++ used
// std::string of bytes, so regex offsets are byte offsets). Called in-process
// from electron/ipc/platform.ts; also drivable standalone via main.ts.
//
// Ported from the original C++ core (controller.cpp / register.cpp / linesegment.cpp).

import fs from 'fs'
import { LineSeg, ReplyState, RegisterState, TRY_LIMIT, Range, LogId, LOG_ATTR_DYNAMIC_RANGE, LOG_ATTR_MAY_DISCONNECT, LOG_ATTR_CAN_CLEAR } from './types'
import { LineSegment, Segment, buildLineRegex } from './linesegment'
import { Register } from './register'
import { ILog, hasAttr } from './log/model'
import { FileLog } from './log/fileLog'
import { LogTree } from './log/logTree'
import { SubLog } from './log/subLog'
import { MultiFileLog } from './log/multiFileLog'
import { MonitorLog } from './log/monitorLog'
import { createFilter, createRegexFilter, createFind, createRegexFind, FindFn } from './calc/search'

/** Thrown by handlers when the wire reply should be a Fail with this `why`. */
export class CoreError extends Error {
  constructor(public why: string) {
    super(why)
  }
}

/** A registered async task (Phase 2+). Stored so queryPromise/cancelPromise can see it. */
interface TaskPromise {
  cancel(): void
}

const PRO_SIZE_LIMIT = 100 * 1024 * 1024

export class Controller {
  private register = new Register()
  private lineSegment = new LineSegment()
  private taskPromises = new Map<number, TaskPromise>()
  private promiseIdGen = 0
  private logTree = new LogTree()
  private idGen = 0

  /** Mirrors Controller::canUsePro — free build is always eRegistered, so always true. */
  canUsePro(): boolean {
    const s = this.register.getState()
    return s === RegisterState.eTry || s === RegisterState.eRegistered
  }

  /** nextId for server-push events (rangeChanged/disconnected): "core-N". */
  nextId(): string {
    return `core-${++this.idGen}`
  }

  /** Expose the root log so the bridge can poll attrs for server-push events. */
  get rootLog(): ILog | null {
    return this.logTree.root()
  }

  // ---- Phase 1: trivial / self-contained commands ----

  initRegister(uid: string, mydir: string): { rstate: number; left: number } {
    this.register.init(mydir, uid)
    return { rstate: this.register.getState(), left: this.register.getLeftSeconds() }
  }

  doRegister(orderId: string): { ok: boolean; info: string } {
    return this.register.doRegister(orderId)
  }

  /** Mirrors queryPromise: pid unknown (done/erased) -> 100, present (busy) -> 0. */
  queryPromise(pid: number): { progress: number } {
    const inFlight = this.taskPromises.has(pid)
    return { progress: inFlight ? 0 : 100 }
  }

  /** Mirrors cancelPromise: throws CoreError("promise not exist") if unknown. */
  cancelPromise(pid: number): void {
    const p = this.taskPromises.get(pid)
    if (!p) throw new CoreError('promise not exist')
    p.cancel()
  }

  /** pattern + lines are byte-strings (latin1). Returns per-line LineSeg[] (byte offsets). */
  testSyntax(pattern: string, lines: string[], caseSense: boolean): { segs: LineSeg[][] } {
    let regex: RegExp
    try {
      regex = buildLineRegex(pattern, caseSense)
    } catch {
      throw new CoreError('非法的正则表达式')
    }
    const executor = new LineSegment()
    executor.setPattern(regex)
    const segs = lines.map((line) => executor.formatLine(line))
    return { segs }
  }

  setLineSegment(pattern: string, caseSense: boolean, segs: Segment[]): void {
    let regex: RegExp
    try {
      regex = buildLineRegex(pattern, caseSense)
    } catch {
      throw new CoreError('非法的正则表达式')
    }
    // C++ resets cached segs on every line of the root log.
    this.logTree.root()?.resetSegs()
    this.lineSegment.setPattern(regex)
    this.lineSegment.setSegments(segs)
  }

  // ---- Phase 2: file log commands ----

  /** openFile: open + index, returns {logId, range}. Mirrors onRootLogReady payload. */
  async openFile(path: string): Promise<{ logId: number; range: Range }> {
    let fileSize = 0
    try {
      fileSize = fs.statSync(path).size
    } catch {
      throw new CoreError('文件打开失败')
    }
    if (!this.canUsePro() && fileSize >= PRO_SIZE_LIMIT) {
      throw new CoreError('注册专业版可打开100M以上的文件')
    }

    const log = new FileLog()
    if (!log.open(path)) throw new CoreError('文件打开失败')
    await log.buildBlocks()
    const logId = this.logTree.setRoot(log)
    return { logId, range: log.range() }
  }

  getRange(logId: number): Range {
    const log = this.logTree.getLog(logId)
    if (!log) throw new CoreError('logId not set')
    return log.range()
  }

  /**
   * getLines: read lines [from..to] (inclusive), format segs (cached), return content bytes.
   * Mirrors controller.cpp getLines: emits {line: ownIndex, index: counter-from, content, segs}.
   */
  async getLines(logId: number, from: number, to: number): Promise<{
    lines: { line: number; index: number; content: Buffer; segs: LineSeg[] }[]
  }> {
    const log = this.logTree.getLog(logId)
    if (!log) throw new CoreError('logId not set')

    const range = log.range()
    const lo = Math.max(from, range.begin)
    const hi = Math.min(to, range.end)
    const req: number[] = []
    for (let i = lo; i <= hi; i++) req.push(i)

    const bufs = await Promise.all(req.map((i) => log.readLineBytes(i)))
    const out: { line: number; index: number; content: Buffer; segs: LineSeg[] }[] = []
    let index = from
    for (let k = 0; k < req.length; k++) {
      const lineIdx = req[k]
      const line = log.viewLine(lineIdx)!
      if (line.segs === undefined) {
        line.segs = this.lineSegment.formatLine(bufs[k].toString('latin1'))
      }
      out.push({
        line: log.mapToSource(lineIdx), // cur.index() = indexInBlock + block->lineBegin -> SOURCE line index (== own for root logs)
        index: index++,
        content: bufs[k],
        segs: line.segs ?? [],
      })
    }
    return { lines: out }
  }

  closeLog(logId: number): void {
    const log = this.logTree.getLog(logId)
    this.logTree.delLog(logId)
    log?.close()
  }

  /** Phase 3: release the root log (fd, tail watcher, process) on Backend.dispose(). */
  dispose(): void {
    const root = this.logTree.root()
    if (root) {
      root.close()
      this.logTree.delLog(this.logTree.getRootId())
    }
  }

  /**
   * mapLine: map this log's own `index` -> source line, then to every log's own
   * index. Mirrors controller.cpp mapLine: srcIndex = mapToSource(index);
   * allIndexes = mLogTree.mapLine(srcIndex); reply lines:[{logId,index}].
   */
  mapLine(logId: number, index: number): { logId: number; index: number }[] {
    const log = this.logTree.getLog(logId)
    if (!log) throw new CoreError('logId not set')
    const srcIndex = log.mapToSource(index)
    return this.logTree.mapLine(srcIndex)
  }

  /** clearLog: operates on root; rejected unless root has CAN_CLEAR (only MonitorLog). */
  clearLog(): void {
    const root = this.logTree.root()
    if (!root) throw new CoreError('logId not set')
    if (!hasAttr(root, LOG_ATTR_CAN_CLEAR)) throw new CoreError("log can't be clear")
    this.logTree.travel((node) => {
      node.log.clear()
      return false
    })
  }

  /**
   * syncLogs: re-sync every SubLog against its parent's current range (tailing
   * appends). Mirrors controller.cpp syncLogs: travel root-first (store its range),
   * then each child SubLog.syncParent(); reply ranges:[{logId,range}].
   */
  async syncLogs(): Promise<{ logId: number; range: Range }[]> {
    const ranges: { logId: number; range: Range }[] = []
    let isRoot = true
    this.logTree.travel((node) => {
      if (isRoot) {
        ranges.push({ logId: node.id, range: node.log.range() })
        isRoot = false
      } else {
        const sub = node.log as SubLog
        sub.syncParent()
        ranges.push({ logId: node.id, range: sub.range() })
      }
      return false
    })
    return ranges
  }

  /**
   * exportLog: stream lines [from..to] (or all) to a file, one line per `endl`.
   * Mirrors controller.cpp exportLog: ofstream output, each line + endl.
   * `path` is already decodePath-decoded by the bridge.
   */
  async exportLog(logId: number, path: string, from: number, to: number, all: boolean): Promise<void> {
    const log = this.logTree.getLog(logId)
    if (!log) throw new CoreError('logId not set')
    const range = log.range()
    const fromLine = all ? range.begin : Math.max(from, range.begin)
    const toLine = all ? range.end : Math.min(to, range.end)
    // C++ uses `ofstream o(path)` (text mode) + `endl` -> on Windows each '\n' is
    // emitted as "\r\n". Mirror that so exported bytes match the C++ core.
    const eol = process.platform === 'win32' ? '\r\n' : '\n'
    const eolBuf = Buffer.from(eol, 'latin1')
    const chunks: Buffer[] = []
    for (let i = fromLine; i <= toLine; i++) {
      chunks.push(await log.readLineBytes(i))
      chunks.push(eolBuf)
    }
    fs.writeFileSync(path, Buffer.concat(chunks))
  }

  /** openProcess: spawn a process, back its stdout with a MonitorLog. Pro feature. */
  async openProcess(cmdline: string, cache: number): Promise<{ logId: number; range: Range }> {
    const log = new MonitorLog()
    if (!log.open(cmdline)) throw new CoreError('命令运行失败')
    if (cache > 0) log.setMaxBlockCount(cache)
    const logId = this.logTree.setRoot(log)
    return { logId, range: log.range() }
  }

  /** openMultiFile: concatenate files into a MultiFileLog. Pro feature. */
  async openMultiFile(paths: string[]): Promise<{ logId: number; range: Range }> {
    const log = new MultiFileLog()
    if (!log.open(paths)) throw new CoreError('文件打开失败')
    await log.buildBlocks()
    const logId = this.logTree.setRoot(log)
    return { logId, range: log.range() }
  }

  /** filter: build a SubLog over the given log; returns {logId, range}. Mirrors SubLog::createSubLog + handler. */
  async filter(logId: number, pattern: Buffer, isRegex: boolean, caseSense: boolean, reverse: boolean): Promise<{ logId: number; range: Range }> {
    const parent = this.logTree.getLog(logId)
    if (!parent) throw new CoreError('logId not set')
    const filterFn = isRegex ? createRegexFilter(pattern, caseSense, reverse) : createFilter(pattern, caseSense, reverse)
    const sub = new SubLog(parent, filterFn)
    await sub.build()
    const newId = this.logTree.addLog(parent, sub)
    return { logId: newId, range: sub.range() }
  }

  /**
   * search: find first/last match of `pattern` starting from (fromLine, fromChar).
   * Mirrors controller.cpp Controller::find. Returns {found, index(root line), offset, len}.
   * The first line is special (respects fromChar); the rest is scanned in order.
   */
  async search(
    logId: number,
    fromLine: number,
    fromChar: number,
    toLine: number,
    reverse: boolean,
    isRegex: boolean,
    pattern: Buffer,
    caseSense: boolean
  ): Promise<{ found: boolean; index?: number; offset?: number; len?: number }> {
    const log = this.logTree.getLog(logId)
    if (!log) throw new CoreError('logId not set')
    const f: FindFn = isRegex ? createRegexFind(pattern, caseSense, reverse) : createFind(pattern, caseSense, reverse)

    const range = log.range()
    const firstLine = Math.min(Math.max(fromLine, range.begin), range.end)
    const firstContent = await log.readLineBytes(firstLine)

    // fromChar clamping (mirrors Controller::find first-line handling)
    let fc = fromChar
    if (reverse && fc + 1 >= firstContent.length) fc = Math.max(0, firstContent.length - 1)
    if (!reverse && fc > firstContent.length) fc = firstContent.length
    const firstBuf = reverse ? firstContent.subarray(0, fc + 1) : firstContent.subarray(fc)
    const firstRet = f(firstBuf)
    if (firstRet.len > 0) {
      return { found: true, index: log.mapToSource(firstLine), offset: firstRet.offset + (reverse ? 0 : fc), len: firstRet.len }
    }

    // remaining lines: forward [fromLine+1 .. toLine], reverse [toLine .. fromLine-1] descending
    if (reverse) {
      for (let i = firstLine - 1; i >= Math.max(toLine, range.begin); i--) {
        const r = f(await log.readLineBytes(i))
        if (r.len > 0) return { found: true, index: log.mapToSource(i), offset: r.offset, len: r.len }
      }
    } else {
      for (let i = firstLine + 1; i <= Math.min(toLine, range.end); i++) {
        const r = f(await log.readLineBytes(i))
        if (r.len > 0) return { found: true, index: log.mapToSource(i), offset: r.offset, len: r.len }
      }
    }
    return { found: false }
  }

  /** Server-push attribute poll (mirrors C++ PingTask start(50) for DYNAMIC_RANGE / MAY_DISCONNECT). */
  consumeAttrs(): { rangeChanged: boolean; disconnected: boolean } {
    const root = this.logTree.root()
    if (!root) return { rangeChanged: false, disconnected: false }
    let rangeChanged = false
    let disconnected = false
    if (root.attrActivated & LOG_ATTR_DYNAMIC_RANGE) {
      root.attrActivated &= ~LOG_ATTR_DYNAMIC_RANGE
      rangeChanged = true
    }
    if (root.attrActivated & LOG_ATTR_MAY_DISCONNECT) {
      root.attrActivated &= ~LOG_ATTR_MAY_DISCONNECT
      disconnected = true
    }
    return { rangeChanged, disconnected }
  }

  // ---- Phase 2 remaining helpers (task tracking for cancel/query) ----

  nextPid(): number {
    return ++this.promiseIdGen
  }

  registerTask(pid: number, p: TaskPromise): void {
    this.taskPromises.set(pid, p)
  }

  eraseTask(pid: number): void {
    this.taskPromises.delete(pid)
  }
}

export { ReplyState, RegisterState, TRY_LIMIT }
export type { LogId }
