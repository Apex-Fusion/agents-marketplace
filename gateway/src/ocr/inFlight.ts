/**
 * gateway/src/ocr/inFlight.ts — the order of the OCR requests of one wallet, and which of them runs now.
 *
 * An OCR request holds the wallet lock only for its transactions (Post, Accept). Before, it held that lock from its Post to its
 * answer, and the lock did two more things. This module keeps both:
 *
 *   - The OCR requests of one wallet run one after the other, in the order they came. `runOcrJob` has its own lock for that,
 *     with the queue bound and the errors of the wallet lock.
 *   - The sweeper did not settle the escrow of a request that still ran, because its transactions waited for the wallet lock.
 *     `ocrRunningSince` tells the sweeper which escrows to leave to the request.
 *
 * The state is in memory. A request does not outlive the process, and after a restart the sweeper settles its escrow.
 */

import type { GatewayDeps } from "../deps.js";
import { Mutex } from "../sdk/registry.js";

interface WalletOcrState {
  lock: Mutex;
  /** Date.now() at the start of the request that runs now; null when none runs. */
  runningSince: number | null;
}

/** For each gateway (its store), the state of each wallet that sent an OCR request. One small entry for each such wallet. */
const states = new WeakMap<GatewayDeps["store"], Map<string, WalletOcrState>>();

function stateOf(deps: GatewayDeps, walletPkh: string): WalletOcrState {
  let wallets = states.get(deps.store);
  if (wallets === undefined) {
    wallets = new Map();
    states.set(deps.store, wallets);
  }
  let state = wallets.get(walletPkh);
  if (state === undefined) {
    state = { lock: new Mutex(), runningSince: null };
    wallets.set(walletPkh, state);
  }
  return state;
}

/**
 * Runs `job` when the earlier OCR requests of the wallet have ended. `timeoutMs` ends the wait of the caller, not the job, as
 * the wallet lock does: a job that posted an escrow goes on to settle it.
 */
export function runOcrJob<T>(deps: GatewayDeps, walletPkh: string, job: () => Promise<T>, timeoutMs: number): Promise<T> {
  const state = stateOf(deps, walletPkh);
  return state.lock.run(async () => {
    state.runningSince = Date.now();
    try {
      return await job();
    } finally {
      state.runningSince = null;
    }
  }, "ocr", timeoutMs);
}

/**
 * Date.now() at the start of the OCR request of the wallet that runs now, or undefined when none runs.
 *
 * The escrow of that request has `posted_at` at or after this time: a live Post takes `posted_at` from the clock of this process,
 * after the request started. The sweeper leaves every escrow of the wallet from that time on to the request.
 */
export function ocrRunningSince(deps: GatewayDeps, walletPkh: string): number | undefined {
  return states.get(deps.store)?.get(walletPkh)?.runningSince ?? undefined;
}
