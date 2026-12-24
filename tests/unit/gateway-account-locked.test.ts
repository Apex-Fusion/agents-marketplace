/**
 * gateway-account-locked.test.ts — /account locked_in_escrow_lovelace accuracy.
 *
 * The indexer keeps the row of a spent escrow in its last state (Accept/
 * Reclaim/Release consume the UTxO without producing a new escrow output), so
 * an old key has many "active" rows that lock nothing. Only an escrow that is
 * still on chain counts, however many rows the key has.
 *
 * Note: supplier_bond stays in the sum on purpose — the buyer fronts
 * payment + buyer_bond + supplier_bond at PostEscrow (see postEscrow.ts
 * totalLocked), so all three legs are the key's money while the escrow lives.
 */

import { describe, it, expect } from "vitest";
import type { Request, Response } from "express";
import { makeAccountHandler } from "../../gateway/src/account/routes.js";

type IndexerFetch = (url: string) => Promise<globalThis.Response>;

/** The indexer with the escrows of one key. Like the real one, it leaves the spent ones out only when the request has `unspent=1`. */
function indexerWith(escrows: Array<{ state: string; spent: boolean }>): IndexerFetch {
  return async (url) => {
    const unspentOnly = new URL(url).searchParams.get("unspent") === "1";
    const rows = escrows
      .filter((escrow) => !(unspentOnly && escrow.spent))
      .map((escrow, i) => ({
        utxo_ref: `${String(i).padStart(64, "0")}#0`,
        state: escrow.state,
        payment_lovelace: "2000000",
        buyer_bond_lovelace: "1000000",
        supplier_bond_lovelace: "1000000",
      }));
    return new globalThis.Response(JSON.stringify(rows));
  };
}

function fakeKeyRow() {
  return {
    id: "key-1",
    key_hash: "h",
    key_prefix: "vk_live_abc",
    label: null,
    wallet_pkh: "c".repeat(56),
    deposit_address: "addr1_deposit",
    enc_priv_nonce: "",
    enc_priv_ct: "",
    enc_priv_tag: "",
    master_key_version: 1,
    created_at: 0,
    disabled: 0,
    demo: 0,
  };
}

/** The body that GET /account sends, also an error body. The handler returns no promise, so the test waits for `res.json`. */
function callAccount(fetchFn: IndexerFetch): Promise<unknown> {
  const handler = makeAccountHandler({
    config: { indexerUrl: "http://indexer.test", networkId: 1, masterKeyHex: "00" },
    store: { sumCostLovelace: () => 0n, countUsage: () => 0, listUsage: () => [] },
    chain: { queryUtxosByAddress: async () => [] },
    registry: {},
    fetchFn,
  } as never);
  return new Promise((resolve) => {
    const res = { status: () => res, json: resolve } as unknown as Response;
    handler({ gatewayKey: fakeKeyRow() } as unknown as Request, res);
  });
}

describe("GET /account — locked_in_escrow_lovelace", () => {
  it("counts the payment and both bonds of the escrows on chain, and none of 40 spent ones", async () => {
    const spent = Array.from({ length: 40 }, () => ({ state: "Submitted", spent: true }));
    const body = await callAccount(
      indexerWith([...spent, { state: "Open", spent: false }, { state: "Claimed", spent: false }]),
    );
    expect(body).toMatchObject({ balance: { locked_in_escrow_lovelace: "8000000" } });
  });

  it("reports 0 when the indexer fails", async () => {
    const body = await callAccount(async () => new globalThis.Response("busy", { status: 503 }));
    expect(body).toMatchObject({ balance: { locked_in_escrow_lovelace: "0" } });
  });
});
