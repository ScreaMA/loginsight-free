// Wire-protocol bridge: JSON-lines in/out + base64 codec, mirroring the original
// C++ controller.cpp wire contract. Only used by the standalone spawn-mode entry
// (main.ts) for the core smoke test and isolated debugging — the Electron app
// calls Controller handlers in-process (electron/ipc/platform.ts), bypassing this.

import { Controller, CoreError } from './controller'
import { ReplyState } from './types'
import type { JsonMsg, JsonOut, LineSeg } from './types'
import { Segment } from './linesegment'
import { hasAttr, isAttrActivated } from './log/model'

const isWin = process.platform === 'win32'

/** Mirrors Controller::decodeJsonStr: base64 -> byte-string (latin1, so offsets=bytes). */
function decodeJsonStr(v: string): string {
  return Buffer.from(v, 'base64').toString('latin1')
}

/** Mirrors Controller::base64Encode: byte-string -> base64. */
export function base64Encode(s: string | Buffer): string {
  const buf = typeof s === 'string' ? Buffer.from(s, 'latin1') : s
  return buf.toString('base64')
}

/** Mirrors Controller::decodePath: win32 strips a single leading '/'. */
function decodePath(p: string): string {
  return isWin && p[0] === '/' ? p.slice(1) : p
}

/** Mirrors Controller::ack. */
function ack(msg: JsonMsg, state: ReplyState): JsonOut {
  return { cmd: 'reply', origin: msg.cmd, id: msg.id, state }
}

/** Mirrors Controller::failedAck. */
function failedAck(msg: JsonMsg, why: string): JsonOut {
  return { ...ack(msg, ReplyState.Fail), why }
}

/** Parse a `segs` array from setLineSegment into Segment[] (loosely; extra kept as-is). */
function parseSegments(arr: any[]): Segment[] {
  return (arr || []).map((seg) => {
    const item: Segment = { type: seg.type, name: seg.name }
    if (item.type === 0 /* Date */) item.extra = seg.extra
    else if (item.type === 1 /* LogLevel */ && seg.extra && typeof seg.extra === 'object')
      item.extra = { ...seg.extra }
    return item
  })
}

/**
 * Dispatch one decoded command. `send` writes one JSON-lines reply to stdout.
 * Async handlers (openFile/getLines) resolve later and send their reply via send.
 * Mirrors controller.cpp handleCmd: Unknown -> failedAck("cmd not support"); thrown
 * CoreError -> failedAck(why).
 */
