import { createHash } from "node:crypto";
import type { RealizationFetchResult, RealizationRow, RealizationSourceError } from "./realization";

const API = "https://api-seller.ozon.ru";
const REPORTS = "/v1/report/finance/realization";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const JOB_TTL_MS = 15 * 60_000;
const POLL_INTERVAL_MS = 45_000;
const MAX_JOBS = 64;
const FORMATS = [
  { create: "number/create", type: "finance_realization_number" },
  { create: "number/posting/create", type: "finance_realization_number_posting" },
] as const;

export type NumberedRealizationError =
  | "realization_period_unavailable"
  | "realization_report_missing"
  | "realization_reports_ambiguous"
  | "realization_pending"
  | "realization_no_activity"
  | "realization_incomplete";

type Failure = Extract<RealizationFetchResult, { ok: false }>;
type NumberedResult = Failure | (Extract<RealizationFetchResult, { ok: true }> & {
  evidence: {
    documentNumber: string | null;
    issueDate: string;
    versionBasis: "document_number_and_issue_date";
    detailRowCount: number;
    uniqueSkuCount: number;
    skuTotalsSha256: string;
  };
});
type Period = { from: string; to: string };
type ReportIdentity = Period & { number: string };
type ExportIdentity = { fingerprint: string; issueDate: string };
type Job = {
  expiresAt: number;
  nextCheckAt: number;
  exportCodes?: string[];
  exports?: { identity: ExportIdentity; link: string }[];
  running?: Promise<NumberedResult>;
};
const jobs = new Map<string, Job>();

class ReportError extends Error {
  constructor(readonly code: RealizationSourceError, readonly retryMs?: number) {
    super(code);
  }
}

const bad = () => new ReportError("realization_incomplete");

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad();
  return input as Record<string, unknown>;
}

function dateKey(input: unknown): string | null {
  const m = typeof input === "string" ? /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(input) : null;
  if (!m) return null;
  const key = [m[1], m[2].padStart(2, "0"), m[3].padStart(2, "0")].join("-");
  const date = new Date(key + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === key ? key : null;
}

function monthPeriod(year: number, month: number): Period {
  const from = dateKey([year, month, 1].join("-"));
  if (!from || year < 2000) throw new ReportError("realization_period_unavailable");
  const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(Date.now());
  // Keep the application's existing close date before looking up the document.
  const closes = new Date(Date.UTC(year, month, 8)).toISOString().slice(0, 10);
  if (today < closes) throw new ReportError("realization_period_unavailable");
  return { from, to };
}

async function post(
  path: string, body: object, headers: Record<string, string>, deadline: number
): Promise<Record<string, unknown>> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ReportError("deadline");
  const res = await fetch(API + path, {
    method: "POST", body: JSON.stringify(body), headers, cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(remaining),
  });
  if (res.status === 429) {
    const value = res.headers.get("retry-after");
    const delay = value && /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? "") - Date.now();
    if (!Number.isFinite(delay)) throw new ReportError("rate_limited", POLL_INTERVAL_MS);
    throw new ReportError("rate_limited", Math.max(POLL_INTERVAL_MS, delay));
  }
  if (res.status === 401) throw new ReportError("invalid_key");
  if (res.status === 403) throw new ReportError("forbidden");
  if (!res.ok) throw new ReportError("unavailable");
  return object(await res.json());
}

function string(input: unknown): string {
  if (typeof input !== "string" || !input.trim()) throw bad();
  return input.trim();
}

function oneReport(payload: Record<string, unknown>, period: Period): ReportIdentity {
  // The documented response is a list for the requested interval, with no continuation.
  if (Object.keys(payload).some(key => key !== "reports") || !Array.isArray(payload.reports)) throw bad();
  if (payload.reports.length === 0) throw new ReportError("realization_report_missing");
  if (payload.reports.length !== 1) throw new ReportError("realization_reports_ambiguous");
  const item = object(payload.reports[0]);
  if (dateKey(item.from) !== period.from || dateKey(item.to) !== period.to) throw bad();
  return { ...period, number: string(item.number) };
}

