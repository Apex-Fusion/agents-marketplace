/**
 * buyer/src/ui/pages/Dashboard.tsx — supplier list + capability-routed task form.
 *
 * Calls marketplace.discoverSuppliers() on mount; renders one closed group
 * per capability, with a SupplierCard per supplier inside. Offline suppliers
 * stay in state but are not displayed. Once a supplier is selected, the task
 * form (e.g. the chat window) renders ABOVE the groups — directly under the
 * page title — and the component is picked from `CAPABILITY_FORMS` based on
 * the supplier's `capability_id`.
 *
 * Capabilities (current registry):
 *
 *   `llm.text.generate.v1`         → PromptForm        (chat-completion, full escrow lifecycle)
 *   `audio.synthesize.piper.v1`    → PiperTTSForm      (PiperTTS proxy via /v1/synth-speech)
 *
 * The Piper supplier is currently injected as a SYNTHETIC, client-side
 * entry — the real openedai-speech-min host on apex-simulation is not yet
 * a marketplace-registered supplier (no on-chain advert, no bond, no signed
 * receipts). Once the supplier-side adapter ships and posts a proper advert,
 * delete the `PIPER_DEMO_SUPPLIER` constant; the real entry will appear in
 * `discoverSuppliers()` automatically and the dispatch table below resolves it.
 */

import { useEffect, useState, type ReactNode } from "react";
import { useMarketplace } from "../state/MarketplaceContext.js";
import SupplierCard from "../components/SupplierCard.js";
import { useSummaries } from "../components/IdentityBits.js";
import PromptForm from "../components/PromptForm.js";
import PiperTTSForm from "../components/PiperTTSForm.js";
import ChatForm from "../components/ChatForm.js";
import type { SupplierView } from "../../sdk/types.js";

function parseUtxoRef(ref: string): { txHash: string; index: number } | null {
  const sepIdx = ref.indexOf("#");
  if (sepIdx < 0) return null;
  const txHash = ref.slice(0, sepIdx);
  const index = Number(ref.slice(sepIdx + 1));
  if (!Number.isFinite(index) || index < 0) return null;
  return { txHash, index };
}

// Synthetic supplier entry — see file-header. Marker `utxo_ref` starts with
// "demo:" so anything that tries to parse it as `<txhash>#<index>` cleanly
// rejects it (parseUtxoRef returns null), keeping the SDK paths honest.
const PIPER_DEMO_SUPPLIER: SupplierView = {
  utxo_ref: "demo:piper-tts",
  supplier_pkh: "",
  capability_id: "audio.synthesize.piper.v1",
  model: "PiperTTS (apex-simulation)",
  max_output_tokens: 0,
  max_processing_ms: 0,
  // price=0 reflects "no escrow yet" — the demo proxy bypasses payment.
  // Once a real on-chain advert arrives, that entry's price_lovelace
  // overrides this and the synthetic stub goes away.
  price_lovelace: "0",
  supplier_bond_lovelace: "0",
  buyer_bond_lovelace: "0",
  endpoint_url: "https://tts-piper.vector.testnet.apexfusion.org",
  detail_uri: "",
  detail_hash: "",
  advertised_at: 0,
  status: "demo",
  advert_status: "demo",
  current_escrow_ref: null,
  last_seen_iso: null,
  created_slot: 0,
  agent_id: null,
};

// Synthetic free chat demo — same pattern as PIPER_DEMO_SUPPLIER. The
// "demo:kimi-chat" ref fails parseUtxoRef → advertRef null → ChatForm runs in
// demo mode (streams from OpenRouter via /v1/chat-demo/message, no escrow).
// Delete this constant once a real `llm.chat.v1` supplier with price=0 posts
// an on-chain advert; the discovered entry then wins selection.
const KIMI_DEMO_SUPPLIER: SupplierView = {
  utxo_ref: "demo:kimi-chat",
  supplier_pkh: "",
  capability_id: "llm.chat.v1",
  model: "Kimi K2.6 (demo)",
  max_output_tokens: 0,
  max_processing_ms: 0,
  price_lovelace: "0",
  supplier_bond_lovelace: "0",
  buyer_bond_lovelace: "0",
  endpoint_url: "https://openrouter.ai/api",
  detail_uri: "",
  detail_hash: "",
  advertised_at: 0,
  status: "demo",
  advert_status: "demo",
  current_escrow_ref: null,
  last_seen_iso: null,
  created_slot: 0,
  agent_id: null,
};

