import { createHash, timingSafeEqual } from "node:crypto";

export const resultPath = "/api/payment/robokassa/result";
export const formType = "application/x-www-form-urlencoded";
export const maxBytes = 4096;
export const unavailable = { status: 503, body: "retry" };
const reject = { status: 400, body: "invalid_notification" };
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// One window, two positive invoices and two negative controls. Never recycle these IDs.
export function register({ single, unlimited, cancelSingle, cancelUnlimited }) {
  const invoices = new Map();
  for (const [id, amount, payable] of [
    [single, 149, true], [unlimited, 449, true],
    [cancelSingle, 149, false], [cancelUnlimited, 449, false],
  ]) {
    if (!Number.isInteger(id) || id < 1_000_000_000 || id > 2_147_483_647 || invoices.has(id)) {
      throw new Error("Invalid QA reservation");
    }
    invoices.set(id, Object.freeze({ id, amount, payable, mode: "test" }));
  }
  return id => invoices.get(id);
}

export function verifier(password2) {
  if (typeof password2 !== "string" || !password2 || /[:\s]/.test(password2)) {
    throw new Error("Invalid verification credential");
  }
  return ({ sum, id, signature }) => {
    const expected = createHash("sha256").update([sum, id, password2].join(":")).digest();
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
  };
}

function parse(bytes) {
  if (!bytes.length || bytes.length > maxBytes) return null;
  let raw;
  try { raw = decoder.decode(bytes); } catch { return null; }
  if (/%(?![\da-f]{2})/i.test(raw)) return null;
  const fields = new URLSearchParams(raw);
  const seen = new Set();
  for (const [key, value] of fields) {
    const lower = key.toLowerCase();
    if (seen.has(lower) || lower.startsWith("shp_") || !/^[\w.-]+$/.test(key)
        || /[\u0000\uFFFD]/u.test(value)) return null;
    seen.add(lower);
  }
  const id = Number(fields.get("InvId"));
  const sum = fields.get("OutSum");
  const signature = fields.get("SignatureValue");
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 || String(id) !== fields.get("InvId")
      || !sum || !/^(?:0|[1-9]\d{0,9})(?:\.\d{1,6})?$/.test(sum)
      || /[^0]/.test((sum.split(".")[1] ?? "").slice(2))
      || !signature || !/^[\da-f]{64}$/i.test(signature)) return null;
  // This flag isn't signed. Only use it to reject contradictions.
  const mode = fields.get("IsTest");
  if ((seen.has("istest") && mode === null) || (mode !== null && !["0", "1"].includes(mode))) return null;
  return { id, sum, signature, mode };
}

export function classify({ invoices, testKey, liveKey, retired = false }) {
  if (typeof invoices !== "function" || typeof retired !== "boolean"
      || (retired && (testKey !== undefined || liveKey === undefined))) {
    throw new Error("Invalid dispatch mode");
  }
  const test = retired ? undefined : verifier(testKey);
  const live = liveKey === undefined ? undefined : verifier(liveKey);
  if (liveKey === testKey) throw new Error("Credentials must be independent");
  return bytes => {
    const notice = parse(bytes);
    if (!notice) return null;
    const invoice = invoices(notice.id);
    const isTest = test?.(notice) ?? false;
    const isLive = live?.(notice) ?? false;
    if (isTest && !isLive && invoice?.mode === "test" && invoice.payable
        && invoice.amount === Number(notice.sum) && notice.mode !== "0") {
      // Only a signed synthetic tuple crosses into QA. Never forward provider metadata.
      const body = new URLSearchParams({
        InvId: String(notice.id), OutSum: notice.sum, SignatureValue: notice.signature,
      });
      return { invoice, body: Buffer.from(body.toString()), target: "test" };
    }
    if (isLive && !isTest && !invoice && notice.mode !== "1") {
      return { target: "live", body: bytes, id: notice.id };
    }
    return null;
  };
}

export function dispatcher(config, { qa, live }) {
  const route = classify(config);
  if ((config.retired && qa) || (!config.retired && !qa)) throw new Error("QA binding mismatch");
  if (!!live !== (config.liveKey !== undefined)) throw new Error("Live binding mismatch");
  return async bytes => {
    try {
      const match = route(bytes);
      if (!match) return reject;
      // No exceptions, timeouts, redirects or invalid QA acks fall through to live.
      if (match.target === "live") {
        const reply = await live(match.body);
        if (reply.status === 200 && reply.body !== "OK" + match.id) return unavailable;
        if (reply.status === 200 || reply.status === 503) return reply;
        return reply.status === 400 ? reject : unavailable;
      }
      const ack = await qa(match.body);
      if (ack.status !== 200 || ack.body !== "OK" + match.invoice.id) return unavailable;
      return ack;
    } catch {
      return unavailable;
    }
  };
}
