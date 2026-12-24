/**
 * gateway/src/sweeper.ts — state-aware custody safety net.
 *
 * Per key, classifies on-chain escrows and recovers stranded funds:
 *   Open|Claimed past the deliver_by deadline → Reclaim (returns funds + bond).
 *   Submitted (verified, in accept-window)    → retry Accept (settle + refund).
 *   Submitted past the accept-window          → leave for supplier Release (log).
 *
 * reclaim only works on Open/Claimed; Accept only on Submitted — so we branch by
 * state and never blind-reclaim a Submitted escrow. The on-chain validator is
 * the source of truth for deadlines, so premature/late attempts simply fail and
 * are caught here; the age thresholds just avoid racing in-flight requests.
 *
 * Chat sessions get special handling:
 *   - Their deliver_by is ~30 min (vs ~10 min one-shot), so rows belonging to
 *     an OPEN session use CHAT_RECLAIM_AFTER_MS — otherwise every open session
 *     older than 11 min would trigger a doomed Reclaim attempt per sweep while
 *     holding the key's mutex.
 *   - When a session's escrow reaches a terminal state (Accepted here, spent
 *     elsewhere, or Reclaimed), the session row is closed, its in-memory state
 *     dropped, and a usage row recorded — abandoned demo sessions (nobody calls
 *     /close) settle and get billed through this path.
 *
 * Escrow↔session lineage: a session stores the ref of its ORIGINAL Open output.
 * The indexer's lineage of that ref names the output that holds the escrow now,
 * or the transaction that ended the escrow.
 *
 * The sweep asks the indexer only for the escrows that are still on chain. The
 * in-process `settledRefs` memory leaves a ref alone for some minutes after this
 * process settled it, until the indexer has followed the spend. A ref that the
 * indexer still lists then is handled again: a rollback can undo a settle.
 *
 * Ticket mode (config.chatSettleMode === "ticket"): session escrows are never
 * Claimed — they sit Open until reclaimed here after deliver_by. Reclaiming
 * an Open ticket does NOT close a still-open session row: nothing re-checks
 * the escrow after /v1/chat/start, so the typed conversation state lives on,
 * bounded by the idle janitor.
 *
 * Both escrow layouts (Part 2 §9.6 drain): legacy escrows keep Accept and
 * Reclaim until none is left, and the builders take the layout from the
 * datum. A new escrow with `refund` set needs no buyer signature for Reclaim;
 * the key's own wallet still submits it. New escrows (row.layout "identity")
 * also get RefundRevoked (Part 2 §6.1) when the agent's own record allows it:
 * an Open or Claimed escrow goes back before deliver_by when the agent is
 * Revoked or Retired, and a Submitted escrow goes back instead of the Accept
 * when the agent is Revoked with invalid_from ≤ submitted_at. A refund counts
 * as a reclaim for the session row. One sweep reads the identity address once
 * at most (onchain/records.ts).
 *
 * Receipt check before the Accept (Part 2 §6.3, onchain/receipts.ts): the
 * receipt that the gateway keeps for a Submitted escrow must name the
 * escrow's agent, as the buyer SDK requires. The sweeper does not Accept an
 * escrow whose kept receipt fails the check (the session is recorded as
 * failed), nor a new escrow without a kept receipt; the supplier then settles
 * it with Release after the acceptance window. For an invalidated session the
 * sweeper first asks the supplier for the end result, which carries the
 * receipt.
 */

import { randomUUID } from "crypto";
import type { OutputReference } from "@marketplace/shared/chain";
import { decodeAnyEscrowDatum } from "@marketplace/shared/cbor";
import type { RecordLookup } from "@marketplace/shared/tx";
import type { GatewayDeps } from "./deps.js";
import type { SessionRow } from "./db/store.js";
import type { KeyContext } from "./sdk/registry.js";
import {
  fetchUnspentEscrows, fetchEscrowLineage, isRefundTerminal, acceptAndConfirm, reclaimAndConfirm, refundRevokedAndConfirm,
  type EscrowLineage, type EscrowRow,
} from "./onchain/settle.js";
import { chainRecordLookup, refundRevokedApplies } from "./onchain/records.js";
import { parseRef } from "./routing/selectSupplier.js";
import { dropSessionState } from "./openai/transcripts.js";
import { requestSupplierEnd, sweepIdleDemoSessions } from "./openai/demoChat.js";
import { CAPABILITY as CHAT_CAPABILITY } from "./openai/sessions.js";
import { recoverOneShotJobs } from "./oneShotJobs.js";
import { acceptRefusal, RECEIPT_RETENTION_MS } from "./onchain/receipts.js";
import { TxConstructionError } from "@marketplace/shared/tx";
import { isUnreadable, noteUnreadable } from "./onchain/unreadable.js";

