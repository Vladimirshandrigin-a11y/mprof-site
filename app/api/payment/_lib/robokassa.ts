import { createHash, timingSafeEqual } from "node:crypto";
import { SaxesParser } from "saxes";
import { PLAN_PRICING, type PaymentPlan } from "./yookassa";

const CHECKOUT = "https://auth.robokassa.ru/Merchant/Index.aspx";
const OP_STATE = "https://auth.robokassa.ru/Merchant/WebService/Service.asmx/OpStateExt";
const XML_NAMESPACE = "http://merchant.roboxchange.com/WebService/";
const KNOWN_FIELDS = new Set(["Result/Code", "State/Code", "Info/OutSum", "Info/OutCurrLabel", "Info/OpKey"]);
const MAX_RESPONSE_BYTES = 32 * 1024;

type Config = {
  merchant: string;
  password1: string;
  password2: string;
  mode: "test" | "live";
};

type Invoice = { subscriptionId: string; invId: number; plan: PaymentPlan };
type VerifiedPayment = Invoice & { paymentId: string; operationKey: string; amountKopecks: number };

export interface RobokassaOrders {
  // Allocate and persist once per existing subscription/order. Both identifiers are unique
  // within the merchant, and the store must isolate test invoices from live invoices.
  claimInvoice(order: { subscriptionId: string; userId: string; plan: PaymentPlan }): Promise<Invoice>;
  findInvoice(invId: number): Promise<Invoice | null>;
  // Commit the provider key and the existing entitlement mutation in one transaction.
  // A conflict must fail; only an identical previously committed payment is a duplicate.
  grantOnce(payment: VerifiedPayment): Promise<"granted" | "duplicate">;
}

export type VerifiedRobokassaRefund = {
  requestId: string;
  paymentId: string;
  operationKey: string;
  amountKopecks: number;
};

export interface RobokassaRefunds {
  // Only a terminal success reconciled with the provider can reach this boundary.
  applyOnce(refund: VerifiedRobokassaRefund): Promise<"applied" | "duplicate" | "manual_review">;
}

export type NpdReceipt =
  | { status: "pending" | "manual_review" }
  | { status: "confirmed"; receiptId: string };

export interface NpdReceipts {
  // One durable key per sale or verified refund; amounts are gross, in kopecks.
  reconcileSale(payment: VerifiedPayment): Promise<NpdReceipt>;
  reconcileRefund(refund: VerifiedRobokassaRefund): Promise<NpdReceipt>;
}

function hash(parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join(":"), "utf8").digest("hex");
}

function validInvId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
}

function kopecks(value: string): number | null {
  // ResultURL uses up to six decimal places; no rounding of a fractional kopeck.
  if (!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,6})?$/.test(value)) return null;
  const [rubles, fraction = ""] = value.split(".");
  if (/[^0]/.test(fraction.slice(2))) return null;
  return Number(rubles) * 100 + Number(fraction.slice(0, 2).padEnd(2, "0"));
}

function result(fields: URLSearchParams, password2: string) {
  if ([...fields.keys()].some((key) => /^shp_/i.test(key))) return null;
  const required = ["OutSum", "InvId", "SignatureValue"] as const;
  if (required.some((key) => fields.getAll(key).length !== 1)) return null;
  const outSum = fields.get("OutSum")!;
  const invoice = fields.get("InvId")!;
  const signature = fields.get("SignatureValue")!;
  const invId = Number(invoice);
  const amount = kopecks(outSum);
  if (String(invId) !== invoice || !validInvId(invId) || amount === null
    || !/^[\da-f]{64}$/i.test(signature)) return null;
  const expected = Buffer.from(hash([outSum, invoice, password2]), "hex");
  if (!timingSafeEqual(Buffer.from(signature, "hex"), expected)) return null;
  return { invId, amount };
}

