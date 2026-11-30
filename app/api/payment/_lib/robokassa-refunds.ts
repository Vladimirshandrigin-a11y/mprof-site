import { createHmac } from "node:crypto";

const REFUND_API = "https://services.robokassa.ru/RefundService/Refund/";
const MAX_RESPONSE_BYTES = 8 * 1024;
const REQUEST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const OP_KEY = /^[A-Za-z0-9_-]{1,128}$/;

export type RobokassaRefundIntent = {
  opKey: string;
  paymentAmountKopecks: number;
  amountKopecks: number;
};

export type RobokassaRefundRequestResult =
  | { kind: "requested"; requestId: string }
  | { kind: "rejected" }
  | { kind: "uncertain" };

export type RobokassaRefundState = "finished" | "processing" | "canceled" | "unverified";

function validAmount(amount: number) {
  return Number.isInteger(amount) && amount > 0 && amount < 1_000_000_000_000;
}

async function refundResponse(response: Response): Promise<Record<string, unknown> | null> {
  if (!response.ok || !response.body) return null;

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let raw = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) return null;
      raw += decoder.decode(value, { stream: true });
    }
    const body: unknown = JSON.parse(raw + decoder.decode());
    return body && typeof body === "object" && !Array.isArray(body)
      ? body as Record<string, unknown> : null;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Refund/Create accepts a compact JWT and has no documented idempotency key.
// Reserve the local operation before calling this once. An uncertain result requires reconciliation.
export async function requestRobokassaRefund(
  { opKey, paymentAmountKopecks, amountKopecks }: RobokassaRefundIntent,
  password3: string,
  request = fetch,
): Promise<RobokassaRefundRequestResult> {
  if (!password3 || !OP_KEY.test(opKey) || !validAmount(paymentAmountKopecks)
    || !validAmount(amountKopecks) || amountKopecks > paymentAmountKopecks) {
    throw new Error("Invalid Robokassa refund intent");
  }

  // This transfers money only. InvoiceItems and any NPD receipt work are separate.
  const payload = amountKopecks === paymentAmountKopecks
    ? { OpKey: opKey }
    : { OpKey: opKey, RefundSum: amountKopecks / 100 };
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const unsigned = `${header}.${claims}`;
  const signature = createHmac("sha256", password3).update(unsigned).digest("base64url");

  try {
    const body = await refundResponse(await request(`${REFUND_API}Create`, {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=UTF-8" },
      body: `${unsigned}.${signature}`,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    }));
    if (body?.success === true && typeof body.requestId === "string" && REQUEST_ID.test(body.requestId)) {
      return { kind: "requested", requestId: body.requestId.toLowerCase() };
    }
    if (body?.success === false && (body.requestId === null || body.requestId === undefined)) {
      return { kind: "rejected" };
    }
  } catch {
    // The network response does not prove whether the refund was created.
  }
  return { kind: "uncertain" };
}

// GetState supplies no order or operation key. Read the request ID and amount from the
// persisted association made on refund creation, never directly from the buyer.
export async function getRobokassaRefundState(
  { requestId, amountKopecks }: { requestId: string; amountKopecks: number },
  request = fetch,
): Promise<RobokassaRefundState> {
  if (!REQUEST_ID.test(requestId) || !validAmount(amountKopecks)) return "unverified";

  const url = new URL(`${REFUND_API}GetState`);
  url.searchParams.set("id", requestId);
  try {
    const body = await refundResponse(await request(url.toString(), {
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    }));
    if (typeof body?.requestId !== "string" || body.requestId.toLowerCase() !== requestId.toLowerCase()
      || body.amount !== amountKopecks / 100) return "unverified";
    if (body.label === "finished" || body.label === "processing" || body.label === "canceled") return body.label;
  } catch {
    // An unavailable or malformed provider response cannot confirm a terminal refund.
  }
  return "unverified";
}