// Don't touch escrows newer than this — an in-flight request is settling them.
const MIN_AGE_MS = 90_000;
// Reclaim Open/Claimed escrows older than this (past deliver_by ~10m + buffer).
const RECLAIM_AFTER_MS = 11 * 60 * 1000;
// Chat-session escrows: deliver_by ≈ posted_at + 30 min, so wait longer.
const CHAT_RECLAIM_AFTER_MS = 35 * 60 * 1000;
// Reclaim only fires once the validator allows it (validity lower bound >=
// deliver_by); attempting earlier is a guaranteed-doomed tx build.
const DELIVER_BY_BUFFER_MS = 60_000;

/** When this process settled (Accepted/Reclaimed) a ref, refused its Accept or
 * found it spent. runSweepOnce skips the ref for SETTLED_HOLD_MS. */
const settledRefs = new Map<string, number>();
const SETTLED_HOLD_MS = 3 * 60 * 1000;
/** Submitted new escrows without a kept receipt that this process has logged once. Bounded FIFO. */
const unheldRefs = new Set<string>();
const UNHELD_REFS_MAX = 5_000;

function rememberUnheld(ref: string): void {
  unheldRefs.add(ref);
  if (unheldRefs.size > UNHELD_REFS_MAX) {
    const first = unheldRefs.values().next().value;
    if (first !== undefined) unheldRefs.delete(first);
  }
}

function markSettled(ref: string): void {
  settledRefs.set(ref, Date.now());
}

function log(msg: string): void {
  // eslint-disable-next-line no-console
  console.log(`[gateway:sweeper] ${msg}`);
}


function closeSessionRow(
  deps: GatewayDeps,
  session: SessionRow,
  outcome: { status: "completed" | "reclaimed" | "failed"; costLovelace: string | null; failureReason?: string },
): void {
  // Re-read: an in-flight close (route handler or demo executor) may have won.
  const current = deps.store.getSession(session.id);
  if (!current || (current.state !== "open" && current.state !== "invalid")) return;
  deps.store.setSessionState(session.id, "closed", Date.now());
  dropSessionState(session.id);
  deps.store.insertUsage({
    id: randomUUID(),
    key_id: session.key_id,
    created_at: Date.now(),
    kind: "chat_session",
    model: session.model,
    capability_id: CHAT_CAPABILITY,
    supplier_pkh: session.supplier_pkh,
    escrow_ref: session.escrow_ref,
    cost_lovelace: outcome.costLovelace,
    prompt_tokens: 0,
    completion_tokens: 0,
    status: outcome.status,
    failure_reason: outcome.failureReason ?? null,
  });
  log(`closed abandoned session ${session.id} (${outcome.status})`);
}

/** A live ticket session goes on after its escrow went back to the buyer — by
 * design. Only the idle janitor / close paths end it. */
function outlivesRefund(deps: GatewayDeps, row: EscrowRow, session: SessionRow): boolean {
  return deps.config.chatSettleMode === "ticket" && row.state === "Open" && session.state === "open";
}

/** The escrow went back to the buyer (Reclaim or RefundRevoked): the session
 * never settled, so it records no cost. */
function closeRefundedSession(deps: GatewayDeps, row: EscrowRow, session: SessionRow): void {
  if (outlivesRefund(deps, row, session)) {
    log(`ticket mode: escrow returned to the buyer, session ${session.id} stays open`);
  } else {
    closeSessionRow(deps, session, { status: "reclaimed", costLovelace: null });
  }
}

/** The ref of the output that holds the session's escrow now. null when the
 * escrow ended elsewhere, which closes the session, and when the indexer gives
 * no lineage, which leaves the session to the next sweep. */
