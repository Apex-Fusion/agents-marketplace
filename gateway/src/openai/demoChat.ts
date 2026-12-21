import { randomUUID } from "crypto";
import { receiptAgentProblem } from "@marketplace/buyer/sdk";
import type {
  ResponseItem,
  ResponseObject,
  ResponseRequest,
  ResponseStreamEvent,
} from "@marketplace/shared/responses";
import type { GatewayDeps } from "../deps.js";
import type { ApiKeyRow, SessionRow, StoredResponseRow } from "../db/store.js";
import type { KeyContext } from "../sdk/registry.js";
import { getSessionLock, dropSessionState } from "./transcripts.js";
import { CAPABILITY, SessionGoneError, openSessionCore, selectSessionCandidates, streamSupplierTurn } from "./sessions.js";
import type { ParsedResponseRequest } from "./validate.js";
import { publicResponse, publicStreamEvent } from "./shapes.js";
import { completeStoredResponse } from "./responseStore.js";
import { GatewayError } from "./errors.js";
import { keepReceipt } from "../onchain/receipts.js";

/** The longest end answer that the gateway reads; a receipt answer is far below 1 KiB. */
const MAX_END_ANSWER_CHARS = 65_536;

/** A refused receipt (`failureReason`) records the session as failed, at no cost, as the buyer SDK records a refusal. */
function recordSessionCost(deps: GatewayDeps, session: SessionRow, failureReason: string | null): void {
  const cost = deps.config.chatSettleMode === "ticket" ? "0" : session.price_lovelace;
  deps.store.insertUsage({
    id: randomUUID(), key_id: session.key_id, created_at: Date.now(), kind: "chat_session",
    model: session.model, capability_id: CAPABILITY, supplier_pkh: session.supplier_pkh,
    escrow_ref: session.escrow_ref,
    cost_lovelace: failureReason === null ? cost : null,
    prompt_tokens: 0, completion_tokens: 0,
    status: failureReason === null ? "completed" : "failed", failure_reason: failureReason,
  });
}

function markSessionGone(deps: GatewayDeps, session: SessionRow, failureReason: string | null): void {
  const current = deps.store.getSession(session.id);
  if (!current || current.state !== "open") return;
  deps.store.setSessionState(session.id, "closed", Date.now());
  dropSessionState(session.id);
  recordSessionCost(deps, session, failureReason);
}

/**
 * Asks the supplier to end the session (POST /v1/chat/end; the supplier
 * answers the same result again for an ended session). A full-mode answer
 * carries the receipt that Submit committed. The gateway keeps it for the
 * sweeper's Accept check (onchain/receipts.ts) and checks its agent fields
 * against the session's escrow (Part 2 §6.3), as the buyer SDK's endChat
 * does. Returns the failed check ("agent_did_mismatch" or
 * "malformed_receipt"), or null.
 */
export async function requestSupplierEnd(deps: GatewayDeps, session: SessionRow): Promise<string | null> {
  let answer: unknown;
  try {
    const response = await deps.fetchFn(`${session.supplier_base_url.replace(/\/+$/, "")}/v1/chat/end`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Escrow-Ref": session.escrow_ref },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await response.text().catch(() => "");
    if (!response.ok || text.length > MAX_END_ANSWER_CHARS) return null;
    answer = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof answer !== "object" || answer === null || !("status" in answer) || answer.status !== "submitted" ||
      !("receipt" in answer) || !("receipt_signature" in answer)) return null;
  const { receipt, receipt_signature: signature } = answer;
  if (typeof receipt !== "object" || receipt === null ||
      keepReceipt(deps.store, session.key_id, session.escrow_ref, receipt, signature) === null) return null;
  const problem = receiptAgentProblem(receipt, session.agent_id);
  if (problem !== null) console.warn(`[gateway:demo] session ${session.id}: supplier receipt refused (${problem})`);
  return problem;
}

async function closeDemoSession(
  deps: GatewayDeps,
  sessionId: string,
  opts: { reason: "evicted" | "idle"; idleCutoffMs?: number; nowMs?: number },
): Promise<string | null> {
  return getSessionLock(sessionId).run(async () => {
    const session = deps.store.getSession(sessionId);
    if (!session || session.state !== "open" || session.managed_demo !== 1) return null;
    if (opts.idleCutoffMs !== undefined &&
        (opts.nowMs ?? Date.now()) - session.last_used_at < opts.idleCutoffMs) return null;
    markSessionGone(deps, session, await requestSupplierEnd(deps, session));
    console.log(`[gateway:demo] closed session ${sessionId} (${opts.reason})`);
    return session.supplier_pkh;
  });
}

export async function sweepIdleDemoSessions(deps: GatewayDeps, nowMs = Date.now()): Promise<void> {
  for (const session of deps.store.listOpenSessions()) {
    if (session.managed_demo !== 1 || nowMs - session.last_used_at < deps.config.demoSessionIdleMs) continue;
    try {
      await closeDemoSession(deps, session.id, {
        reason: "idle", idleCutoffMs: deps.config.demoSessionIdleMs, nowMs,
      });
    } catch (error) {
      console.error(`[gateway:demo] idle close of ${session.id} failed:`, error instanceof Error ? error.message : error);
    }
  }
}

const MAX_EVICTIONS = 2;

function pickLru(deps: GatewayDeps, keyId: string, model: string, excluded: ReadonlySet<string>): SessionRow | undefined {
  return deps.store.listOpenSessionsByKey(keyId)
    .filter((session) => session.managed_demo === 1 && session.model === model && !excluded.has(session.id))
    .sort((left, right) => left.last_used_at - right.last_used_at)[0];
}

async function openSessionWithEviction(
  deps: GatewayDeps,
  keyRow: ApiKeyRow,
  ctx: KeyContext,
  parsed: ParsedResponseRequest,
  request: ResponseRequest,
  onCommit: () => void,
): Promise<SessionRow> {
  const freedPkhs = new Set<string>();
  const evicted = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    try {
      // A full wallet queue refuses the request before any lookup, as run() did when the lookup was inside the lock.
      ctx.mutex.assertNotFull();
      // The lookup reads the indexer and the suppliers, not the wallet: it runs before the wallet lock.
      const candidates = await selectSessionCandidates(deps, parsed.model, {
        ignoreStatusFor: freedPkhs.size > 0 ? freedPkhs : undefined,
        supplierPkh: parsed.supplierPkh,
        responseRequest: request,
      });
      return await ctx.mutex.run(() => openSessionCore(deps, keyRow, ctx, parsed.model, candidates, {
        onPreflightOk: onCommit,
        managedDemo: true,
      }));
    } catch (error) {
      const unavailable = error instanceof GatewayError &&
        (error.code === "model_not_found" ||
          error.code === "overloaded" ||
          error.code === "suppliers_unavailable");
      if (!unavailable || attempt >= MAX_EVICTIONS) throw error;
      const victim = pickLru(deps, keyRow.id, parsed.model, evicted);
      if (!victim) throw error;
      evicted.add(victim.id);
      const freed = await closeDemoSession(deps, victim.id, { reason: "evicted" });
      if (!freed) throw error;
      freedPkhs.add(freed);
    }
  }
}

