/**
 * gateway/src/routing/selectSupplier.ts — capability + model routing.
 *
 * Queries the indexer for suppliers advertising the requested model under the
 * required capability. Per the design: match by capability + model, pick an
 * AVAILABLE supplier (status free|unknown), NOT the cheapest. We return all
 * eligible candidates so the caller can fall back to the next one when the
 * chosen supplier turns out to be busy/offline at escrow-post time.
 *
 * `status==="unknown"` is treated as eligible: the indexer poller (~20s) leaves
 * freshly-advertised suppliers as "unknown" until first polled, and excluding
 * them would create artificial availability gaps.
 *
 * Identity registry (Part 2 §6.4, §6.5, §9.6): a row's `agent_id` is 64
 * lowercase hex for a new advert and null (or absent) for a legacy advert.
 * The gateway never routes an advert whose price + buyer bond + supplier bond
 * exceed 10,000 AP3X (F-29): such an escrow cannot be claimed. After the
 * escrow switch it routes only new adverts. The indexer lists only adverts
 * that pass the listing rule, so a routed new advert is a listed one.
 */

import type { OutputReference } from "@marketplace/shared/chain";
import { MAX_ESCROW_LOVELACE } from "@marketplace/shared/identity";
import { GatewayError } from "../openai/errors.js";

/** Subset of the indexer's SupplierView we depend on. */
interface SupplierView {
  utxo_ref: string;
  supplier_pkh: string;
  capability_id: string;
  model: string;
  max_output_tokens: number;
  max_processing_ms: number;
  price_lovelace: string;
  supplier_bond_lovelace: string;
  buyer_bond_lovelace: string;
  endpoint_url: string;
  advert_status: string;
  status: string;
  /** Absent from an indexer without identity support: a legacy advert. */
  agent_id?: string | null;
}

export interface SupplierCandidate {
  advertRef: OutputReference;
  utxoRef: string;
  supplierPkh: string;
  model: string;
  capabilityId: string;
  endpointUrl: string;
  priceLovelace: bigint;
  buyerBondLovelace: bigint;
  supplierBondLovelace: bigint;
  maxOutputTokens: number;
  /** Advert SLA; every wait budget for a job against this supplier derives from it. */
  maxProcessingMs: number;
  status: string;
  /** The advert's agent (64 lowercase hex), or null for a legacy advert. */
  agentId: string | null;
}

const ESCROW_REF_RE = /^([0-9a-fA-F]{64})#(\d+)$/;
const AGENT_ID_RE = /^[0-9a-f]{64}$/;

const STATUS_PROBE_CONCURRENCY = 4;
const STATUS_PROBE_TIMEOUT_MS = 2_000;

type LiveSupplierStatus = "free" | "working" | "unavailable";

function toCandidate(raw: SupplierView, status = raw.status): SupplierCandidate | null {
  const advertRef = parseRef(raw.utxo_ref);
  if (!advertRef) return null;
  return {
    advertRef,
    utxoRef: raw.utxo_ref,
    supplierPkh: raw.supplier_pkh,
    model: raw.model,
    capabilityId: raw.capability_id,
    endpointUrl: raw.endpoint_url,
    priceLovelace: BigInt(raw.price_lovelace),
    buyerBondLovelace: BigInt(raw.buyer_bond_lovelace),
    supplierBondLovelace: BigInt(raw.supplier_bond_lovelace),
    maxOutputTokens: raw.max_output_tokens,
    maxProcessingMs: raw.max_processing_ms,
    status,
    agentId: raw.agent_id ?? null,
  };
}

/**
 * The identity rules of routing: payment (the advert price) + both bonds at
 * most 10,000 AP3X with no negative amount, as the Post builders check (F-29);
 * a well-formed agent_id; and only new adverts once `newAdvertsOnly` is set.
 */
function routable(raw: SupplierView, newAdvertsOnly: boolean): boolean {
  const agentId = raw.agent_id ?? null;
  if (agentId !== null && !AGENT_ID_RE.test(agentId)) return false;
  if (newAdvertsOnly && agentId === null) return false;
  let amounts: bigint[];
  try {
    amounts = [BigInt(raw.price_lovelace), BigInt(raw.buyer_bond_lovelace), BigInt(raw.supplier_bond_lovelace)];
  } catch {
    return false;
  }
  return amounts.every((amount) => amount >= 0n) &&
    amounts.reduce((sum, amount) => sum + amount, 0n) <= MAX_ESCROW_LOVELACE;
}

