// Read-only, authenticated legacy status lookups for historical notifications only.
const YOOKASSA_API = "https://api.yookassa.ru/v3";
const REQUEST_TIMEOUT_MS = 20000;

// Только чтение прежних операций по подтверждённым уведомлениям.
export function isYooKassaConfigured(): boolean {
  return getConfig() !== null;
}

function getConfig(): { shopId: string; secretKey: string } | null {
  const shopId = process.env.YOOKASSA_SHOP_ID;
  const secretKey = process.env.YOOKASSA_SECRET_KEY;
  if (!shopId || !secretKey) return null;
  return { shopId, secretKey };
}

// getYooKassaPayment — АВТОРИТЕТНОЕ состояние платежа.
//
// Webhook НЕ доверяет телу уведомления (его может подделать кто угодно). Он берёт
// из тела только payment.id и перепроверяет факт оплаты здесь — прямым GET к API
// ЮKassa под Basic-auth. Возвращает нормализованный объект (status / paid / amount
// / metadata), по которому webhook решает, активировать ли подписку.
// ============================================================================
export interface YooKassaPayment {
  id: string;
  /** "pending" | "waiting_for_capture" | "succeeded" | "canceled". */
  status: string;
  /** true только когда деньги реально захвачены. */
  paid: boolean;
  amount: { value: string; currency: string };
  metadata: Record<string, string>;
  confirmationUrl?: string;
}

export function normalizePayment(value: unknown): YooKassaPayment | null {
  if (!value || typeof value !== "object") return null;
  const data = value as { id?: unknown; status?: unknown; paid?: unknown;
    amount?: { value?: unknown; currency?: unknown }; metadata?: Record<string, string>;
    confirmation?: { confirmation_url?: unknown } };
  if (typeof data.id !== "string" || !data.id || typeof data.status !== "string"
    || !["pending", "waiting_for_capture", "succeeded", "canceled"].includes(data.status)
    || typeof data.amount?.value !== "string" || typeof data.amount?.currency !== "string") return null;
  return { id: data.id, status: data.status, paid: data.paid === true,
    amount: { value: data.amount.value, currency: data.amount.currency }, metadata: data.metadata ?? {},
    ...(typeof data.confirmation?.confirmation_url === "string" ? { confirmationUrl: data.confirmation.confirmation_url } : {}) };
}

export interface FetchPaymentResult {
  ok: boolean;
  payment?: YooKassaPayment;
  error?: string;
}

export async function getYooKassaPayment(
  paymentId: string
): Promise<FetchPaymentResult> {
  const object = await getYooKassaObject("payments", paymentId);
  const payment = normalizePayment(object);
  return payment?.id === paymentId ? { ok: true, payment } : { ok: false };
}

export interface YooKassaRefund {
  id: string;
  paymentId: string;
  amount: { value: string; currency: string };
}

export async function getYooKassaRefund(refundId: string): Promise<YooKassaRefund | null> {
  const object = await getYooKassaObject("refunds", refundId) as {
    id?: unknown;
    payment_id?: unknown;
    status?: unknown;
    amount?: { value?: unknown; currency?: unknown };
  } | null;
  if (!object || object.id !== refundId || object.status !== "succeeded"
    || typeof object.payment_id !== "string" || !object.payment_id.trim() || object.payment_id.length > 128
    || typeof object.amount?.value !== "string" || typeof object.amount?.currency !== "string") return null;
  return { id: refundId, paymentId: object.payment_id,
    amount: { value: object.amount.value, currency: object.amount.currency } };
}

async function getYooKassaObject(collection: "payments" | "refunds", id: string): Promise<unknown> {
  const cfg = getConfig();
  if (!cfg) return null;

  const auth = Buffer.from(`${cfg.shopId}:${cfg.secretKey}`).toString("base64");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${YOOKASSA_API}/${collection}/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: { Authorization: `Basic ${auth}` },
      cache: "no-store",
      signal: controller.signal,
    });

    if (!res.ok) {
      console.error("[yookassa] verification failed", collection, res.status);
      return null;
    }
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