function exportMetadata(info: Record<string, unknown>, report: ReportIdentity) {
  if (!Array.isArray(info.additional_data)) throw bad();
  const metadata = new Map<string, unknown>();
  for (const value of info.additional_data) {
    const field = object(value);
    const key = string(field.key);
    if (metadata.has(key)) throw bad();
    metadata.set(key, field.value);
  }
  const issued = dateKey(metadata.get("DocDate"));
  if (metadata.get("Number") !== report.number || dateKey(metadata.get("StartDate")) !== report.from ||
      dateKey(metadata.get("StopDate")) !== report.to || !issued || issued < report.to) throw bad();
  // Report number identifies the document. The generated job code identifies
  // only an export, so the two formats must have distinct job codes.
  return {
    fingerprint: JSON.stringify([report.number, report.from, report.to, issued,
      string(metadata.get("ReceiverInn")), string(metadata.get("CurrencySysName"))]),
    issueDate: issued,
  };
}

async function download(link: unknown, deadline: number): Promise<string> {
  const url = new URL(string(link));
  if (url.origin !== "https://ir.ozone.ru" || url.username || url.password || url.hash) throw bad();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new ReportError("deadline");
  // The download URL authorizes the file, so never forward seller credentials.
  const response = await fetch(url, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(remaining),
  });
  const length = Number(response.headers.get("content-length"));
  if (response.status !== 200 || response.headers.has("content-range") || !response.body ||
      !Number.isSafeInteger(length) || length < 1 || length > MAX_FILE_BYTES) throw bad();
  const reader = response.body.getReader();
  const output = Buffer.alloc(length);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > length) throw bad();
      output.set(value, offset);
      offset += value.length;
    }
  } finally {
    if (offset !== length) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (offset !== length) throw bad();
  return new TextDecoder("utf-8", { fatal: true }).decode(output);
}

const REQUIRED_COLUMNS = [
  "row_number", "item_offer_id", "item_sku", "item_barcode", "item_name",
  "delivery_commission_quantity", "delivery_commission_amount",
  "return_commission_quantity", "return_commission_amount",
] as const;

function csvRecords(text: string): string[][] {
  // Require complete records. Quoted names may contain delimiters, quotes or newlines.
  const field = /(?:"((?:[^"]|"")*)"|([^,"\r\n]*))(,|\r?\n)/gy;
  const records: string[][] = [];
  let record: string[] = [];
  while (field.lastIndex < text.length) {
    const match = field.exec(text);
    if (!match) throw bad();
    record.push(match[1]?.replace(/""/g, '"') ?? match[2]);
    if (match[3] !== ",") {
      records.push(record);
      record = [];
    }
  }
  if (record.length) throw bad();
  return records;
}

function scalar(value: string, money = false): number {
  if (!(money ? /^-?\d+(?:\.\d{0,2}0*)?$/ : /^\d+$/).test(value)) throw bad();
  const number = Number(value);
  if (!Number.isSafeInteger(money ? Math.round(number * 100) : number)) throw bad();
  return number;
}

