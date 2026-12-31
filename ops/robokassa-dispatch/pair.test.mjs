// Run from the repository root with QA_DEPS pointing at a clean candidate checkout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as tlsServer } from "node:https";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { dispatcher, register, formType, resultPath } from "./dispatch.mjs";
import { endpoint, pinClient, qaTransport } from "./transport.mjs";
import { receiver, syntheticStore } from "./receiver.mjs";
import { build } from "./prepare-qa.mjs";

const require = createRequire(import.meta.url);
const secret = () => randomBytes(32).toString("hex");
const testKey = secret(), liveKey = secret();
const ids = { single: 1800000001, unlimited: 1800000002, cancelSingle: 1800000003, cancelUnlimited: 1800000004 };
const invoices = register(ids);
const merchant = "synthetic-only";
const host = "127.0.0.1";
const pair = { merchant, password1: secret(), password2: testKey, mode: "test" };

function sign(key, invoice, sum) {
  return new URLSearchParams({
    InvId: String(invoice), OutSum: sum,
    SignatureValue: createHash("sha256").update([sum, invoice, key].join(":")).digest("hex"),
  }).toString();
}

function certificates(dir) {
  const run = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  const read = name => readFileSync(join(dir, name));
  run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=Disposable-Test-CA", "-keyout", "ca.key", "-out", "ca.pem",
    "-addext", "basicConstraints=critical,CA:TRUE");
  function issue(role) {
    run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=" + role,
      "-keyout", role + ".key", "-out", role + ".csr");
    run("x509", "-req", "-in", role + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key",
      "-CAcreateserial", "-days", "1", "-out", role + ".pem",
      "-extfile", "extensions.cnf", "-extensions", role);
    return { ca: read("ca.pem"), cert: read(role + ".pem"), key: read(role + ".key") };
  }
  return { server: issue("server"), client: issue("edge"), other: issue("other") };
}

