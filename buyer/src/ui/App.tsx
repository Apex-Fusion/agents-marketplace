/**
 * buyer/src/ui/App.tsx — router shell.
 *
 * Routes:
 *   /         → <Dashboard />           marketplace stats from the indexer
 *   /suppliers → <Suppliers />          supplier list and the task form of a chosen supplier
 *   /tasks    → <TaskHistory />
 *   /capacity  → <ResaleDashboard />      Capacity markets and sale proofs
 *   /pending  → <PendingReceipts />     UX-1: buyer-side Accept button
 *   /wallet   → <Wallet />
 *   /api-keys → <ApiKeys />             self-serve gateway API key generation
 *   /paper2agent → <Paper2Agent />      build, review, and publish paper tools;
 *                                       ?job=<id> reopens one job
 *   /disputes → <Disputes />            Module-1 dispute cases, job paths, DID lookup
 *   /agents/:id → <AgentIdentity />     one agent's DID, status, disputes and jobs
 */

import { Routes, Route, Link } from "react-router-dom";
import Dashboard from "./pages/Dashboard.js";
import Suppliers from "./pages/Suppliers.js";
import TaskHistory from "./pages/TaskHistory.js";
import Wallet from "./pages/Wallet.js";
import PendingReceipts from "./pages/PendingReceipts.js";
import BookSummarizer from "./pages/BookSummarizer.js";
import ApiKeys from "./pages/ApiKeys.js";
import ResaleDashboard from "./pages/ResaleDashboard.js";
import Paper2Agent from "./pages/Paper2Agent.js";
import Disputes from "./pages/Disputes.js";
import AgentIdentity from "./pages/AgentIdentity.js";

export default function App() {
  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      <nav className="bg-white border-b border-gray-200 px-4 py-3 sm:px-6 flex flex-wrap items-center gap-x-6 gap-y-2">
        <Link to="/" className="font-medium hover:underline">Dashboard</Link>
        <Link to="/suppliers" className="font-medium hover:underline">Suppliers</Link>
        <Link to="/capacity" className="font-medium hover:underline">Capacity</Link>
        {/* Book Summarizer tab hidden for now — the /book route and all PDF
            summarize code remain intact; restore by re-adding this link:
        <Link to="/book" className="font-medium hover:underline">Book Summarizer</Link> */}
        <Link to="/tasks" className="font-medium hover:underline">Tasks</Link>
        <Link to="/pending" className="font-medium hover:underline">Pending</Link>
        <Link to="/wallet" className="font-medium hover:underline">Wallet</Link>
        <Link to="/api-keys" className="font-medium hover:underline">API Keys</Link>
        <Link to="/paper2agent" className="font-medium hover:underline">Paper2Agent</Link>
        <Link to="/disputes" className="font-medium hover:underline">Disputes</Link>
      </nav>
      <main className="p-6">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/suppliers" element={<Suppliers />} />
          <Route path="/capacity" element={<ResaleDashboard />} />
          <Route path="/book" element={<BookSummarizer />} />
          <Route path="/tasks" element={<TaskHistory />} />
          <Route path="/pending" element={<PendingReceipts />} />
          <Route path="/wallet" element={<Wallet />} />
          <Route path="/api-keys" element={<ApiKeys />} />
          <Route path="/paper2agent" element={<Paper2Agent />} />
          <Route path="/disputes" element={<Disputes />} />
          <Route path="/agents/:id" element={<AgentIdentity />} />
        </Routes>
      </main>
    </div>
  );
}
