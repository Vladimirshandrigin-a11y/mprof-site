import { createRobokassaAdapter } from "../../_lib/robokassa";
import { robokassaConfig, robokassaResultStore } from "../../_lib/robokassa-store";
import { getSupabaseAdmin } from "../../_lib/supabase-admin";

export const runtime = "nodejs";

const answer = (status: number, body: string) =>
  new Response(body, { status, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });

async function readForm(request: Request): Promise<URLSearchParams | null> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded"
    || !request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4096) return null;
      raw += decoder.decode(value, { stream: true });
    }
    return new URLSearchParams(raw + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  if (process.env.MPROF_PAYMENT_CUTOVER_HOLD === "true") return answer(503, "maintenance");
  const config = robokassaConfig();
  const db = getSupabaseAdmin();
  if (!config || !db) return answer(503, "not_configured");

  if (new URL(request.url).search) return answer(400, "invalid_notification");
  const fields = await readForm(request).catch(() => null);
  if (!fields) return answer(400, "invalid_notification");

  try {
    const adapter = createRobokassaAdapter(config, robokassaResultStore(db, config));
    const result = await adapter.confirmResult(fields);
    if (result.status === "ack") return answer(200, result.body);
    // Test mode confirms receipt of a verified callback but can never issue rights.
    if (result.status === "test_only") return answer(200, `OK${fields.get("InvId")}`);
    if (result.status === "rejected") return answer(400, "invalid_notification");
    return answer(503, "verification_pending");
  } catch {
    // Non-acknowledgment permits another delivery. No provider bodies or secrets in logs.
    return answer(503, "verification_unavailable");
  }
}
