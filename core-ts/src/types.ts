// Type definitions ported from C++ core: def.h, range.h, log.h, linesegment.h
// and matching the frontend contract in ipc/ipc.d.ts.

/** [begin, end] inclusive. Invalid/empty = { begin: 1, end: 0 }. */
export interface Range {
  begin: number
  end: number
}

export const INVALID_RANGE: Range = { begin: 1, end: 0 }

export function rangeValid(r: Range): boolean {
  return r.end >= r.begin
}

export function makeRange(begin: number, end: number): Range {
  return { begin, end }
}

/** Mirrors enum ReplyState in controller.h */
export enum ReplyState {
  Ok = 0,
  Fail = 1,
  Future = 2,
  Cancel = 3,
}

/** LogId (Json::UInt). INVALID_LOG_ID = 0; generator starts at 0, first root = 1. */
export type LogId = number
export const INVALID_LOG_ID = 0

/** Line segment within a line. Mirrors LineSeg in log.h. */
export interface LineSeg {
  offset: number
  length: number
}

/** A raw parsed command line from stdin: { cmd, id, ...args } */
export type JsonMsg = Record<string, any>

/** A reply message to be sent (written to stdout). */
export type JsonOut = Record<string, any>

/** SegType in linesegment.h */
export enum SegType {
  Date = 0,
  LogLevel = 1,
  Num = 2,
  Str = 3,
}

/** RegisterState (register.h). eTry=0, eTryEnd=1, eRegistered=2. */
export enum RegisterState {
  eTry = 0,
  eTryEnd = 1,
  eRegistered = 2,
}

/** 3 days, mirrors TRY_LIMIT in register.h */
export const TRY_LIMIT = 259200

/** Log attrs (log.h). */
export const LOG_ATTR_DYNAMIC_RANGE = 0x01
export const LOG_ATTR_MAY_DISCONNECT = 0x02
export const LOG_ATTR_CAN_CLEAR = 0x04
