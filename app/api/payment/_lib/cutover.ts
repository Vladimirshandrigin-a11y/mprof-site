/** Freeze checkout and callback mutations before taking the final database snapshot. */
export function paymentCutoverResponse(): Response | undefined {
  if (process.env.MPROF_PAYMENT_CUTOVER_HOLD !== "true") return undefined;
  return Response.json({ ok: false, code: "payment_cutover_hold" }, {
    status: 503,
    headers: { "Cache-Control": "no-store", "Retry-After": "60" },
  });
}