function parseReport(csv: string, posting: boolean): { rows: RealizationRow[]; controls: string[] } {
  const [head, ...records] = csvRecords(csv);
  if (!head || new Set(head).size !== head.length || REQUIRED_COLUMNS.some(name => !head.includes(name)) ||
      (posting && !head.includes("posting_posting_number"))) throw bad();

  const controls: string[] = [];
  const rows = records.map((record, index) => {
    if (record.length !== head.length) throw bad();
    const cells = Object.fromEntries(head.map((key, i) => [key, record[i]]));
    if (scalar(cells.row_number) !== index + 1) throw bad();
    const offerId = string(cells.item_offer_id);
    const sku = scalar(cells.item_sku);
    if (sku <= 0) throw bad();
    const values = (side: "delivery" | "return") => {
      const q = cells[side + "_commission_quantity"];
      const amount = cells[side + "_commission_amount"];
      // Both cells blank means this particular row has no side, not that the month has no activity.
      if (q === "" && amount === "") return [0, 0] as const;
      const quantity = scalar(q);
      const rubles = scalar(amount, true);
      if (quantity === 0 && rubles !== 0) throw bad();
      return [quantity, rubles] as const;
    };
    const [sales, saleAmount] = values("delivery");
    const [returns, returnAmount] = values("return");
    controls.push(JSON.stringify([offerId, sku, cells.item_barcode, sales, returns,
      Math.round(saleAmount * 100), Math.round(returnAmount * 100)]));
    const optional = (k: string) => {
      if (!cells[k]) return undefined;
      const value = Number(cells[k]);
      return Number.isFinite(value) ? value : undefined;
    };
    return {
      rowNumber: index + 1,
      item: { offer_id: offerId, sku, name: cells.item_name, barcode: cells.item_barcode },
      seller_price_per_instance: optional("seller_price_per_instance"),
      delivery_commission: { quantity: sales, amount: saleAmount, bonus: optional("delivery_commission_bonus"),
        bank_coinvestment: optional("delivery_commission_bank_coinvestment"), stars: optional("delivery_commission_stars") },
      return_commission: { quantity: returns, amount: returnAmount, bonus: optional("return_commission_bonus"),
        bank_coinvestment: optional("return_commission_bank_coinvestment"), stars: optional("return_commission_stars") },
    };
  });
  return { rows, controls: controls.sort() };
}

// Keep the CSV parser and its normalized rows intact. Its control tuples use
// integers for quantities and kopecks, with sales and returns kept separate.
type FinancialControl = [string, number, string, number, number, number, number];
type Totals = [bigint, bigint, bigint, bigint];
const ZERO = BigInt(0);

function groupControls<Key>(controls: string[], keyOf: (control: FinancialControl) => Key): Map<Key, Totals> {
  const grouped = new Map<Key, Totals>();
  for (const control of controls) {
    const tuple = JSON.parse(control) as FinancialControl;
    const [, , , sold, returned, salesAmount, returnsAmount] = tuple;
    const key = keyOf(tuple);
    const [sq, rq, sa, ra] = grouped.get(key) ?? [ZERO, ZERO, ZERO, ZERO];
    grouped.set(key, [
      sq + BigInt(sold), rq + BigInt(returned), sa + BigInt(salesAmount), ra + BigInt(returnsAmount),
    ]);
  }
  return grouped;
}

function checkPostingIdentities(csv: string, rows: RealizationRow[]): void {
  const [header, ...records] = csvRecords(csv);
  const postingColumn = header.indexOf("posting_posting_number");
  const seen = new Map<string, number>();
  for (const [index, record] of records.entries()) {
    const row = rows[index];
    const key = JSON.stringify([string(record[postingColumn]), row.item?.offer_id, row.item?.sku]);
    const sale = row.delivery_commission?.quantity ? 1 : 0;
    const returned = row.return_commission?.quantity ? 2 : 0;
    const activity = (sale | returned) || 4;
    const previous = seen.get(key) ?? 0;
    // This export has no event ID to distinguish repeated activity of the
    // same kind for this item in the same posting. Treat it as ambiguous.
    if (previous & activity) throw bad();
    seen.set(key, previous | activity);
  }
}

function compareControls(a: string[], b: string[]): void {
  const productKey = ([offer, sku, barcode]: FinancialControl) => JSON.stringify([offer, sku, barcode]);
  const left = groupControls(a, productKey);
  const right = groupControls(b, productKey);
  if (left.size !== right.size) throw bad();
  for (const [key, expected] of left) {
    const actual = right.get(key);
    if (!actual || expected.some((value, i) => value !== actual[i])) throw bad();
  }
}

function fail(error: unknown): Failure {
  if (error instanceof ReportError) return { ok: false, code: error.code };
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return { ok: false, code: "timeout" };
  }
  if (error instanceof SyntaxError || (error instanceof TypeError && error.message === "Invalid URL")) {
    return { ok: false, code: "realization_incomplete" };
  }
  return { ok: false, code: "unavailable" };
}

