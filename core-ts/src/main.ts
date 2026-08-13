// Standalone spawn-mode entry for the TS core.
// Reads newline-delimited JSON from stdin, dispatches via the bridge, writes
// JSON-lines replies to stdout. The Electron app does NOT use this — it calls
// Controller handlers in-process (see electron/ipc/platform.ts). This entry
// exists for the core smoke test (core-ts/test/smoke.mjs) and for debugging
// the core in isolation: `node core-ts/dist/main.js`.

import * as readline from 'readline'
import { Controller } from './controller'
import { handleCommand } from './ipc-bridge'
import type { JsonMsg, JsonOut } from './types'

const controller = new Controller()

const rl = readline.createInterface({ input: process.stdin, terminal: false })

function send(o: JsonOut): void {
  process.stdout.write(JSON.stringify(o) + '\n')
}

rl.on('line', (line: string) => {
  if (line.length === 0) return
  let msg: JsonMsg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  // Fire-and-forget: async handlers (openFile/getLines) resolve later and send
  // their reply via `send`; replies are correlated by id, so ordering is fine.
  handleCommand(controller, msg, send).catch((e) => {
    try {
      send({ cmd: 'reply', origin: msg.cmd, id: msg.id, state: 1, why: String(e) })
    } catch {
      /* give up */
    }
  })
})

// Server-push poll: every 50ms check the root log's activated attrs and emit
// rangeChanged/disconnected (file tailing / process exit).
setInterval(() => {
  const root = controller.rootLog
  if (!root) return
  const { rangeChanged, disconnected } = controller.consumeAttrs()
  if (rangeChanged) {
    send({ cmd: 'rangeChanged', id: controller.nextId(), logId: 1 })
  }
  if (disconnected) {
    send({ cmd: 'disconnected', id: controller.nextId(), logId: 1 })
  }
}, 50)

rl.on('close', () => {
  process.exit(0)
})
