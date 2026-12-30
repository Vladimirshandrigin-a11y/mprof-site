import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "../_lib/supabase-admin";
import { isYooKassaConfigured, getYooKassaPayment, getYooKassaRefund } from "../_lib/yookassa";
import { handleVerifiedPayment, handleVerifiedRefund, type Outcome } from "../_lib/webhook-core";
import { recordVerifiedException } from "../_lib/webhook-exceptions";

// ЮKassa шлёт webhook обычным POST с JSON — Node-рантайм, без кеша.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// ============================================================================
// POST /api/payment/webhook — уведомления ЮKassa о статусе платежа.
//
// БЕЗОПАСНОСТЬ (главное): телу запроса НЕ доверяем. Кто угодно может отправить
// сюда поддельный `payment.succeeded`. Поэтому из тела берём ТОЛЬКО payment.id
// (указатель — какой платёж проверять) и перезапрашиваем платёж напрямую у API
// ЮKassa (GET /v3/payments/{id}, Basic-auth). Активируем подписку, только если
// АВТОРИТЕТНЫЙ ответ ЮKassa подтверждает все условия:
//   • status === "succeeded";
//   • paid === true (деньги реально захвачены);
//   • amount.value === цена тарифа на сервере (PLAN_PRICING) и currency === RUB;
//   • metadata.plan (ЕСЛИ присутствует) совпадает с sub.plan из БД — это лишь
//     мягкая доп. сверка; источник правды о тарифе — сама запись subscriptions,
//     найденная по provider_payment_id / metadata.subscription_id.
//
// Что делает подтверждённый платёж (single / unlimited / canceled) и защита от
// повторов — в ../_lib/webhook-core.ts. Безлимит продлевается ОДНОЙ транзакцией
// БД (public.grant_unlimited_payment): +30 дней к оплаченному сроку, один платёж —
// одна выдача.
//
// Коды ответов: не смогли проверить платёж (сеть/5xx/404 у ЮKassa) → 502, чтобы
// ЮKassa повторила уведомление и реальная оплата не потерялась. Проверили, но
// условия не сошлись → сохраняем подтверждённое исключение без выдачи прав.
// Для неразрешённого исключения возвращаем статус без ACK. Повтор уже
// проведённой операции безопасен благодаря существующим транзакциям RPC.
// ============================================================================