async function readLiveStatus(
  raw: SupplierView,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<LiveSupplierStatus> {
  try {
    const timeout = AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS);
    const res = await fetchFn(`${raw.endpoint_url.replace(/\/+$/, "")}/status`, {
      method: "GET",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) return "unavailable";
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== "object" || !("status" in body)) return "unavailable";
    const status = body.status;
    if (status === "free" || status === "working") return status;
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

async function probeStatuses(
  rows: SupplierView[],
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<Array<{ raw: SupplierView; status: LiveSupplierStatus }>> {
  const results: Array<{ raw: SupplierView; status: LiveSupplierStatus }> = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length) {
      const index = next++;
      const raw = rows[index];
      results[index] = { raw, status: await readLiveStatus(raw, fetchFn, signal) };
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(STATUS_PROBE_CONCURRENCY, rows.length) }, () => worker()),
  );
  return results;
}

function orderCandidates(
  candidates: SupplierCandidate[],
  preferredSupplierPkh?: string,
): SupplierCandidate[] {
  candidates.sort((left, right) => {
    const leftRank =
      (left.supplierPkh === preferredSupplierPkh ? 0 : 2) +
      (left.status === "free" ? 0 : 1);
    const rightRank =
      (right.supplierPkh === preferredSupplierPkh ? 0 : 2) +
      (right.status === "free" ? 0 : 1);
    return leftRank - rightRank;
  });
  return candidates;
}

export function parseRef(ref: string): OutputReference | null {
  const m = ESCROW_REF_RE.exec(ref);
  if (!m) return null;
  return { txHash: m[1], index: Number(m[2]) };
}

export interface SelectSupplierOpts {
  indexerUrl: string;
  /** Exact model match; "" matches ANY model under the capability (used by
   * single-model capabilities like the ocr.* ids, where the capability
   * already pins the model). */
  model: string;
  capabilityId: string;
  /** Optional exact seller identity pin for deterministic agent routing. */
  supplierPkh?: string;
  /** Preferred seller ordered first when it is eligible. */
  preferredSupplierPkh?: string;
  fetchFn?: typeof globalThis.fetch;
  signal?: AbortSignal;
  /** Supplier identities just freed by managed-demo eviction. These are live
   * rechecked even if another cached candidate looks ready, because that other
   * candidate may be the busy supplier that caused the eviction. */
  ignoreStatusFor?: ReadonlySet<string>;
  /** After the escrow switch (Part 2 §9.6): route only new adverts (agent_id set). */
  newAdvertsOnly?: boolean;
}

/**
 * Return eligible candidates for (model, capability), ordered for fallback.
 * Cached free/unknown suppliers use the normal fast path. When that path has
 * no usable candidate, cached working/offline suppliers get a bounded live
 * status check so a completed supplier need not wait for the indexer poller.
 */
export async function selectCandidates(opts: SelectSupplierOpts): Promise<SupplierCandidate[]> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const url = `${opts.indexerUrl}/suppliers?capability_id=${encodeURIComponent(opts.capabilityId)}`;
  const res = await fetchFn(url, { signal: opts.signal });
  if (!res.ok) {
    throw new Error(`indexer /suppliers returned ${res.status}`);
  }
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) {
    throw new Error("indexer /suppliers did not return an array");
  }

  const matching: SupplierView[] = [];
  for (const raw of body as SupplierView[]) {
    if (raw.capability_id !== opts.capabilityId) continue;
    if (opts.model !== "" && raw.model !== opts.model) continue;
    if (opts.supplierPkh !== undefined && raw.supplier_pkh !== opts.supplierPkh) {
      continue;
    }
    if (raw.advert_status !== "Active") continue;
    if (!routable(raw, opts.newAdvertsOnly ?? false)) continue;
    matching.push(raw);
  }
  if (matching.length === 0) return [];

  const candidates: SupplierCandidate[] = [];
  for (const raw of matching) {
    if (raw.status !== "free" && raw.status !== "unknown") continue;
    const candidate = toCandidate(raw);
    if (candidate) candidates.push(candidate);
  }

  const explicitlyFreed = opts.ignoreStatusFor
    ? matching.filter((raw) =>
      opts.ignoreStatusFor?.has(raw.supplier_pkh) &&
      (raw.status === "working" || raw.status === "offline"))
    : [];
  if (candidates.length > 0 && explicitlyFreed.length === 0) {
    return orderCandidates(candidates, opts.preferredSupplierPkh);
  }

  const rowsToProbe = candidates.length > 0
    ? explicitlyFreed
    : matching.filter((raw) => raw.status === "working" || raw.status === "offline");
  const liveStatuses = await probeStatuses(rowsToProbe, fetchFn, opts.signal);
  for (const result of liveStatuses) {
    if (result.status !== "free") continue;
    const candidate = toCandidate(result.raw, "free");
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length > 0) {
    return orderCandidates(candidates, opts.preferredSupplierPkh);
  }

  const target = opts.model === ""
    ? `capability "${opts.capabilityId}"`
    : `model "${opts.model}" under capability "${opts.capabilityId}"`;
  if (liveStatuses.some((result) => result.status === "working")) {
    throw new GatewayError(
      503,
      "server_error",
      "overloaded",
      `all matching suppliers for ${target} are busy`,
    );
  }
  throw new GatewayError(
    503,
    "server_error",
    "suppliers_unavailable",
    `matching suppliers for ${target} are unavailable`,
  );
}

