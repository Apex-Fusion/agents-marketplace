/**
 * buyer/src/sdk/types.ts — public buyer SDK types.
 */

import type { Receipt } from "@marketplace/shared/receipt";
import type { SignedReceipt } from "@marketplace/shared/receipt";
import type { OutputReference } from "@marketplace/shared/chain";
import type { AdvertDatum, IdentityAdvertDatum } from "@marketplace/shared/cbor";
import type {
  ResponseItem,
  ResponseObject,
  ResponseRequest,
} from "@marketplace/shared/responses";

// Re-export for consumers
export type { Receipt, SignedReceipt };

/**
 * SubmitPromptResult — returned from Marketplace.submitPrompt() on success.
 */
export interface SubmitPromptResult {
  /** Derived assistant text convenience. Refusals remain in `result.output`. */
  response: string;
  /** Canonical terminal Responses object. */
  result: ResponseObject;
  /** Exact normalized, capped request committed by prompt_hash. */
  request: ResponseRequest;
  /** Full receipt object, validated and canonical. */
  receipt: Receipt;
  /** Ed25519 hex signature over canonical(receipt), 64 bytes. */
  receiptSignature: string;
  /** The escrow OutputReference created for this prompt. */
  escrowRef: OutputReference;
  /** The Submitted escrow UTxO the supplier's Submit tx produced, when the
   * supplier reported it (`submitted_ref` on the done payload). Lets the
   * buyer Accept from chain state alone instead of waiting on the indexer. */
  submittedRef?: OutputReference;
}

/**
 * TaskStatus — lifecycle states for a recorded task.
 */
export type TaskStatus = "pending" | "completed" | "failed" | "reclaimed";

/**
 * TaskRecord — stored in TaskHistoryStore (localStorage-backed or memory).
 */
export interface TaskRecord {
  escrow_ref: string;                // "<txHash>#<index>"
  supplier_pkh: string;              // 28-byte hex
  capability_id: string;
  prompt_preview: string;            // first 100 chars of first user message
  posted_at: number;                 // POSIX ms
  status: TaskStatus;
  response?: string;                 // set on completed
  receipt?: Receipt;                 // set on completed
  receipt_signature?: string;        // set on completed
  failure_reason?: string;           // set on failed
}

/**
 * ProgressEventType — names of events emitted by Marketplace.
 */
export type ProgressEventType =
  | "escrow_posted"
  | "supplier_called"
  | "receipt_verified"
  | "accept_submitted"
  | "reclaim_submitted"
  | "refund_revoked_submitted"
  | "chain_submit_failed"
  | "chat_started"
  | "chat_ended";

/**
 * ProgressEvent — payload emitted via EventEmitter on each step.
 */
export interface ProgressEvent {
  type: ProgressEventType;
  escrow_ref?: string;
  detail?: string;
}

/**
 * ReceiptVerificationError — thrown when receipt signature or fields are invalid.
 * `reason` is a machine-readable snake_case identifier tests assert against.
 */
export class ReceiptVerificationError extends Error {
  public readonly reason: string;

  constructor(reason: string, message?: string) {
    super(message ?? reason);
    this.name = "ReceiptVerificationError";
    this.reason = reason;
  }
}

/**
 * IndexerError — thrown when the indexer returns a non-2xx or unparseable response.
 */
export class IndexerError extends Error {
  public readonly status?: number;
  public readonly reason: string;

  constructor(reason: string, opts?: { status?: number; message?: string }) {
    super(opts?.message ?? reason);
    this.name = "IndexerError";
    this.reason = reason;
    this.status = opts?.status;
  }
}

/**
 * SupplierError — thrown when the supplier returns a non-2xx, times out, or
 * returns a malformed response body.
 */
export class SupplierError extends Error {
  public readonly status?: number;
  public readonly reason: string;

  constructor(reason: string, opts?: { status?: number; message?: string }) {
    super(opts?.message ?? reason);
    this.name = "SupplierError";
    this.reason = reason;
    this.status = opts?.status;
  }
}

/**
 * SupplierView — the shape returned by GET /suppliers (indexer).
 * Matches indexer/src/routes/suppliers.ts `SupplierView`.
 */
