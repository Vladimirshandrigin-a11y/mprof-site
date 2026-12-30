import { createHash, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PAYMENT_INTENT_ID } from "../../_lib/payment-intent";
import { getRobokassaRefundState, requestRobokassaRefund } from "../../_lib/robokassa-refunds";
import { robokassaConfig } from "../../_lib/robokassa-store";
import { getSupabaseAdmin } from "../../_lib/supabase-admin";

export const runtime = "nodejs";

const send = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function authenticated(request: Request): boolean {
  const configured = process.env.ROBOKASSA_REFUNDS_OPERATOR_TOKEN;
  const supplied = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1];
  if (!configured || !/^[A-Za-z0-9_-]{32,128}$/.test(configured) || !supplied) return false;
  const digest = (secret: string) => createHash("sha256").update(secret).digest();
  return timingSafeEqual(digest(supplied), digest(configured));
}

async function applyVerifiedRefund(db: SupabaseClient, id: string, requestId: string) {
  const applied = await db.rpc("apply_robokassa_refund", { p_id: id, p_request_id: requestId });
  if (applied.error || applied.data?.ok !== true) return send(503, { ok: false, code: "refund_processing_unavailable" });
  return send(200, { ok: true, state: "finished", outcome: applied.data.outcome });
}

export async function POST(request: Request) {
  if (process.env.MPROF_PAYMENT_CUTOVER_HOLD === "true") return send(503, { ok: false, code: "maintenance" });
  if (!authenticated(request)) return send(401, { ok: false, code: "unauthorized" });

  const config = robokassaConfig();
  const db = getSupabaseAdmin();
  if (!config || config.mode !== "live" || !db) return send(503, { ok: false, code: "refunds_unavailable" });

  let operation: { id?: unknown; action?: unknown; invId?: unknown; amountKopecks?: unknown };
  try { operation = await request.json(); } catch { return send(400, { ok: false, code: "invalid_request" }); }
  if (!operation || typeof operation.id !== "string" || !PAYMENT_INTENT_ID.test(operation.id)) {
    return send(400, { ok: false, code: "invalid_operation" });
  }
  const id = operation.id.toLowerCase();

  if (operation.action === "request") {
    const password3 = process.env.ROBOKASSA_PASSWORD3;
    if (!password3 || [config.password1, config.password2, process.env.ROBOKASSA_TEST_PASSWORD1,
      process.env.ROBOKASSA_TEST_PASSWORD2].includes(password3) || process.env.ROBOKASSA_REFUNDS_ENABLED !== "true"
      || process.env.ROBOKASSA_NPD_READY !== "true") {
      return send(503, { ok: false, code: "refund_requests_unavailable" });
    }
    const { invId, amountKopecks } = operation;
    if (typeof invId !== "number" || !Number.isInteger(invId) || invId < 1 || invId > 2_147_483_647
      || typeof amountKopecks !== "number" || !Number.isInteger(amountKopecks) || amountKopecks < 1 || amountKopecks > 44900) {
      return send(400, { ok: false, code: "invalid_amount_or_invoice" });
    }

    const reserved = await db.rpc("begin_robokassa_refund", {
      p_id: id, p_inv_id: invId, p_merchant: config.merchant, p_amount_kopecks: amountKopecks,
    });
    if (reserved.error) return send(503, { ok: false, code: "refund_reservation_unavailable" });
    if (!reserved.data) return send(409, { ok: false, code: "refund_conflict" });
    if (reserved.data.action === "existing") return send(200, { ok: true, state: reserved.data.state });
    if (reserved.data.action !== "send" || typeof reserved.data.op_key !== "string"
      || !Number.isInteger(reserved.data.payment_amount)) return send(503, { ok: false, code: "reconciliation_required" });

    // A failure from this point leaves the reservation in place. A retry cannot
    // make a second network request, even if the first HTTP response was lost.
    const requested = await requestRobokassaRefund({
      opKey: reserved.data.op_key, paymentAmountKopecks: reserved.data.payment_amount, amountKopecks,
    }, password3).catch(() => ({ kind: "uncertain" as const }));
    const recorded = await db.from("robokassa_refund_requests").update({
      state: requested.kind, request_id: requested.kind === "requested" ? requested.requestId : null,
    }).eq("id", id).eq("state", "creating").select("id").maybeSingle();

    if (recorded.error || !recorded.data || requested.kind === "uncertain") {
      return send(503, { ok: false, code: "reconciliation_required" });
    }
    if (requested.kind === "rejected") return send(409, { ok: false, state: "rejected" });
    return send(202, { ok: true, state: "requested" });
  }

  if (operation.action !== "reconcile") return send(400, { ok: false, code: "invalid_action" });
  const saved = await db.from("robokassa_refund_requests")
    .select("request_id, amount_kopecks, state, inv_id").eq("id", id).maybeSingle();
  if (saved.error) return send(503, { ok: false, code: "refund_lookup_unavailable" });
  if (!saved.data) return send(404, { ok: false, code: "unknown_refund" });
  const invoice = await db.from("robokassa_invoices").select("inv_id")
    .eq("inv_id", saved.data.inv_id).eq("merchant", config.merchant).eq("mode", "live").maybeSingle();
  if (invoice.error) return send(503, { ok: false, code: "refund_lookup_unavailable" });
  if (!invoice.data) return send(404, { ok: false, code: "unknown_refund" });
  const { request_id: requestId, amount_kopecks: amountKopecks, state } = saved.data;
  if (state === "finished" && typeof requestId === "string") return applyVerifiedRefund(db, id, requestId);
  if (state === "canceled" || state === "rejected") return send(200, { ok: true, state });
  if (state !== "requested" || typeof requestId !== "string") {
    return send(409, { ok: false, code: "reconciliation_required" });
  }

  const verified = await getRobokassaRefundState({ requestId, amountKopecks });
  if (verified === "unverified") return send(503, { ok: false, code: "refund_verification_unavailable" });
  if (verified === "processing") return send(202, { ok: true, state: "requested" });
  if (verified === "canceled") {
    const updated = await db.from("robokassa_refund_requests").update({ state: "canceled" })
      .eq("id", id).eq("request_id", requestId).eq("state", "requested").select("id").maybeSingle();
    return updated.error || !updated.data
      ? send(409, { ok: false, code: "reconciliation_required" })
      : send(200, { ok: true, state: "canceled" });
  }

  return applyVerifiedRefund(db, id, requestId);
}
