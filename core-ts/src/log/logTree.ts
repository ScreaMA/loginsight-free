// LogTree — TS port of logtree.cpp/h. Holds a root ILog + child SubLogs; supports
// mapLine (root line -> every log's sub-index) and travel (visit all nodes).

import { ILog } from './model'
import { LogId, INVALID_LOG_ID, Range } from '../types'

interface Node {
  id: LogId
  log: ILog
  parentId: LogId
  children: LogId[]
}

export class LogTree {
  private nodes = new Map<LogId, Node>()
  private idGen = 0
  private rootId: LogId = INVALID_LOG_ID

  setRoot(log: ILog): LogId {
    // C++ generator starts at 0, first root = 1.
    const id = ++this.idGen
    this.nodes.set(id, { id, log, parentId: INVALID_LOG_ID, children: [] })
    this.rootId = id
    return id
  }

  addLog(parent: ILog, subLog: ILog): LogId {
    const id = ++this.idGen
    const parentNode = this.findNode(parent)
    this.nodes.set(id, { id, log: subLog, parentId: parentNode ? parentNode.id : INVALID_LOG_ID, children: [] })
    if (parentNode) parentNode.children.push(id)
    return id
  }

  getLog(id: LogId): ILog | null {
    return this.nodes.get(id)?.log ?? null
  }

  delLog(id: LogId): void {
    const node = this.nodes.get(id)
    if (!node) return
    // detach from parent
    const parent = this.nodes.get(node.parentId)
    if (parent) parent.children = parent.children.filter((c) => c !== id)
    // remove subtree
    const stack = [id]
    while (stack.length) {
      const cur = stack.pop()!
      const n = this.nodes.get(cur)
      if (n) {
        stack.push(...n.children)
        this.nodes.delete(cur)
      }
    }
    if (this.rootId === id) this.rootId = INVALID_LOG_ID
  }

  root(): ILog | null {
    return this.rootId !== INVALID_LOG_ID ? this.nodes.get(this.rootId)?.log ?? null : null
  }

  /** The root node's id (for dispose/cleanup). INVALID_LOG_ID if no root. */
  getRootId(): LogId {
    return this.rootId
  }

  /** For each log in the tree, map srcIndex -> that log's own index; collect {logId, index}. */
  mapLine(srcIndex: number): { logId: LogId; index: number }[] {
    const out: { logId: LogId; index: number }[] = []
    this.travel((n) => {
      const idx = n.log.fromSource(srcIndex)
      if (idx >= 0) out.push({ logId: n.id, index: idx })
      return false
    })
    return out
  }

  /** Pre-order traversal. visitor returns true to stop. */
  travel(visitor: (n: Node) => boolean): void {
    if (this.rootId === INVALID_LOG_ID) return
    const stack = [this.rootId]
    while (stack.length) {
      const id = stack.pop()!
      const n = this.nodes.get(id)
      if (!n) continue
      if (visitor(n)) return
      // push children in reverse so they're visited in order
      for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i])
    }
  }

  private findNode(log: ILog): Node | null {
    for (const n of this.nodes.values()) if (n.log === log) return n
    return null
  }
}

export type { Range }
export { INVALID_LOG_ID }