/** Capability, then model, then price. The other sort orders use it for equal values. */
function byName(a: SupplierView, b: SupplierView): number {
  return a.capability_id.localeCompare(b.capability_id)
    || a.model.localeCompare(b.model)
    || Number(a.price_lovelace) - Number(b.price_lovelace);
}

const SORTS = {
  name: { label: "Name", compare: byName },
  priceAsc: {
    label: "Price, low to high",
    compare: (a, b) => Number(a.price_lovelace) - Number(b.price_lovelace) || byName(a, b),
  },
  priceDesc: {
    label: "Price, high to low",
    compare: (a, b) => Number(b.price_lovelace) - Number(a.price_lovelace) || byName(a, b),
  },
  newest: { label: "Newest", compare: (a, b) => b.advertised_at - a.advertised_at || byName(a, b) },
} satisfies Record<string, { label: string; compare: (a: SupplierView, b: SupplierView) => number }>;

/** A group stands where its first supplier stands, so the sort of the suppliers also orders the groups. */
function groupByCapability(suppliers: SupplierView[]): Map<string, SupplierView[]> {
  const groups = new Map<string, SupplierView[]>();
  for (const s of suppliers) {
    const group = groups.get(s.capability_id);
    if (group) group.push(s);
    else groups.set(s.capability_id, [s]);
  }
  return groups;
}

