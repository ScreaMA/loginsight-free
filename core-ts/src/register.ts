// Ported from register.cpp (free-version patch): always eRegistered.
// initRegister reply: { rstate: eRegistered, left: TRY_LIMIT }.

import { RegisterState, TRY_LIMIT } from './types'

export class Register {
  private state: RegisterState = RegisterState.eTry
  private leftSeconds = 0

  /** Mirrors Register::init — free build: skip trial countdown + license check. */
  init(_mydir: string, _uniqueId: string): void {
    this.state = RegisterState.eRegistered
    this.leftSeconds = TRY_LIMIT
  }

  getState(): RegisterState {
    return this.state
  }

  getLeftSeconds(): number {
    return this.leftSeconds
  }

  /** Mirrors Register::doRegister — free build: no-op success. */
  doRegister(_orderId: string): { ok: boolean; info: string } {
    return { ok: true, info: '' }
  }
}