export async function fetchNumberedRealization(
  clientId: string, apiKey: string, month: number, year: number, deadlineMs?: number
): Promise<NumberedResult> {
  try {
    const period = monthPeriod(year, month);
    const deadline = Math.min(deadlineMs ?? Infinity, Date.now() + 25_000);
    const headers = { "Client-Id": clientId, "Api-Key": apiKey, "Content-Type": "application/json" };
    const report = oneReport(await post(REPORTS + "/list", period, headers, deadline), period);
    const key = createHash("sha256").update(JSON.stringify([clientId, apiKey, period.from, report.number])).digest("hex");
    const now = Date.now();
    for (const [id, value] of jobs) if (value.expiresAt <= now) jobs.delete(id);
    let job = jobs.get(key);
    if (!job) {
      if (jobs.size >= MAX_JOBS) throw new ReportError("realization_pending");
      job = { expiresAt: now + JOB_TTL_MS, nextCheckAt: now };
      jobs.set(key, job);
    }
    if (job.running) return job.running;
    if (job.nextCheckAt > now) throw new ReportError("realization_pending");

    const active = job;
    active.running = (async (): Promise<NumberedResult> => {
      try {
        active.exportCodes ??= [];
        if (active.exportCodes.length < FORMATS.length) {
          for (const format of FORMATS.slice(active.exportCodes.length)) {
            const output = await post(REPORTS + "/" + format.create, { number: report.number }, headers, deadline);
            const code = string(object(output.result ?? output).code);
            if (active.exportCodes.includes(code)) throw bad();
            active.exportCodes.push(code);
          }
          active.nextCheckAt = Date.now() + POLL_INTERVAL_MS;
          return { ok: false, code: "realization_pending" };
        }
        active.exports ??= [];
        for (let i = active.exports.length; i < FORMATS.length; i++) {
          const format = FORMATS[i];
          const code = active.exportCodes[i];
          const response = await post("/v1/report/info", { code }, headers, deadline);
          const info = object(response.result ?? response);
          if (info.code !== code || info.report_type !== format.type) throw bad();
          if (["waiting", "pending", "processing", "in_progress"].includes(String(info.status))) {
            active.nextCheckAt = Date.now() + POLL_INTERVAL_MS;
            return { ok: false, code: "realization_pending" };
          }
          if (info.status !== "success" || info.error) throw bad();
          active.exports.push({ identity: exportMetadata(info, report), link: string(info.file) });
        }
        const [standard, posting] = await Promise.all(active.exports.map(async ({ identity, link }, index) => {
          const csv = await download(link, deadline);
          const parsed = parseReport(csv, index === 1);
          if (index === 1) checkPostingIdentities(csv, parsed.rows);
          return { identity, ...parsed };
        }));
        if (standard.identity.fingerprint !== posting.identity.fingerprint || standard.rows.length === 0 || !posting.rows.length) {
          throw bad();
        }
        compareControls(standard.controls, posting.controls);
        if (standard.rows.every(row => !row.delivery_commission?.quantity && !row.return_commission?.quantity)) {
          throw new ReportError("realization_no_activity");
        }
        // A correction may appear while the two export jobs are in flight.
        const current = oneReport(await post(REPORTS + "/list", period, headers, deadline), period);
        if (current.number !== report.number) throw bad();
        const bySku = groupControls(standard.controls, ([, sku]) => sku);
        const skuTotals = [...bySku].sort(([a], [b]) => a - b)
          .map(([sku, totals]) => [sku, ...totals.map(String)]);
        jobs.delete(key);
        return {
          ok: true, rows: standard.rows, rawRowCount: standard.rows.length, completeness: "verified",
          evidence: {
            documentNumber: /^\d{1,20}$/.test(report.number) ? report.number : null,
            issueDate: standard.identity.issueDate,
            versionBasis: "document_number_and_issue_date",
            detailRowCount: posting.rows.length,
            uniqueSkuCount: bySku.size,
            skuTotalsSha256: createHash("sha256").update(JSON.stringify(skuTotals)).digest("hex"),
          },
        };
      } catch (error) {
        if (error instanceof ReportError && error.code === "rate_limited") {
          active.nextCheckAt = Date.now() + (error.retryMs ?? POLL_INTERVAL_MS);
        } else jobs.delete(key);
        return fail(error);
      } finally {
        active.running = undefined;
      }
    })();
    return active.running;
  } catch (error) {
    return fail(error);
  }
}
