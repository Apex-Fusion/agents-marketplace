/** buyer/src/ui/components/Metric.tsx — one number of a dashboard, with its label and a detail line. */

export default function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded border border-gray-200 bg-gray-50 p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</p>
      <p className="mt-1 text-xl font-semibold tracking-tight text-gray-900">{value}</p>
      <p className="mt-0.5 text-xs text-gray-500">{detail}</p>
    </div>
  );
}
