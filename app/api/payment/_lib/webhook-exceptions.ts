import type { SupabaseClient } from "@supabase/supabase-js";

type VerifiedException = {
  shop_id: string;
  event: "payment.succeeded" | "payment.canceled" | "payment.waiting_for_capture" | "refund.succeeded";
  object_id: string;
  payment_id: string;
  amount: { value: string; currency: string };
  reason: string;
};

const REASONS = new Set([
  "subscription_not_found", "payment_mismatch", "plan_mismatch", "subscription_mismatch",
  "amount_mismatch", "refund_payment_mismatch", "refund_verification_failed",
  "refund_processing_failed", "grant_failed", "cancel_failed", "migration_missing",
  "db_error", "legacy_payment_unbound", "waiting_for_capture",
]);

export async function recordVerifiedException(admin: SupabaseClient, event: VerifiedException): Promise<boolean> {
  const { amount, reason, ...identity } = event;
  const { error } = await admin.from("yookassa_webhook_exceptions").upsert({
    ...identity,
    amount: /^(0|[1-9]\d{0,13})(?:\.\d{1,2})?$/.test(amount.value) ? amount.value : null,
    currency: /^[A-Z]{3}$/.test(amount.currency) ? amount.currency : null,
    reason: REASONS.has(reason) ? reason : "business_rejected",
  }, { onConflict: "shop_id,event,object_id", ignoreDuplicates: true });

  return !error;
}