export async function handleCommand(controller: Controller, msg: JsonMsg, send: (o: JsonOut) => void): Promise<void> {
  const cmd: string = msg.cmd
  if (!cmd) {
    send(failedAck(msg, 'cmd field not found in json'))
    return
  }
  if (cmd === 'reply') return // client->core replies are ignored (controller.cpp)

  try {
    switch (cmd) {
      case 'initRegister': {
        const uid: string = msg.uid
        const mydir = decodeJsonStr(msg.mydir)
        const r = controller.initRegister(uid, mydir)
        send({ ...ack(msg, ReplyState.Ok), rstate: r.rstate, left: r.left })
        return
      }
      case 'doRegister': {
        const orderId: string = msg.orderId // NOT base64-encoded
        const r = controller.doRegister(orderId)
        send({ ...ack(msg, ReplyState.Ok), ok: r.ok, info: r.info })
        return
      }
      case 'queryPromise': {
        if (msg.pid === undefined) {
          send(failedAck(msg, 'promise id not set'))
          return
        }
        const r = controller.queryPromise(msg.pid)
        send({ ...ack(msg, ReplyState.Ok), progress: r.progress })
        return
      }
      case 'cancelPromise': {
        if (msg.pid === undefined) {
          send(failedAck(msg, 'promise id not set'))
          return
        }
        controller.cancelPromise(msg.pid) // throws CoreError("promise not exist")
        send(ack(msg, ReplyState.Ok))
        return
      }
      case 'testSyntax': {
        const pattern = decodeJsonStr(msg.pattern)
        const lines: string[] = (msg.lines || []).map(decodeJsonStr)
        const caseSense: boolean = !!msg.caseSense
        const r = controller.testSyntax(pattern, lines, caseSense)
        send({ ...ack(msg, ReplyState.Ok), segs: r.segs })
        return
      }
      case 'setLineSegment': {
        const pattern = decodeJsonStr(msg.pattern)
        const caseSense: boolean = !!msg.caseSense
        const segs = parseSegments(msg.segs)
        controller.setLineSegment(pattern, caseSense, segs)
        send(ack(msg, ReplyState.Ok))
        return
      }
      case 'openFile': {
        // C++: decodePath(decodePath(decodeJsonStr(path))) — double decodePath on win32.
        const path = decodePath(decodePath(decodeJsonStr(msg.path)))
        const r = await controller.openFile(path)
        send({ ...ack(msg, ReplyState.Ok), logId: r.logId, range: r.range })
        return
      }
      case 'getRange': {
        const r = controller.getRange(msg.logId)
        send({ ...ack(msg, ReplyState.Ok), range: r })
        return
      }
      case 'getLines': {
        const from: number = msg.range.begin
        const to: number = msg.range.end
        const r = await controller.getLines(msg.logId, from, to)
        const lines = r.lines.map((l) => ({
          line: l.line,
          index: l.index,
          content: base64Encode(l.content),
          segs: l.segs,
        }))
        send({ ...ack(msg, ReplyState.Ok), lines })
        return
      }
      case 'closeLog': {
        controller.closeLog(msg.logId)
        send(ack(msg, ReplyState.Ok))
        return
      }
      case 'mapLine': {
        const lines = controller.mapLine(Number(msg.logId), Number(msg.index))
        send({ ...ack(msg, ReplyState.Ok), lines })
        return
      }
      case 'clearLog': {
        controller.clearLog()
        send(ack(msg, ReplyState.Ok))
        return
      }
      case 'syncLogs': {
        const ranges = await controller.syncLogs()
        send({ ...ack(msg, ReplyState.Ok), ranges })
        return
      }
      case 'exportLog': {
        const path = decodePath(decodeJsonStr(msg.path))
        await controller.exportLog(Number(msg.logId), path, Number(msg.from), Number(msg.to), !!msg.all)
        send(ack(msg, ReplyState.Ok))
        return
      }
      case 'openProcess': {
        const cmdline = decodeJsonStr(msg.process)
        const cache = Number(msg.cache) || 0
        const r = await controller.openProcess(cmdline, cache)
        send({ ...ack(msg, ReplyState.Ok), logId: r.logId, range: r.range })
        return
      }
      case 'openMultiFile': {
        const paths: string[] = (msg.files || []).map((f: string) => decodePath(decodeJsonStr(f)))
        const r = await controller.openMultiFile(paths)
        send({ ...ack(msg, ReplyState.Ok), logId: r.logId, range: r.range })
        return
      }
      case 'filter': {
        const pattern = Buffer.from(msg.pattern, 'base64')
        const r = await controller.filter(msg.logId, pattern, !!msg.regex, !!msg.caseSense, !!msg.reverse)
        send({ ...ack(msg, ReplyState.Ok), logId: r.logId, range: r.range })
        return
      }
      case 'search': {
        const pattern = Buffer.from(msg.pattern, 'base64')
        const r = await controller.search(
          msg.logId,
          Number(msg.fromLine),
          Number(msg.fromChar),
          Number(msg.toLine),
          !!msg.reverse,
          !!msg.regex,
          pattern,
          !!msg.caseSense
        )
        const reply: JsonOut = { ...ack(msg, ReplyState.Ok), found: r.found }
        if (r.found) {
          reply.index = r.index
          reply.offset = r.offset
          reply.len = r.len
        }
        send(reply)
        return
      }
      default:
        send(failedAck(msg, 'cmd not support'))
        return
    }
  } catch (e) {
    const why = e instanceof CoreError ? e.why : String(e)
    send(failedAck(msg, why))
  }
}

export { decodePath }
export type { LineSeg }
