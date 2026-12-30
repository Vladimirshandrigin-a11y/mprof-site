// Recovery image: do not mint links even if the primary's environment is reused.
// Keep ResultURL, account reads and previously purchased rights available on RU.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return Response.json({ ok: false, code: "checkout_unavailable" }, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}
