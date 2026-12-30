import type { SupabaseClient } from "@supabase/supabase-js";
import { type RobokassaConfig, type RobokassaInvoice, type RobokassaOrders } from "./robokassa";
import type { PaymentPlan } from "./pricing";

export function robokassaConfig(): RobokassaConfig | null {
  const merchant = process.env.ROBOKASSA_MERCHANT_LOGIN;
  const mode = process.env.ROBOKASSA_MODE;
  if (!merchant || !/^[\w.-]{1,80}$/.test(merchant) || (mode !== "live" && mode !== "test")) return null;
  const password1 = mode === "test" ? process.env.ROBOKASSA_TEST_PASSWORD1 : process.env.ROBOKASSA_PASSWORD1;
  const password2 = mode === "test" ? process.env.ROBOKASSA_TEST_PASSWORD2 : process.env.ROBOKASSA_PASSWORD2;
  if (!password1 || !password2 || password1 === password2
    || /[:\s]/.test(password1) || /[:\s]/.test(password2)) return null;
  const otherPair = mode === "test"
    ? [process.env.ROBOKASSA_PASSWORD1, process.env.ROBOKASSA_PASSWORD2]
    : [process.env.ROBOKASSA_TEST_PASSWORD1, process.env.ROBOKASSA_TEST_PASSWORD2];
  if (otherPair.includes(password1) || otherPair.includes(password2)) return null;
  return { merchant, mode, password1, password2 };
}

type Claim = { ok: true; invoice: RobokassaInvoice; paid: boolean } | { ok: false; reason: string };

export async function claimRobokassaInvoice(
  db: SupabaseClient, config: RobokassaConfig, userId: string, intentId: string, plan: PaymentPlan,
): Promise<Claim> {
  const { data, error } = await db.rpc("claim_robokassa_invoice", {
    p_user_id: userId, p_intent_id: intentId, p_plan: plan, p_merchant: config.merchant, p_mode: config.mode,
  });
  if (error || !data) throw new Error("Robokassa invoice unavailable");
  if (data.ok !== true) return { ok: false, reason: data.reason === "reconciliation_required"
    ? data.reason : "intent_conflict" };
  if (!Number.isInteger(data.inv_id) || typeof data.subscription_id !== "string" || data.plan !== plan
    || typeof data.paid !== "boolean") throw new Error("Unexpected Robokassa invoice");

  return { ok: true, paid: data.paid, invoice: {
    invId: data.inv_id, subscriptionId: data.subscription_id, plan,
  } };
}

export function robokassaResultStore(db: SupabaseClient, config: RobokassaConfig): RobokassaOrders {
  return {
    async findInvoice(invId) {
      const { data, error } = await db.from("robokassa_invoices")
        .select("subscription_id").eq("inv_id", invId).eq("merchant", config.merchant).eq("mode", config.mode).maybeSingle();
      if (error) throw new Error("Robokassa invoice lookup failed");
      if (!data) return null;

      const intent = await db.from("payment_intents").select("plan").eq("subscription_id", data.subscription_id).maybeSingle();
      if (intent.error) throw new Error("Robokassa order lookup failed");
      const plan = intent.data?.plan;
      if (plan !== "single" && plan !== "unlimited") return null;
      return { invId, subscriptionId: data.subscription_id, plan };
    },
    async grantOnce(payment) {
      const { data, error } = await db.rpc("grant_robokassa_payment", {
        p_inv_id: payment.invId, p_merchant: config.merchant, p_subscription_id: payment.subscriptionId,
        p_op_key: payment.operationKey, p_amount_kopecks: payment.amountKopecks,
      });
      if (error || data?.ok !== true || typeof data.granted !== "boolean") {
        throw new Error("Robokassa entitlement grant unavailable");
      }
      return data.granted ? "granted" : "duplicate";
    },
  };
}