async function currentEscrowRef(deps: GatewayDeps, session: SessionRow): Promise<string | null> {
  let lineage: EscrowLineage | null;
  try {
    lineage = await fetchEscrowLineage(deps.config.indexerUrl, session.escrow_ref, deps.fetchFn);
  } catch (err) {
    log(`no escrow lineage for session ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const last = lineage?.rows.at(-1);
  if (!lineage || !last) return null;
  if (lineage.terminal === null) return last.utxo_ref;
  if (!isRefundTerminal(lineage.terminal.type)) {
    closeSessionRow(deps, session, { status: "completed", costLovelace: session.price_lovelace });
  } else if (!outlivesRefund(deps, last, session)) {
    closeSessionRow(deps, session, { status: "reclaimed", costLovelace: null });
  }
  return null;
}

/** RefundRevoked for the live new escrow `datumHex` when its agent's record
 * allows it. True when the refund ran; false for a legacy escrow. */
async function refundIfRevoked(
  ctx: KeyContext,
  settle: SweepSettleFns,
  ref: OutputReference,
  datumHex: string,
  lookupRecord: RecordLookup,
): Promise<boolean> {
  const escrow = decodeAnyEscrowDatum(datumHex);
  if (escrow.layout !== "identity" || !(await refundRevokedApplies(escrow.datum, lookupRecord))) return false;
  await ctx.mutex.run(
    () => settle.refundRevoked(ctx.chain, ctx.walletKey, ref, lookupRecord),
    "sweep-refund-revoked",
    0,
  );
  return true;
}

/** Chain-settle functions, injectable for tests. */
export interface SweepSettleFns {
  accept: typeof acceptAndConfirm;
  reclaim: typeof reclaimAndConfirm;
  refundRevoked: typeof refundRevokedAndConfirm;
}

export async function runSweepOnce(
  deps: GatewayDeps,
  settle: SweepSettleFns = {
    accept: acceptAndConfirm,
    reclaim: reclaimAndConfirm,
    refundRevoked: refundRevokedAndConfirm,
  },
): Promise<void> {
  const lookupRecord = chainRecordLookup(deps.chain, deps.config.networkId);
  const protection = await recoverOneShotJobs(deps, lookupRecord);
  // Idle demo sessions first: closing them makes the supplier Submit, so this
  // sweep (or the next) can Accept the escrow right after.
  await sweepIdleDemoSessions(deps).catch((err) =>
    log(`demo idle janitor: ${err instanceof Error ? err.message : String(err)}`),
  );

  const now = Date.now();
  deps.store.deleteExpiredResponses(now);
  deps.store.deleteEscrowReceiptsBefore(now - RECEIPT_RETENTION_MS);
  for (const [ref, at] of settledRefs) if (now - at >= SETTLED_HOLD_MS) settledRefs.delete(ref);
  for (const keyRow of deps.store.listKeys()) {
    if (protection.protectedKeys.has(keyRow.id)) continue;
    let rows: EscrowRow[];
    try {
      rows = await fetchUnspentEscrows(deps.config.indexerUrl, keyRow.wallet_pkh, deps.fetchFn);
    } catch (err) {
      log(`indexer error for ${keyRow.key_prefix}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const sessionByRef = new Map<string, SessionRow>();
    for (const session of deps.store.listRecoverableSessionsByKey(keyRow.id)) {
      const current = await currentEscrowRef(deps, session);
      if (current !== null) sessionByRef.set(current, session);
    }

    const ctx = deps.registry.getContext(keyRow);
    for (const row of rows) {
      const ref = parseRef(row.utxo_ref);
      if (!ref) continue;
      if (settledRefs.has(row.utxo_ref)) continue;
      if (isUnreadable(row.utxo_ref)) continue;
      if (protection.protectedRefs.has(row.utxo_ref)) continue;
      const ageMs = now - (row.posted_at ?? 0);
      if (ageMs < MIN_AGE_MS) continue;
      const chatSession = sessionByRef.get(row.utxo_ref);

      try {
        if (row.state === "Submitted") {
          const live = await ctx.chain.queryUtxo(ref);
          if (live === null) {
            // Already spent by an in-flight request, an earlier sweep, or supplier Release.
            markSettled(row.utxo_ref);
            if (chatSession) {
              closeSessionRow(deps, chatSession, { status: "completed", costLovelace: chatSession.price_lovelace });
            }
            continue;
          }
          if (!live.datumHex) {
            noteUnreadable(row.utxo_ref, "sweeper");
            continue;
          }
          if (await refundIfRevoked(ctx, settle, ref, live.datumHex, lookupRecord)) {
            log(`refunded Submitted escrow ${row.utxo_ref}: its agent is revoked`);
            markSettled(row.utxo_ref);
            if (chatSession) closeRefundedSession(deps, row, chatSession);
            continue;
          }
          // The receipt check before the Accept (Part 2 §6.3).
          const escrow = decodeAnyEscrowDatum(live.datumHex);
          let refusal = acceptRefusal(deps.store, escrow);
          if (refusal === "receipt_not_held" && chatSession?.state === "invalid") {
            // The gateway stopped this session; the supplier keeps its end result and receipt.
            await requestSupplierEnd(deps, chatSession);
            refusal = acceptRefusal(deps.store, escrow);
          }
          if (refusal === "receipt_not_held") {
            if (!unheldRefs.has(row.utxo_ref)) {
              rememberUnheld(row.utxo_ref);
              log(`no Accept for Submitted escrow ${row.utxo_ref}: the gateway keeps no receipt to check its agent`);
            }
            continue;
          }
          if (refusal !== null) {
            log(`refused the Accept of Submitted escrow ${row.utxo_ref}: ${refusal}`);
            markSettled(row.utxo_ref);
            if (chatSession) closeSessionRow(deps, chatSession, { status: "failed", costLovelace: null, failureReason: refusal });
            continue;
          }
          try {
            await ctx.mutex.run(() => settle.accept(ctx.chain, ctx.walletKey, ref), "sweep-accept", 0);
            log(`accepted stranded Submitted escrow ${row.utxo_ref}`);
            markSettled(row.utxo_ref);
            if (chatSession) {
              closeSessionRow(deps, chatSession, { status: "completed", costLovelace: chatSession.price_lovelace });
            }
          } catch (err) {
            // Accept fails routinely when the UTxO is already spent (settled
            // by an in-flight request, an earlier sweep, or supplier Release).
            // For session lineages, confirm the spend on-chain before closing
            // the row — an Accept that failed for another reason (timeout)
            // must leave the session open for the next sweep.
            if ((await deps.chain.queryUtxo(ref)) === null) {
              markSettled(row.utxo_ref);
              if (chatSession) {
                closeSessionRow(deps, chatSession, { status: "completed", costLovelace: chatSession.price_lovelace });
              }
            } else if (!chatSession) {
              // Preserve the historical quiet-skip for one-shot escrows.
              void err;
            }
          }
        } else if (row.state === "Open" || row.state === "Claimed") {
          const reclaimAfterMs = chatSession ? CHAT_RECLAIM_AFTER_MS : RECLAIM_AFTER_MS;
          // The validator only allows Reclaim at/after deliver_by — skip
          // attempts that cannot succeed yet (early-closed ticket sessions).
          const pastDeliverBy =
            typeof row.deliver_by === "number" ? now > row.deliver_by + DELIVER_BY_BUFFER_MS : true;
          if (ageMs > reclaimAfterMs && pastDeliverBy) {
            await ctx.mutex.run(() => settle.reclaim(ctx.chain, ctx.walletKey, ref), "sweep-reclaim", 0);
            log(`reclaimed stranded ${row.state} escrow ${row.utxo_ref}`);
            markSettled(row.utxo_ref);
            if (chatSession) closeRefundedSession(deps, row, chatSession);
          } else if (row.layout === "identity") {
            // Before deliver_by only RefundRevoked returns a new escrow, and
            // only when its agent is revoked or retired.
            const live = await ctx.chain.queryUtxo(ref);
            if (live !== null && !live.datumHex) {
              noteUnreadable(row.utxo_ref, "sweeper");
            } else if (live?.datumHex && await refundIfRevoked(ctx, settle, ref, live.datumHex, lookupRecord)) {
              log(`refunded ${row.state} escrow ${row.utxo_ref}: its agent is revoked or retired`);
              markSettled(row.utxo_ref);
              if (chatSession) closeRefundedSession(deps, row, chatSession);
            }
          }
        }
      } catch (err) {
        // A reclaim of an escrow whose datum the client withheld fails in the builder: skip the row from now on, and say so one time.
        if (err instanceof TxConstructionError && err.reason === "escrow datum missing") noteUnreadable(row.utxo_ref, "sweeper");
        // Otherwise expected when the validator rejects (wrong window/state) or the UTxO
        // was already spent by an in-flight request; skip quietly.
      }
    }
  }
}

/** Start the periodic sweeper. Returns a stop() function. */
export function startSweeper(deps: GatewayDeps): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await runSweepOnce(deps);
    } catch (err) {
      log(`sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };
  const handle = setInterval(() => void tick(), deps.config.sweeperIntervalMs);
  void tick();
  return () => clearInterval(handle);
}