interface DemoRunArgs {
  deps: GatewayDeps;
  keyRow: ApiKeyRow;
  ctx: KeyContext;
  parsed: ParsedResponseRequest;
  request: ResponseRequest;
  responseId: string;
  createdAt: number;
  history: ResponseItem[];
  parent?: StoredResponseRow;
  onCommit: () => void;
  onStreamEvent?: (event: ResponseStreamEvent) => void;
}

export async function runDemoResponse(args: DemoRunArgs): Promise<ResponseObject> {
  const {
    deps, keyRow, ctx, parsed, request, responseId, createdAt,
    history, parent, onCommit, onStreamEvent,
  } = args;
  const publicEvent = (event: ResponseStreamEvent): ResponseStreamEvent =>
    publicStreamEvent(event, {
      id: responseId,
      model: parsed.model,
      previousResponseId: parsed.previousResponseId,
      createdAt,
      metadata: parsed.metadata,
    });
  const relaySupplierEvent = onStreamEvent
    ? (event: ResponseStreamEvent): void => {
      if (event.type === "error" ||
          event.type === "response.completed" ||
          event.type === "response.incomplete" ||
          event.type === "response.failed") return;
      onStreamEvent(publicEvent(event));
    }
    : undefined;
  const finish = (session: SessionRow, result: ResponseObject): ResponseObject => {
    const response = publicResponse({
      id: responseId,
      model: parsed.model,
      result,
      previousResponseId: parsed.previousResponseId,
      createdAt,
      metadata: parsed.metadata,
    });
    if (parsed.store) {
      completeStoredResponse(deps, {
        id: responseId,
        keyId: keyRow.id,
        sessionId: session.id,
        response,
      });
    } else {
      deps.store.setSessionHead(session.id, null);
    }
    if (onStreamEvent) {
      const terminal = response.status === "incomplete"
        ? "response.incomplete"
        : response.status === "failed" ? "response.failed" : "response.completed";
      onStreamEvent({ type: terminal, response });
    }
    return response;
  };

  if (parent?.session_id) {
    const session = deps.store.getSession(parent.session_id);
    if (session && session.state === "open" && session.key_id === keyRow.id &&
        session.model === parsed.model && session.head_response_id === parent.id &&
        (parsed.supplierPkh === undefined || session.supplier_pkh === parsed.supplierPkh)) {
      const outcome = await getSessionLock(session.id).run(async () => {
        const current = deps.store.getSession(session.id);
        if (!current || current.state !== "open" || current.head_response_id !== parent.id ||
            (parsed.supplierPkh !== undefined && current.supplier_pkh !== parsed.supplierPkh)) return undefined;
        onCommit();
        try {
          const capped = request.max_output_tokens === undefined || session.max_output_tokens <= 0 ? request : {
            ...request,
            max_output_tokens: Math.min(request.max_output_tokens, session.max_output_tokens),
          };
          const turn = await streamSupplierTurn(deps, session, capped, relaySupplierEvent);
          return finish(session, turn.response);
        } catch (error) {
          if (error instanceof SessionGoneError) {
            // An ended supplier session still answers its end result: keep its receipt.
            markSessionGone(deps, session, await requestSupplierEnd(deps, session));
            return undefined;
          }
          throw error;
        }
      });
      if (outcome) return outcome;
    }
  }

  const replay: ResponseRequest = { ...request, input: [...history, ...request.input] };
  const session = await openSessionWithEviction(deps, keyRow, ctx, parsed, replay, onCommit);
  return getSessionLock(session.id).run(async () => {
    const capped = replay.max_output_tokens === undefined || session.max_output_tokens <= 0 ? replay : {
      ...replay,
      max_output_tokens: Math.min(replay.max_output_tokens, session.max_output_tokens),
    };
    try {
      const turn = await streamSupplierTurn(deps, session, capped, relaySupplierEvent);
      return finish(session, turn.response);
    } catch (error) {
      if (error instanceof SessionGoneError) markSessionGone(deps, session, await requestSupplierEnd(deps, session));
      throw error;
    }
  });
}
