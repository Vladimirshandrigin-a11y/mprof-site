import { Agent } from "undici";

type ServerTransport = { url: string; fetch?: typeof fetch };

let secureTransport: ServerTransport | undefined;

/** Shared by Node.js route handlers. The browser uses its own public client. */
export function getSupabaseServerTransport(): ServerTransport | null {
  const { MPROF_SUPABASE_SERVER_URL: rawUrl, MPROF_SUPABASE_MTLS_CERT: cert,
    MPROF_SUPABASE_MTLS_KEY: key, MPROF_SUPABASE_MTLS_CA: ca } = process.env;

  if (rawUrl === undefined && cert === undefined && key === undefined && ca === undefined) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    return url ? { url } : null;
  }

  if (secureTransport) return secureTransport;
  if (!rawUrl || !cert?.trim() || !key?.trim()) return null;

  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;

    // Use a dedicated pool. Cert/key never enter a global dispatcher or the
    // browser bundle. A redirect cannot forward tokens or the client identity.
    const dispatcher = new Agent({
      connections: 10,
      connect: { cert, key, ...(ca ? { ca } : {}), rejectUnauthorized: true, timeout: 5000 },
    });
    const serverFetch: typeof fetch = (input, init) => {
      const target = new URL(input instanceof Request ? input.url : input);
      if (target.origin !== url.origin) {
        return Promise.reject(new Error("Unexpected Supabase server origin"));
      }
      const options = { ...init, dispatcher, redirect: "error" as const };
      return globalThis.fetch(input, options);
    };
    secureTransport = { url: url.origin, fetch: serverFetch };
    return secureTransport;
  } catch {
    return null;
  }
}
