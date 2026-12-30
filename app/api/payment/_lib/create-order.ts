import { NextRequest, NextResponse } from "next/server";
import { PLAN_PRICING, type PaymentPlan } from "./pricing";
import { robokassaCheckoutUrl } from "./robokassa";
import { claimRobokassaInvoice, robokassaConfig } from "./robokassa-store";
import { getSupabaseAdmin } from "./supabase-admin";
import { PAYMENT_INTENT_ID } from "./payment-intent";

const NO_STORE = { "Cache-Control": "no-store" };
const response = (status: number, body: Record<string, unknown>) =>
  NextResponse.json(body, { status, headers: NO_STORE });

export async function createOrder(req: NextRequest) {
  let body: { plan?: unknown; intentId?: unknown };
  try { body = await req.json(); } catch { return response(400, { ok: false, code: "bad_request" }); }
  if (!body || (body.plan !== "single" && body.plan !== "unlimited"))
    return response(400, { ok: false, code: "invalid_plan" });
  if (typeof body.intentId !== "string" || !PAYMENT_INTENT_ID.test(body.intentId))
    return response(400, { ok: false, code: "invalid_intent" });
  const plan: PaymentPlan = body.plan;
  const intentId = body.intentId.toLowerCase();
  if (process.env.MPROF_PAYMENT_CUTOVER_HOLD === "true")
    return response(503, { ok: false, code: "checkout_unavailable" });
  const robo = robokassaConfig();
  if (process.env.MPROF_PAYMENT_PROVIDER !== "robokassa" || !robo ||
      (robo.mode === "live" && (process.env.ROBOKASSA_NPD_READY !== "true" ||
        process.env.MPROF_SALES_OPEN !== "true"))) {
    return response(503, { ok: false, code: "checkout_unavailable" });
  }
  if (robo.mode === "test" && (!process.env.ROBOKASSA_TEST_USER_ID || process.env.MPROF_SALES_OPEN === "true"))
    return response(503, { ok: false, code: "checkout_unavailable" });
  const admin = getSupabaseAdmin();
  if (!admin) return response(503, { ok: false, code: "service_role_missing" });
  const token = (req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) return response(401, { ok: false, code: "unauthorized" });
  const { data: user, error: authError } = await admin.auth.getUser(token);
  if (authError || !user.user) return response(401, { ok: false, code: "unauthorized" });
  const userId = user.user.id;
  if (robo.mode === "test" && userId !== process.env.ROBOKASSA_TEST_USER_ID)
    return response(403, { ok: false, code: "checkout_unavailable" });
  try {
    const claim = await claimRobokassaInvoice(admin, robo, userId, intentId, plan);
    if (!claim.ok) return response(409, { ok: false, code: claim.reason });
    const common = { subscriptionId: claim.invoice.subscriptionId, intentId, plan, amount: PLAN_PRICING[plan].amount };
    if (claim.paid) return response(200, { ok: true, code: "payment_succeeded", status: "succeeded", ...common });
    return response(200, { ok: true, status: "pending",
      confirmationUrl: robokassaCheckoutUrl(robo, claim.invoice).href, ...common });
  } catch {
    return response(503, { ok: false, code: "payment_intent_unavailable" });
  }
}
