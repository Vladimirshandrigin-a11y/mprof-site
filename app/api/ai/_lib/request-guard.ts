import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { AuthSuccess } from "../../cloud/_lib/auth";

type Admission = { ok: true; token: string } | { ok: false; response: NextResponse };
const noStore = { "Cache-Control": "no-store" };

export async function claimAiRequest(
  auth: AuthSuccess,
  route: "analyze" | "profit-advice",
  model: string,
  sanitizedInput: object
): Promise<Admission> {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([route, model, sanitizedInput]))
    .digest("hex");
  const token = randomUUID();
  try {
    const { data, error } = await auth.admin.rpc("claim_ai_request", {
      p_user_id: auth.userId,
      p_fingerprint: fingerprint,
      p_token: token,
    }).abortSignal(AbortSignal.timeout(5_000));
    if (!error && typeof data === "number" && Number.isInteger(data)) {
      if (data === 0) return { ok: true, token };
      if (data > 0) {
        return {
          ok: false,
          response: NextResponse.json(
            { code: "ai_request_delayed" },
            { status: 429, headers: { ...noStore, "Retry-After": String(data) } }
          ),
        };
      }
    }
  } catch {
    // The database may have committed the claim even if the response was lost.
  }
  return {
    ok: false,
    response: NextResponse.json(
      { code: "ai_request_guard_unavailable" },
      { status: 503, headers: noStore }
    ),
  };
}

export async function finishAiRequest(auth: AuthSuccess, token: string): Promise<void> {
  try {
    await auth.admin.rpc("finish_ai_request", {
      p_user_id: auth.userId,
      p_token: token,
    }).abortSignal(AbortSignal.timeout(5_000));
  } catch {
    // The lease already expires. A release failure never triggers a Gateway call.
  }
}