export interface SupplierView {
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
  detail_uri: string;
  detail_hash: string;
  advertised_at: number;
  status: string;
  advert_status: string;
  current_escrow_ref: string | null;
  last_seen_iso: string | null;
  created_slot: number;
  /** Agent of a new advert: 64 lowercase hex (DID `did:vector:<agent_id>`); null for a legacy advert. */
  agent_id: string | null;
}

/** Live off-chain capability metadata published by a supplier endpoint. */
export interface SupplierCapabilityView {
  capability_id: string;
  model: string;
  max_output_tokens: number;
  max_processing_ms: number;
  price_lovelace: string;
  advert_ref: string;
  supplier_pkh: string;
  pub_key_hex: string;
  max_input_tokens?: number;
  inference_api: "responses";
  upstream_api: "responses" | "chat-completions" | "ollama";
  /** Operator policy; an explicit effort other than none cannot be accepted when true. */
  reasoning_disabled?: boolean;
}

/**
 * DiscoverSuppliersOptions — optional filters for discoverSuppliers().
 */
export interface DiscoverSuppliersOptions {
  capability_id?: string;
  sort?: "price" | "last_seen";
}

/**
 * SubmitPromptOptions — arguments to Marketplace.preparePrompt() and
 * Marketplace.submitPrompt().
 */
export type SubmitPromptOptions = ResponseRequest & {
  advertRef: OutputReference;
  payment_lovelace: bigint;
  /** Explicit consent for the seller's public redacted demo preview. */
  public_preview?: boolean;
};

/**
 * A validated one-shot request and supplier advert.
 *
 * Preparing performs all request, advert, and capability checks. It does not
 * build or broadcast an escrow transaction.
 */
export interface PreparedPrompt {
  request: ResponseRequest;
  advertRef: OutputReference;
  /** The advert in either layout; a new advert carries `agent_id`, which the escrow copies. */
  advert: AdvertDatum | IdentityAdvertDatum;
  publicPreview: boolean;
}

/** A prepared request whose escrow transaction is confirmed on chain. */
export interface PostedPrompt extends PreparedPrompt {
  escrowRef: OutputReference;
  postedAt: number;
  deliverBy: number;
}

/**
 * SubmitTtsOptions — arguments to Marketplace.submitTts() for the
 * `audio.synthesize.piper.v1` capability. The same `{text, voice, format,
 * speed}` envelope is hashed (sha256 ∘ canonical) into the escrow datum's
 * `prompt_hash` AND posted to the supplier's /v1/audio/synthesize body, so
 * the supplier can verify the request matches what was committed on chain.
 */
export interface SubmitTtsOptions {
  advertRef: OutputReference;
  text: string;
  voice: string;       // alloy | echo | fable | onyx | nova | shimmer | lessac
  format: string;      // mp3 | wav | opus | aac | flac
  speed: number;       // 0.5 .. 1.5
  payment_lovelace: bigint;
}

/**
 * SubmitTtsResult — returned from Marketplace.submitTts() on success.
 * Audio is base64 over the wire to keep the JSON poll response clean; the
 * caller decodes once and renders / persists as needed.
 */
export interface SubmitTtsResult {
  audio_b64: string;
  format: string;
  content_type: string;
  byte_length: number;
  receipt: Receipt;
  receiptSignature: string;
  escrowRef: OutputReference;
  /** See SubmitPromptResult.submittedRef. */
  submittedRef?: OutputReference;
}

/**
 * SubmitOcrOptions — arguments to Marketplace.submitOcr() for model-scoped
 * `ocr.page.extract.<model-slug>.v1` capabilities. The same `{image_b64,
 * mime, output_format}` envelope is hashed (sha256 ∘ canonical) into the
 * escrow datum's `prompt_hash` AND posted to the supplier's /v1/ocr/extract
 * body, so the supplier can verify the request matches the on-chain commit.
 */
export interface SubmitOcrOptions {
  advertRef: OutputReference;
  image_b64: string;   // plain base64, no data: prefix
  mime: string;        // image/png | image/jpeg | image/webp
  output_format: string; // markdown | html | json
  payment_lovelace: bigint;
  /** Wait (ms) between two polls of a running supplier job. Defaults to 2_000. */
  pollIntervalMs?: number;
  /**
   * Called one time when the wallet part of the call is over: the escrow is posted and the wait for its confirmation has ended.
   * submitOcr sends no transaction after it, so a caller that holds a wallet lock for the post can release the lock here. It is
   * not called when the post fails: the call then rejects.
   */
  onEscrowPosted?: () => void;
}