// Из тела берём ТОЛЬКО object.id — указатель на платёж. Статус/сумму/план НЕ
// читаем из тела (его могли подделать); всё это берётся из API ЮKassa ниже.
type Notification = {
  type?: unknown;
  event?: unknown;
  object?: { id?: unknown };
};
const NO_STORE = { "Cache-Control": "no-store" } as const;
const PAYMENT_EVENTS = new Set(["payment.succeeded", "payment.canceled", "payment.waiting_for_capture"]);
const OBJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export async function POST(req: NextRequest) {
  // Retain the old verification path for historical liabilities, disabled by default.
  if (process.env.MPROF_PAYMENT_CUTOVER_HOLD === "true" || process.env.MPROF_LEGACY_RECONCILIATION !== "enabled") {
    return NextResponse.json({ ok: false, code: "legacy_disabled" }, { status: 503, headers: NO_STORE });
  }
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "bad_json" }, { status: 400, headers: NO_STORE });
  }

  const body = rawBody !== null && typeof rawBody === "object" && !Array.isArray(rawBody)
    ? rawBody as Notification : null;
  if (!body || body.type !== "notification" || typeof body.event !== "string") {
    return NextResponse.json({ ok: false, error: "invalid_notification" }, { status: 400, headers: NO_STORE });
  }
  const isRefund = body.event === "refund.succeeded";
  if (!isRefund && !PAYMENT_EVENTS.has(body.event)) {
    return NextResponse.json({ ok: false, error: "unsupported_notification" }, { status: 400, headers: NO_STORE });
  }
  const objectId = body.object?.id;
  if (typeof objectId !== "string" || !OBJECT_ID.test(objectId)) {
    return NextResponse.json(
      { ok: false, error: "invalid_notification" },
      { status: 400, headers: NO_STORE }
    );
  }

  // Без ключей ЮKassa проверить платёж невозможно — ничего не активируем.
  const shopId = process.env.YOOKASSA_SHOP_ID;
  if (!shopId || !isYooKassaConfigured()) {
    return NextResponse.json(
      { ok: false, error: "yookassa_not_configured" },
      { status: 503, headers: NO_STORE }
    );
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json(
      { ok: false, error: "service_role_missing" },
      { status: 500, headers: NO_STORE }
    );
  }

  // An incoming refund identifies a refund object. Its payment ID, amount and
  // status come from authenticated GETs to ЮKassa, never the webhook body.
  const refund = isRefund ? await getYooKassaRefund(objectId) : null;
  if (isRefund && !refund) {
    return NextResponse.json({ ok: false, error: "refund_verification_failed" }, { status: 502, headers: NO_STORE });
  }
  const paymentId = refund?.paymentId ?? objectId;

  // АВТОРИТЕТНАЯ перепроверка: запрашиваем платёж напрямую у ЮKassa по id из тела.
  const verify = await getYooKassaPayment(paymentId);
  if (!verify.ok || !verify.payment || verify.payment.id !== paymentId) {
    // Не смогли проверить (сеть / 5xx / 404). 502 → ЮKassa повторит уведомление,
    // реальная оплата не потеряется. Активация НЕ происходит.
    // eslint-disable-next-line no-console
    console.error("[payment/webhook] verification failed", {
      reason: verify.payment && verify.payment.id !== paymentId ? "payment_id_mismatch" : "provider_unavailable",
    });
    return NextResponse.json(
      { ok: false, error: "verification_failed" },
      { status: 502, headers: NO_STORE }
    );
  }

  const payment = verify.payment;
  // A hold can have paid=true. Only succeeded can grant rights.
  const waiting = !refund && body.event === "payment.waiting_for_capture"
    && payment.status === "waiting_for_capture";
  if (!refund && !waiting && payment.status !== "canceled" && !(payment.status === "succeeded" && payment.paid)) {
    return NextResponse.json({ ok: false, error: "payment_not_confirmed" }, { status: 409, headers: NO_STORE });
  }

  const outcome: Outcome = waiting
    ? { http: 200, body: { ok: true, reason: "waiting_for_capture" } }
    : refund
      ? await handleVerifiedRefund(admin, refund, payment)
      : await handleVerifiedPayment(admin, payment);

  if (!waiting && outcome.http === 200 && outcome.body.ok === true && !outcome.body.ignored) {
    return NextResponse.json(outcome.body, { status: 200, headers: NO_STORE });
  }

  const reason = String(outcome.body.reason ?? outcome.body.error ?? "business_rejected");
  const event = refund ? "refund.succeeded" : waiting ? "payment.waiting_for_capture"
    : payment.status === "canceled" ? "payment.canceled" : "payment.succeeded";
  const recorded = await recordVerifiedException(admin, {
    shop_id: shopId,
    event,
    object_id: objectId,
    payment_id: payment.id,
    amount: refund?.amount ?? payment.amount,
    reason,
  });
  if (!recorded && outcome.http !== 200) {
    return NextResponse.json(outcome.body, { status: outcome.http, headers: NO_STORE });
  }
  if (!recorded) {
    return NextResponse.json({ ok: false, error: "event_record_failed" }, { status: 503, headers: NO_STORE });
  }

  const status = waiting ? 200 : outcome.http !== 200 ? outcome.http
    : reason === "subscription_not_found" ? 503 : 422;
  const response = waiting || outcome.http !== 200 ? outcome.body : { ok: false, reason };
  return NextResponse.json(response, { status, headers: NO_STORE });
}