function operationFields(xml: string) {
  const parser = new SaxesParser({ xmlns: true });
  const fields = new Map<string, string>();
  const path: string[] = [];
  let current: string | undefined;
  parser.on("doctype", () => { throw new Error("Unexpected Robokassa XML doctype"); });
  parser.on("opentag", (tag) => {
    if (!path.length && (tag.local !== "OperationStateResponse" || tag.uri !== XML_NAMESPACE)) {
      throw new Error("Unexpected Robokassa XML root");
    }
    if (current) throw new Error("Unexpected nested Robokassa XML field");
    path.push(tag.uri === XML_NAMESPACE ? tag.local : "");
    const key = path.slice(1).join("/");
    if (KNOWN_FIELDS.has(key)) {
      if (fields.has(key)) throw new Error("Duplicate Robokassa XML field");
      fields.set(key, "");
      current = key;
    }
  });
  parser.on("text", (value) => {
    if (current) fields.set(current, fields.get(current) + value);
  });
  parser.on("closetag", () => {
    current = undefined;
    path.pop();
  });
  parser.write(xml).close();
  return fields;
}

async function readResponse(response: Response): Promise<string> {
  if (!response.ok || !response.body) throw new Error("Robokassa status unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let xml = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) throw new Error("Robokassa response too large");
      xml += decoder.decode(value, { stream: true });
    }
    return xml + decoder.decode();
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error("Invalid Robokassa response body");
  } finally {
    reader.releaseLock();
  }
}

export function createRobokassaAdapter(config: Config, orders: RobokassaOrders, request = fetch) {
  if (!/^[\w.-]{1,80}$/.test(config.merchant) || !config.password1 || !config.password2
    || config.password1 === config.password2) throw new Error("Invalid Robokassa configuration");
  const { merchant, password1, password2, mode } = config;
  return {
    async createCheckout(order: { subscriptionId: string; userId: string; plan: PaymentPlan }) {
      const invoice = await orders.claimInvoice(order);
      if (!validInvId(invoice.invId) || invoice.plan !== order.plan || invoice.subscriptionId !== order.subscriptionId) {
        throw new Error("Robokassa invoice binding mismatch");
      }
      const pricing = PLAN_PRICING[invoice.plan];
      const outSum = pricing.amount.toFixed(2);
      const checkout = new URL(CHECKOUT);
      checkout.search = new URLSearchParams({
        MerchantLogin: merchant,
        OutSum: outSum,
        InvId: String(invoice.invId),
        Description: pricing.description.replace(/[—()]/g, "").replace(/ +/g, " "),
        SignatureValue: hash([merchant, outSum, invoice.invId, password1]),
      }).toString();
      if (mode === "test") checkout.searchParams.set("IsTest", "1");
      return checkout;
    },
    async confirmResult(fields: URLSearchParams): Promise<
      { status: "rejected" | "retry" | "test_only" } | { status: "ack"; body: string }
    > {
      const notice = result(fields, password2);
      if (!notice) return { status: "rejected" };
      const invoice = await orders.findInvoice(notice.invId);
      if (!invoice || invoice.invId !== notice.invId || notice.amount !== PLAN_PRICING[invoice.plan].amount * 100) {
        return { status: "rejected" };
      }
      // OpStateExt doesn't support sandbox. A sandbox signature never grants paid rights.
      if (mode === "test") return { status: "test_only" };

      const response = await request(OP_STATE, {
        method: "POST",
        body: new URLSearchParams({
          MerchantLogin: merchant,
          InvoiceID: String(notice.invId),
          Signature: hash([merchant, notice.invId, password2]),
        }),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
      const state = operationFields(await readResponse(response));
      if (state.get("Result/Code")?.trim() !== "0" || state.get("State/Code")?.trim() !== "100") {
        return { status: "retry" };
      }
      const amount = kopecks(state.get("Info/OutSum")?.trim() ?? "");
      const operationKey = state.get("Info/OpKey")?.trim();
      if (amount !== notice.amount || state.get("Info/OutCurrLabel")?.trim() !== "RUB"
        || !operationKey || !/^[A-Za-z0-9_-]{1,128}$/.test(operationKey)) return { status: "rejected" };

      const committed = await orders.grantOnce({
        ...invoice,
        paymentId: `robokassa:${merchant}:${notice.invId}`,
        operationKey,
        amountKopecks: amount,
      });
      if (committed !== "granted" && committed !== "duplicate") throw new Error("Unknown Robokassa grant outcome");
      return { status: "ack", body: `OK${notice.invId}` };
    },
  };
}
