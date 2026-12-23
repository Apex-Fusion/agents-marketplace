/**
 * buyer/src/ui/pages/Dashboard.tsx — marketplace stats from the indexer.
 *
 * Every 15 s it reads GET /suppliers (every active advert with its live
 * status), GET /stats (totals over all jobs) and GET /healthz. The page has no
 * dispute stats on purpose: one GET /disputes can make the indexer build its
 * whole case list again, which blocks its only thread for about 2 s.
 */

import { useEffect, useState } from "react";
import { useMarketplace } from "../state/MarketplaceContext.js";
import { getJson } from "../components/IdentityBits.js";
import Metric from "../components/Metric.js";
import type { SupplierView } from "../../sdk/types.js";

/** GET /stats of the indexer. */
interface JobTotals {
  jobs_posted: number;
  jobs_paid: number;
  paid_lovelace: string;
}

/** The fields of GET /healthz of the indexer that this page shows. */
interface IndexerHealth {
  ok: boolean;
  lag_slots: number | null;
}

interface Snapshot {
  suppliers: SupplierView[];
  /** null, also for `health`: the indexer gave no answer. */
  jobs: JobTotals | null;
  health: IndexerHealth | null;
}

const WEEK_MS = 7 * 86_400_000;

export default function Dashboard() {
  const marketplace = useMarketplace();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      Promise.all([marketplace.discoverSuppliers(), getJson("/v1/indexer/stats"), getJson("/v1/indexer/healthz")])
        .then(([suppliers, stats, healthz]) => {
          if (cancelled) return;
          setData({
            suppliers,
            jobs: stats.status === 200 ? (stats.body as JobTotals | null) : null,
            health: healthz.status === 200 ? (healthz.body as IndexerHealth | null) : null,
          });
          setError(null);
        })
        .catch((err: Error) => {
          if (!cancelled) setError(err.message);
        });
    };
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [marketplace]);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Dashboard</h1>
      {error && (
        <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          {data ? `Last refresh failed: ${error}. Showing the last good numbers.` : error}
        </div>
      )}
      {data && <Stats {...data} />}
      {!data && !error && <p className="text-sm text-gray-500">Loading marketplace stats…</p>}
    </div>
  );
}

function Stats({ suppliers, jobs, health }: Snapshot) {
  const online = suppliers.filter((s) => s.status === "free" || s.status === "working");
  // A supplier reports "working" only when all its job slots are taken.
  const full = online.filter((s) => s.status === "working").length;
  const prices = online.map((s) => Number(s.price_lovelace) / 1_000_000).sort((a, b) => a - b);
  const weekAgo = Date.now() - WEEK_MS;
  return (
    <section className="grid gap-3 rounded-lg border border-gray-200 bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-4">
      <Metric
        label="Total jobs"
        value={jobs === null ? "—" : jobs.jobs_posted.toLocaleString()}
        detail={jobs === null ? "no answer from the indexer" : `${jobs.jobs_paid.toLocaleString()} paid`}
      />
      <Metric
        label="AP3X volume"
        value={jobs === null
          ? "—"
          : `${(Number(jobs.paid_lovelace) / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 2 })} AP3X`}
        detail={jobs === null ? "no answer from the indexer" : "paid to suppliers"}
      />
      <Metric
        label="Suppliers online"
        value={String(online.length)}
        detail={`of ${suppliers.length} listed, ${full} at full capacity`}
      />
      <Metric
        label="Agents online"
        value={String(distinct(online.map((s) => s.agent_id)))}
        detail={`of ${distinct(suppliers.map((s) => s.agent_id))} listed`}
      />
      <Metric
        label="Capabilities online"
        value={String(distinct(online.map((s) => s.capability_id)))}
        detail={`of ${distinct(suppliers.map((s) => s.capability_id))} listed`}
      />
      <Metric
        label="Median price"
        value={prices.length > 0 ? `${Number(median(prices).toFixed(6))} AP3X` : "—"}
        detail={prices.length > 0 ? `from ${prices[0]} to ${prices[prices.length - 1]} AP3X` : "no supplier online"}
      />
      <Metric
        label="Adverts, last 7 days"
        value={String(suppliers.filter((s) => s.advertised_at >= weekAgo).length)}
        detail="new or updated"
      />
      <Metric
        label="Indexer"
        value={health === null ? "—" : health.ok ? "In sync" : "Not in sync"}
        detail={health === null ? "no answer from the indexer" : `${health.lag_slots ?? "unknown"} slots behind the last known tip`}
      />
    </section>
  );
}

/** How many different values the list has; null does not count. */
function distinct(values: Array<string | null>): number {
  return new Set(values.filter((v) => v !== null)).size;
}

/** The middle value of a sorted list; for an even length, the mean of the two middle values. */
function median(sorted: number[]): number {
  const middle = sorted.length / 2;
  return (sorted[Math.ceil(middle) - 1] + sorted[Math.floor(middle)]) / 2;
}
