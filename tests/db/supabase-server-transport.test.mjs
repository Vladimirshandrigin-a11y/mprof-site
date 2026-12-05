import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildRequire } from "./helpers/pay-db.mjs";

const { getSupabaseServerTransport } = buildRequire("./api/_lib/supabase-server-transport.js");

const cloud = buildRequire("./api/cloud/_lib/auth.js");
const payments = buildRequire("./api/payment/_lib/supabase-admin.js");

test("server-only transport fails closed and uses mTLS for writes and RPC", async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), "mprof-transport-"));
  function openssl(...args) {
    execFileSync("openssl", args, { cwd: temp, stdio: "ignore" });
  }
  function files(name) {
    return {
      cert: readFileSync(path.join(temp, `${name}.crt`), "utf8"),
      key: readFileSync(path.join(temp, `${name}.key`), "utf8"),
    };
  }
  const names = [
    "MPROF_SUPABASE_SERVER_URL", "MPROF_SUPABASE_MTLS_CERT",
    "MPROF_SUPABASE_MTLS_KEY", "MPROF_SUPABASE_MTLS_CA",
    "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SERVICE_ROLE_KEY",
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  let server;
  try {
    for (const name of names) delete process.env[name];
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://public.example.test";
    assert.deepEqual(getSupabaseServerTransport(), { url: "https://public.example.test" });
    process.env.MPROF_SUPABASE_SERVER_URL = "http://127.0.0.1:8000";
    assert.equal(getSupabaseServerTransport(), null);

    openssl("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", "server.key",
      "-out", "server.crt", "-subj", "/CN=localhost", "-days", "1");
    openssl("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", "client.key",
      "-out", "client.crt", "-subj", "/CN=qa-client", "-days", "1");
    const client = files("client");
    const upstream = files("server");
    const received = [];
    const authentication = [];
    server = https.createServer({ ...upstream, ca: client.cert, requestCert: true,
      rejectUnauthorized: true }, (req, res) => {
      received.push({ url: req.url, method: req.method, authorized: req.socket.authorized });
      authentication.push(req.headers.authorization);
      if (req.url === "/redirect") {
        res.writeHead(307, { Location: "/should-not-follow" });
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `https://localhost:${server.address().port}`;
    Object.assign(process.env, {
      MPROF_SUPABASE_SERVER_URL: url,
      MPROF_SUPABASE_MTLS_CERT: client.cert,
      MPROF_SUPABASE_MTLS_KEY: client.key,
      MPROF_SUPABASE_MTLS_CA: upstream.cert,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "synthetic-publishable-key",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-role-key",
    });
    const transport = getSupabaseServerTransport();
    assert.equal(transport.url, url);
    await assert.rejects(transport.fetch("https://public.example.test/rest/v1/products"));
    await assert.rejects(transport.fetch(`${url}/redirect`));
    for (const route of ["/rest/v1/products", "/rest/v1/rpc/save_manual_calculation_operation"]) {
      const result = await transport.fetch(url + route, {
        method: "POST", body: JSON.stringify({ synthetic: true }),
      });
      assert.equal(result.status, 200);
    }
    const userWrite = await cloud.getUserScopedClient("synthetic-user-jwt").from("products").insert({ sku: "test" });
    assert.equal(userWrite.error, null);
    const serverRead = await cloud.getSupabaseAdmin().from("profiles").select("id");
    assert.equal(serverRead.error, null);
    const paymentRpc = await payments.getSupabaseAdmin().rpc("synthetic_payment_rpc", { order_id: "test" });
    assert.equal(paymentRpc.error, null);
    assert.deepEqual(authentication.slice(-3), [
      "Bearer synthetic-user-jwt", "Bearer synthetic-service-role-key", "Bearer synthetic-service-role-key",
    ]);
    await assert.rejects(fetch(`${url}/rest/v1/products`));
    assert.deepEqual(received, [
      { url: "/redirect", method: "GET", authorized: true },
      { url: "/rest/v1/products", method: "POST", authorized: true },
      { url: "/rest/v1/rpc/save_manual_calculation_operation", method: "POST", authorized: true },
      { url: "/rest/v1/products", method: "POST", authorized: true },
      { url: "/rest/v1/profiles?select=id", method: "GET", authorized: true },
      { url: "/rest/v1/rpc/synthetic_payment_rpc", method: "POST", authorized: true },
    ]);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(temp, { recursive: true, force: true });
  }
});
