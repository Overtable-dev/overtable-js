import { parseReceipt, verifyReceipt, AGREEMENT_AUTHORITY_VERSION, type SignedReceipt, type VerifyReceiptOptions } from "./receipts.js";
import { DISCLOSURE_FORMAT, RECEIPT_FORMAT_V2, verifyDisclosureAgainst, type SignedReceiptV2 } from "./sealed.js";

/**
 * Several receipts at once, as `overtable-receipt-verify` checks them: each one alone, then every decision an agreement cites, when that decision
 * receipt is among them, by id and receiptHash. A cited decision that is absent is reported, not
 * failed: a party may hold the agreement without the other's decisions. The lines are the relay's.
 */
export interface ReceiptBundleResult {
  ok: boolean;
  /** One line per receipt, then one per cited decision: `OK ...`, `FAIL ...` or `NOTE ...`. */
  lines: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** ", accepted by <method>" for an authority that signs how the owner said yes; nothing otherwise. */
function ownerMethod(authority: unknown): string {
  return isRecord(authority) && authority.version === AGREEMENT_AUTHORITY_VERSION ? `, accepted by ${String(authority.method)}` : "";
}

export function verifyReceiptBundle(raws: readonly unknown[], options: VerifyReceiptOptions = {}): ReceiptBundleResult {
  const lines: string[] = [];
  let ok = true;
  const byId = new Map<string, SignedReceipt>();
  // A party's disclosure of a sealed receipt is checked once every receipt is read.
  const disclosures = raws.filter((r) => isRecord(r) && r.format === DISCLOSURE_FORMAT);
  raws.filter((r) => !disclosures.includes(r)).forEach((raw, i) => {
    // A JSON string inside the bundle is not a receipt (verifyReceipt alone would parse it as text).
    const check = verifyReceipt(typeof raw === "string" ? null : raw, options);
    const signed = parseReceipt(raw);
    const label = signed ? `${signed.payload.id} (${String(signed.payload.subject.kind)})` : `#${i + 1}`;
    if (!check.ok || !signed) {
      ok = false;
      lines.push(`FAIL ${label}: ${check.code ?? "error"}: ${check.message ?? "invalid"}`);
      return;
    }
    byId.set(signed.payload.id, signed);
    const subject = signed.payload.subject;
    if (signed.payload.format === RECEIPT_FORMAT_V2) {
      const sealed = signed as unknown as SignedReceiptV2;
      lines.push(`OK ${label}: ${sealed.payload.parties.length} parties, ${sealed.payload.operations.length} operations, content ${sealed.payload.subject.contentHash}`);
      return;
    }
    lines.push(
      subject.kind === "decision"
        ? `OK ${label}: ${String(subject.decision)} ${String(subject.actionType)} by ${String(subject.method)}, digest ${String(subject.contentHash)}`
        : `OK ${label}: content ${String(subject.contentHash)}${ownerMethod(signed.payload.authority)}`,
    );
  });
  for (const signed of byId.values()) {
    for (const ref of signed.payload.decisions ?? []) {
      const cited = byId.get(ref.id);
      if (!cited) {
        lines.push(`NOTE ${signed.payload.id} cites ${ref.id}, not given.`);
      } else if (cited.payload.subject.kind !== "decision" || cited.receiptHash !== ref.receiptHash) {
        ok = false;
        lines.push(`FAIL ${signed.payload.id} cites ${ref.id} with another hash.`);
      } else {
        lines.push(`OK ${signed.payload.id} cites ${ref.id}.`);
      }
    }
  }
  for (const d of disclosures as Array<Record<string, unknown>>) {
    const receipt = byId.get(String(d.receiptId));
    if (!receipt || receipt.payload.format !== RECEIPT_FORMAT_V2) {
      ok = false;
      lines.push(`FAIL disclosure for ${String(d.receiptId)}: its sealed receipt is not given.`);
      continue;
    }
    const check = verifyDisclosureAgainst(receipt as unknown as SignedReceiptV2, d);
    if (!check.ok) ok = false;
    lines.push(check.ok ? `OK disclosure of ${receipt.payload.id} for ${String(d.botId)}: ${check.fields!.length} field(s) opened.` : `FAIL disclosure of ${receipt.payload.id}: ${check.message ?? "invalid"}`);
  }
  return { ok, lines };
}
