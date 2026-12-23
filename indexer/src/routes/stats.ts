/**
 * indexer/src/routes/stats.ts
 *
 * GET /stats — JobTotals: the totals over all indexed jobs of both escrow layouts.
 *   jobs_posted   — all jobs, whatever their end
 *   jobs_paid     — the jobs that paid the supplier (Accept or Release)
 *   paid_lovelace — the payments of these jobs, without the bonds (string)
 */

import { Router, type Request, type Response } from "express";
import type { SqliteCache } from "../db/cache.js";

export interface StatsDeps {
  cache: SqliteCache;
}

export function statsRouter(deps: StatsDeps): Router {
  const router = Router();

  router.get("/stats", (_req: Request, res: Response) => {
    res.status(200).json(deps.cache.getJobTotals());
  });

  return router;
}