async function start(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

test("isolated ResultURL over mTLS: A → B → A, durable duplicate suppression, rollback and lost ACK", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mprof-qa-"));
  const file = join(dir, "shadow.sqlite");
  let qa, liveCalls = 0, shadowLookups = 0, qaCalls = 0, adminClients = 0;
  let mode = "ready";
  const savedFetch = globalThis.fetch;
  assert.equal(Object.keys(process.env).some(k => k.startsWith("ROBOKASSA_")), false);
  const clearConfig = () => {
    for (const name of ["MODE", "MERCHANT_LOGIN", "TEST_PASSWORD1", "TEST_PASSWORD2"]) {
      delete process.env["ROBOKASSA_" + name];
    }
  };
  const servers = [];
  t.after(() => {
    globalThis.fetch = savedFetch;
    clearConfig();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    qa?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "extensions.cnf"),
    "[server]\nsubjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n[edge]\nextendedKeyUsage=clientAuth\n[other]\nextendedKeyUsage=clientAuth\n");
  const { server, client, other } = certificates(dir);
  const post = {};
  const deps = process.env.QA_DEPS;
  assert.ok(deps);
  for (const role of ["A", "B"]) {
    const path = join(dir, role);
    const sha = build(role, path, deps);
    t.diagnostic(role + " " + sha);
    const db = syntheticStore(invoices, merchant);
    const bound = require(join(path, "bind.cjs"));
    for (const [plan, id, amount] of [
      ["single", ids.single, 149], ["unlimited", ids.unlimited, 449],
      ["single", ids.cancelSingle, 149], ["unlimited", ids.cancelUnlimited, 449],
    ]) {
      const checkout = bound.checkout(pair, { invId: id, plan });
      assert.equal(checkout.searchParams.get("OutSum"), amount.toFixed(2));
      assert.ok(!checkout.searchParams.has("ResultURL"));
      assert.ok(!checkout.searchParams.has("ResultUrl2"));
    }
    assert.throws(() => bound.checkout({ ...pair, mode: "live" }, { invId: ids.single, plan: "single" }));
    clearConfig();
    post[role] = bound.bind(pair, {
      from(table) { shadowLookups++; return db.from(table); },
      rpc() { throw Error("No write access"); },
    });
    const admin = require(join(path, "_lib/supabase-admin.js"));
    const open = admin.getSupabaseAdmin;
    admin.getSupabaseAdmin = () => { adminClients++; return open(); };
  }
  // QA adapter is not allowed to perform a status lookup, DB request or any outbound fetch.
  let external = 0;
  globalThis.fetch = () => { external++; throw Error("QA egress"); };
  const swap = role => {
    if (qa) qa.close();
    qa = receiver({ invoices, testKey, file, post: post[role] });
  };
  swap("A");
  const tls = tlsServer({ ...server, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3" },
    pinClient(new X509Certificate(client.cert).raw, endpoint(async data => {
      qaCalls++;
      if (mode === "offline") return { status: 503, body: "unavailable" };
      const response = await qa.receive(data);
      if (mode === "lost") return { status: 503, body: "lost" };
      if (mode === "timeout") await new Promise(resolve => setTimeout(resolve, 220));
      return response;
    })));
  servers.push(tls);
  const port = await start(tls);
  const service = fileURLToPath(new URL("./start.mjs", import.meta.url));
  const secured = join(dir, "credentials");
  const { mkdirSync, copyFileSync } = await import("node:fs");
  mkdirSync(secured, { mode: 0o700 });
  const save = (name, value) => writeFileSync(join(secured, name), value, { mode: 0o600 });
  const launch = role => spawn(process.execPath, [service, role], {
    cwd: dir, env: { CREDENTIALS_DIRECTORY: secured, NODE_NO_WARNINGS: "1" },
    stdio: "ignore",
  });
  save("window.json", JSON.stringify({ ...ids, live: false, retired: false, algorithm: "MD5",
    testAlgorithm: "SHA256", resultMethod: "POST" }));
  assert.equal((await once(launch("edge"), "exit"))[0], 1);
  const getFreePort = async () => {
    const trial = createServer();
    const num = await start(trial);
    await new Promise(resolve => trial.close(resolve));
    return num;
  };
  const edgePort = await getFreePort();
  let qaPort = await getFreePort();
  while (edgePort === qaPort) qaPort = await getFreePort();
  const settings = { ...ids, algorithm: "SHA256", testAlgorithm: "SHA256", resultMethod: "POST",
    live: false, retired: false, qaHost: host, bindAddress: host, qaPort, edgePort };
  save("window.json", JSON.stringify(settings));
  save("test2", testKey);
  save("test1", pair.password1);
  save("merchant", merchant);
  save("ca.pem", server.ca);
  save("cert.pem", server.cert);
  save("key.pem", server.key);
  save("edge.pem", client.cert);
  // Use an isolated copy of the exact launcher and QA modules in a disposable directory.
  const { dirname } = await import("node:path");
  const source = dirname(service);
  for (const component of ["start", "receiver", "transport", "dispatch"]) {
    copyFileSync(join(source, component + ".mjs"), join(dir, component + ".mjs"));
  }
  build("A", join(dir, "candidate"), deps);
  const children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const worker = spawn(process.execPath, [join(dir, "start.mjs"), "qa"], {
    cwd: dir, env: { CREDENTIALS_DIRECTORY: secured, NODE_NO_WARNINGS: "1" }, stdio: "ignore",
  });
  children.push(worker);
  async function ready(probe, child) {
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) throw Error("Isolated role exited early");
      if (await probe()) return;
      await delay(25);
    }
    throw Error("No local listener");
  }
  const startup = qaTransport({ ...client, port: qaPort, hostname: host });
  await ready(async () => (await startup(Buffer.from("invalid"))).status === 400, worker);
  save("cert.pem", client.cert);
  save("key.pem", client.key);
  const edge = launch("edge");
  children.push(edge);
  const local = "http://" + host + ":" + edgePort + resultPath;
  await ready(async () => savedFetch(local).then(r => r.status === 404).catch(() => false), edge);
  const verify = async body => {
    const r = await savedFetch(local, { method: "POST", headers: { "content-type": formType }, body });
    return [r.status, await r.text()];
  };
  assert.deepEqual(await verify(sign(testKey, ids.single, "149.00")), [200, "OK" + ids.single]);
  assert.equal((await verify(sign(liveKey, 71, "149.00")))[0], 400);
  for (const child of children) { child.kill(); await once(child, "exit"); }
  t.diagnostic("start.mjs: closed edge + QA child processes, SHA256 only, loopback verified");
  const remote = qaTransport({ ...client, port, hostname: host });
  const single = sign(testKey, ids.single, "149.00");
  const unlimited = sign(testKey, ids.unlimited, "449.000000");
  const live = async () => { liveCalls++; return { status: 503, body: "closed" }; };
  let ingress = dispatcher({ testKey, liveKey, invoices }, {
    qa: bytes => mode === "timeout" ? qaTransport({ ...client, port, hostname: host }, 90)(bytes) : remote(bytes),
    live,
  });
  const entry = createServer(endpoint(bytes => ingress(bytes)));
  servers.push(entry);
  const url = "http://" + host + ":" + await start(entry) + resultPath;
  async function send(body) {
    const response = await savedFetch(url, { method: "POST", headers: { "content-type": formType }, body });
    return [response.status, await response.text()];
  }
  assert.equal((await qaTransport({ ...other, port, hostname: host })(Buffer.from(single))).status, 403);
  assert.equal((await qaTransport({ ...client, ca: other.cert, port, hostname: host })(Buffer.from(single))).status, 503);
  assert.equal(qaCalls, 0);
  assert.equal((await remote(Buffer.from(sign(liveKey, ids.single, "149")))).status, 400);
  assert.equal(adminClients, 0);
  for (const role of ["A", "B"]) {
    swap(role);
    for (const invalid of [single + "&IsTest=0", sign(liveKey, ids.single, "149"),
      single.replace("149.00", "449.00"), sign(testKey, ids.cancelSingle, "149"),
      sign(testKey, ids.cancelUnlimited, "449"), sign(testKey, 11, "449")]) {
      assert.equal((await send(invalid))[0], 400);
    }
    assert.equal(adminClients, 0);
    assert.equal(qa.count(), 0);
  }
  swap("A");
  mode = "offline";
  assert.equal((await send(single))[0], 503);
  assert.equal(qa.count(), 0);
  mode = "lost";
  assert.equal((await send(single))[0], 503);
  assert.equal(qa.count(), 1);
  swap("B");
  mode = "ready";
  assert.deepEqual(await send(single), [200, "OK" + ids.single]);
  assert.equal(qa.count(), 1);
  mode = "timeout";
  assert.equal((await send(single))[0], 503);
  mode = "ready";
  const parallel = await Promise.all(Array.from({ length: 8 }, () => send(unlimited)));
  assert.ok(parallel.every(([status, body]) => status === 200 && body === "OK" + ids.unlimited));
  assert.equal(qa.count(), 2);
  swap("A");
  assert.deepEqual(await send(unlimited), [200, "OK" + ids.unlimited]);
  assert.deepEqual(await send(single), [200, "OK" + ids.single]);
  assert.equal(qa.count(), 2);
  assert.equal(liveCalls, 0);
  assert.equal(external, 0);
  assert.equal(adminClients * 2, shadowLookups);
  assert.ok(adminClients >= 12);
  await new Promise(resolve => tls.close(resolve));
  assert.equal((await send(single))[0], 503);
  assert.equal(liveCalls, 0);
  assert.deepEqual(await send(sign(liveKey, 123, "149")), [503, "closed"]);
  assert.equal(liveCalls, 1);
  // Retire QA independently of the application. No test key, certificate or host left at ingress.
  ingress = dispatcher({ retired: true, liveKey, invoices }, { live });
  for (const stale of [single, unlimited, sign(liveKey, ids.single, "149")]) {
    assert.equal((await send(stale))[0], 400);
  }
  assert.equal(liveCalls, 1);
  assert.deepEqual(await send(sign(liveKey, 123, "149")), [503, "closed"]);
  assert.equal(liveCalls, 2);
  assert.equal(qa.count(), 2);
  t.diagnostic("149/449: two synthetic receipts, no live fallthrough, zero external fetches, no grants");
});