export default function Dashboard() {
  const marketplace = useMarketplace();
  const [suppliers, setSuppliers] = useState<SupplierView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SupplierView | null>(null);
  const [sort, setSort] = useState<keyof typeof SORTS>("name");
  // Display-only filter: discovery and selection are unchanged.
  const visible = suppliers.filter((s) => s.status !== "offline").sort(SORTS[sort].compare);
  // One summaries call for the DID badges of all cards.
  const identities = useSummaries(visible.map((s) => s.agent_id));

  useEffect(() => {
    let cancelled = false;
    marketplace
      .discoverSuppliers()
      .then((list) => {
        if (!cancelled) {
          // Append demo supplier so it's visually grouped with real ones.
          // If a real audio.synthesize.piper.v1 supplier appears in `list`,
          // the synthetic entry still shows but the real one wins selection
          // (cards are deduped by utxo_ref, and "demo:..." can't collide).
          setSuppliers([...list, PIPER_DEMO_SUPPLIER, KIMI_DEMO_SUPPLIER]);
        }
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setError(err.message);
          // Even when the indexer is unreachable, expose the demos so the
          // capability path is testable in isolation.
          setSuppliers([PIPER_DEMO_SUPPLIER, KIMI_DEMO_SUPPLIER]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [marketplace]);

  const advertRef = selected && parseUtxoRef(selected.utxo_ref);
  const payment_lovelace = selected ? BigInt(selected.price_lovelace) : 0n;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold">Suppliers</h1>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          Sort by
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as keyof typeof SORTS)}
            className="rounded border border-gray-300 bg-white p-2 text-sm"
          >
            {Object.entries(SORTS).map(([key, { label }]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
        </label>
      </div>
      {error && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}
      {selected && (
        <div data-testid="task-form-section">
          <h2 className="text-xl font-semibold mb-2">
            New task → {selected.model}
            <span className="ml-2 text-sm font-normal text-gray-500">
              ({selected.capability_id})
            </span>
          </h2>
          {renderCapabilityForm(selected, advertRef, payment_lovelace)}
        </div>
      )}

      <div className="divide-y divide-gray-200 rounded border border-gray-200 bg-white shadow-sm">
        {[...groupByCapability(visible)].map(([capabilityId, group]) => (
          <SupplierGroup key={capabilityId} capabilityId={capabilityId} suppliers={group}>
            {group.map((s) => (
              <SupplierCard
                key={s.utxo_ref}
                supplier={s}
                identity={s.agent_id ? identities[s.agent_id] : undefined}
                onUse={(sup) => {
                  setSelected(sup);
                  // The form renders above the groups; bring it into view when a
                  // card further down the page was clicked.
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              />
            ))}
          </SupplierGroup>
        ))}
      </div>
    </div>
  );
}

/** One capability: a row with the supplier count, the models and the price range. A click opens the cards. */
function SupplierGroup({
  capabilityId,
  suppliers,
  children,
}: { capabilityId: string; suppliers: SupplierView[]; children: ReactNode }): JSX.Element {
  const prices = suppliers.map((s) => Number(s.price_lovelace) / 1_000_000);
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return (
    <details className="group">
      <summary className="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 px-4 py-2 hover:bg-gray-50 md:grid-cols-[20rem_6rem_minmax(0,1fr)_auto] [&::-webkit-details-marker]:hidden">
        <h2 className="col-span-3 flex items-baseline gap-2 font-mono text-sm font-medium md:col-span-1">
          <span aria-hidden="true" className="text-xs text-gray-400 transition-transform group-open:rotate-90">▶</span>
          <span className="min-w-0 break-words">{capabilityId}</span>
        </h2>
        <span className="text-xs text-gray-600">
          {suppliers.length} {suppliers.length === 1 ? "supplier" : "suppliers"}
        </span>
        <span className="truncate text-xs text-gray-500">
          {[...new Set(suppliers.map((s) => s.model))].join(", ")}
        </span>
        <span className="font-mono text-xs">{low === high ? low : `${low}–${high}`} AP3X</span>
      </summary>
      <div className="grid grid-cols-1 gap-4 border-t border-gray-200 bg-gray-50 p-4 sm:grid-cols-2 lg:grid-cols-3">
        {children}
      </div>
    </details>
  );
}

/** Picks the form component that matches the selected supplier's capability.
 * Each capability owns its own props shape (PromptForm needs advertRef +
 * payment_lovelace; PiperTTSForm takes none — it bypasses escrow), so the
 * match-block is the simplest expression. As more capabilities land, add a
 * new case rather than building an abstract dispatcher; the explicit list
 * stays readable until there's a real reason to generalise. */
function renderCapabilityForm(
  supplier: SupplierView,
  advertRef: { txHash: string; index: number } | null,
  payment_lovelace: bigint,
): JSX.Element {
  switch (supplier.capability_id) {
    case "llm.text.generate.v1":
      if (!advertRef) {
        return (
          <UnsupportedCapability
            capabilityId={supplier.capability_id}
            reason="supplier has no parseable advert UTxO ref"
          />
        );
      }
      return <PromptForm advertRef={advertRef} payment_lovelace={payment_lovelace} />;

    case "audio.synthesize.piper.v1":
      // Real on-chain TTS supplier → marketplace mode (full escrow). The
      // synthetic demo supplier has utxo_ref="demo:piper-tts" which fails
      // parseUtxoRef → advertRef is null → form falls back to demo mode.
      if (advertRef) {
        return <PiperTTSForm advertRef={advertRef} payment_lovelace={payment_lovelace} />;
      }
      return <PiperTTSForm />;

    case "llm.chat.v1":
      // Real on-chain chat supplier → paid mode (escrow bookends). The
      // synthetic demo supplier has utxo_ref="demo:kimi-chat" which fails
      // parseUtxoRef → advertRef is null → ChatForm runs in free demo mode.
      if (advertRef) {
        return <ChatForm advertRef={advertRef} payment_lovelace={payment_lovelace} />;
      }
      return <ChatForm />;

    default:
      return <UnsupportedCapability capabilityId={supplier.capability_id} />;
  }
}

function UnsupportedCapability({
  capabilityId,
  reason,
}: { capabilityId: string; reason?: string }): JSX.Element {
  return (
    <div className="rounded border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900"
         data-testid="unsupported-capability">
      <strong>No form registered for capability:</strong> <code>{capabilityId}</code>
      {reason && <div className="mt-1 text-xs text-yellow-800">({reason})</div>}
    </div>
  );
}