/**
 * SubmitOcrResult — returned from Marketplace.submitOcr() on success.
 * `content` is the extraction in the requested output_format; the receipt's
 * response_hash commits sha256(canonical({content, output_format})).
 */
export interface SubmitOcrResult {
  output_format: string;
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  receipt: Receipt;
  receiptSignature: string;
  escrowRef: OutputReference;
  /** See SubmitPromptResult.submittedRef. */
  submittedRef?: OutputReference;
}

/**
 * StartChatOptions / StartChatResult — Marketplace.startChat() for the
 * `llm.chat.v1` capability. Opens the escrow (session-init prompt_hash) and
 * tells the supplier to Claim, reserving its single slot. The conversation
 * then runs off-chain via the buyer-app's /v1/chat/message SSE passthrough.
 */
export interface StartChatOptions {
  advertRef: OutputReference;
  payment_lovelace: bigint;
}
/** Chain settlement mode a chat session runs under (reported by the supplier
 * at /v1/chat/start): "full" = Claim/Submit/Accept lifecycle; "ticket" = the
 * buyer's escrow post is the only chain op (reclaimed after deliver_by). */
export type ChatSettleMode = "full" | "ticket";

export interface StartChatResult {
  escrowRef: OutputReference;
  /** Random nonce committed into the escrow's session-init prompt_hash. The
   * buyer-app must hold this to verify the receipt at End. */
  sessionNonce: string;
  /** Supplier endpoint_url, cached by the buyer-app for message routing. */
  supplierBaseUrl: string;
  /** How the supplier settles this session ("full" when it Claimed). */
  settleMode: ChatSettleMode;
  /** Upstream contract declared by the supplier before funds were locked. */
  upstreamApi: SupplierCapabilityView["upstream_api"];
  /** `agent_id` of the escrow (from a new advert); null for a legacy escrow.
   * The buyer-app holds it for the receipt check at End. */
  agentId: string | null;
}

/**
 * EndChatOptions / EndChatResult — Marketplace.endChat(). Tells the supplier to
 * Submit a transcript receipt, verifies it, then Accepts (charging the user).
 */
export interface EndChatOptions {
  escrowRef: OutputReference;
  sessionNonce: string;
  /** Supplier endpoint_url cached by the buyer-app from startChat. Required
   * because the Open escrow UTxO is already spent (Claimed) by End time, so we
   * resolve the supplier via its cached URL + /capability rather than chain. */
  supplierBaseUrl: string;
  /** `agentId` from startChat: the receipt must name this agent (Part 2 §6.3). */
  agentId: string | null;
  /** Exact ordered input and terminal output Items mirrored by the browser. */
  transcript: ResponseItem[];
}
export type EndChatResult =
  | {
      settleMode: "full";
      receipt: Receipt;
      receiptSignature: string;
      escrowRef: OutputReference;
      /** The Submitted escrow UTxO that was Accepted. */
      acceptedRef: OutputReference;
    }
  | {
      /** Ticket session: nothing was Submitted/Accepted — no receipt exists.
       * The Open escrow returns to the buyer via reclaim after deliver_by. */
      settleMode: "ticket";
      escrowRef: OutputReference;
    };

/**
 * AcceptResultOptions — arguments to Marketplace.acceptResult().
 */
export interface AcceptResultOptions {
  escrowRef: OutputReference;
}

/**
 * ReclaimOptions — arguments to Marketplace.reclaim().
 */
export interface ReclaimOptions {
  escrowRef: OutputReference;
}

/**
 * RefundRevokedOptions — arguments to Marketplace.refundRevoked(): a new
 * escrow whose agent is revoked or retired.
 */
export interface RefundRevokedOptions {
  escrowRef: OutputReference;
}

/**
 * GetTaskHistoryOptions — optional filters for getTaskHistory().
 */
export interface GetTaskHistoryOptions {
  status?: TaskStatus;
  supplier?: string;   // supplier_pkh
}