interface SharedSelection {
  promise: Promise<SupplierCandidate[]>;
  controller: AbortController;
  waiters: number;
}

/** The selections that run now, for each scope. An entry leaves the map when its selection ends. */
const runningSelections = new WeakMap<object, Map<string, SharedSelection>>();

/**
 * selectCandidates for jobs that wait for admission. Each waiting job asks again every 250 ms, and when every cached
 * status is busy each question also reads the live `/status` of every matching supplier. Callers of one `scope` (one
 * gateway) that ask the same question while a selection for it runs get the answer of that selection, so the load on
 * the indexer and on the suppliers does not grow with the number of waiting jobs.
 *
 * Only a running selection is shared, and no answer is kept: a caller that asks alone gets what selectCandidates
 * gives. A shared answer was asked for a short time before, as any answer of the indexer was. The reservation in SQLite
 * decides which job gets a supplier, not this list.
 *
 * `signal` ends the wait of its own caller only, with the reason of the signal, as a fetch does. The selection itself
 * stops when no caller waits for it any more.
 */
export function selectCandidatesShared(
  scope: object,
  opts: Omit<SelectSupplierOpts, "signal" | "ignoreStatusFor">,
  signal?: AbortSignal,
): Promise<SupplierCandidate[]> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  let running = runningSelections.get(scope);
  if (running === undefined) {
    running = new Map();
    runningSelections.set(scope, running);
  }
  const selections = running;
  const key = JSON.stringify([
    opts.indexerUrl, opts.capabilityId, opts.model,
    opts.supplierPkh ?? null, opts.preferredSupplierPkh ?? null, opts.newAdvertsOnly ?? false,
  ]);
  let selection = selections.get(key);
  if (selection === undefined) {
    const controller = new AbortController();
    const started: SharedSelection = {
      promise: selectCandidates({ ...opts, signal: controller.signal }),
      controller,
      waiters: 0,
    };
    const forget = (): void => {
      if (selections.get(key) === started) selections.delete(key);
    };
    // Both handlers: a selection that no caller waits for any more must not end as an unhandled rejection.
    started.promise.then(forget, forget);
    selections.set(key, started);
    selection = started;
  }
  const shared = selection;
  shared.waiters += 1;
  return new Promise<SupplierCandidate[]>((resolve, reject) => {
    const onAbort = (): void => {
      shared.waiters -= 1;
      if (shared.waiters === 0) {
        // The next caller starts a new selection: it must not join one that is stopping.
        if (selections.get(key) === shared) selections.delete(key);
        shared.controller.abort(signal?.reason);
      }
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (candidates) => {
        signal?.removeEventListener("abort", onAbort);
        // A copy for each caller: the callers filter and reorder their own list.
        resolve([...candidates]);
      },
      (error: unknown) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Distinct models across routable Active suppliers (for GET /openai/v1/models).
 * Pass capabilityId to list only models under one capability (demo keys see
 * only llm.chat.v1 models — the session-backed executor's routing target).
 * The routing rules apply, so the list names only models that can be routed. */
export async function listModels(opts: {
  indexerUrl: string;
  capabilityId?: string;
  fetchFn?: typeof globalThis.fetch;
  /** After the escrow switch (Part 2 §9.6): only new adverts. */
  newAdvertsOnly?: boolean;
}): Promise<string[]> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const url = opts.capabilityId
    ? `${opts.indexerUrl}/suppliers?capability_id=${encodeURIComponent(opts.capabilityId)}`
    : `${opts.indexerUrl}/suppliers`;
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`indexer /suppliers returned ${res.status}`);
  const body = (await res.json()) as unknown;
  if (!Array.isArray(body)) throw new Error("indexer /suppliers did not return an array");
  const models = new Set<string>();
  for (const raw of body as SupplierView[]) {
    if (raw.advert_status !== "Active" || typeof raw.model !== "string") continue;
    if (opts.capabilityId !== undefined && raw.capability_id !== opts.capabilityId) continue;
    if (!routable(raw, opts.newAdvertsOnly ?? false)) continue;
    models.add(raw.model);
  }
  return [...models].sort();
}
