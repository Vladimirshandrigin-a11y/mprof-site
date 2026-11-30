export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Both provider browser redirects go here. Only ResultURL can grant access.
// Use a relative Location and discard the provider query and POST body.
function redirectToCabinet() {
  return new Response(null, {
    status: 303, headers: {
      Location: "/app?payment=return", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    },
  });
}

export const GET = redirectToCabinet;
export const POST = redirectToCabinet;
