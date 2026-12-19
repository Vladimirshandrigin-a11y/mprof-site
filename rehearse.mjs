// Isolated Next.js runtime rehearsal with local Supabase-compatible fixtures.
// Full cloud deployment and App Platform controls are outside this harness.
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [main, reserve] = process.argv.slice(2);
const releases = [main, reserve];
const expected = [
  "c6d91c21e9811ead1148cf96e2deea2f214b1cda",
  "a4660966a71671ca2c32382f554058e749d77eb8",
];
for (const [index, dir] of releases.entries()) {
  const sha = execFileSync("git", ["-c", "safe.directory=*", "-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(sha, expected[index]);
  assert.equal((await fs.readdir(dir)).some(name => /^\.env(?:\.|$)/.test(name)), false);
}
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "mprof-rollback-runtime-"));
const secrets = {};
for (const type of ["server", "client"]) {
  const key = path.join(temp, type + ".key");
  const cert = path.join(temp, type + ".crt");
  execFileSync("openssl", [
    "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", key, "-out", cert,
    "-subj", "/CN=mprof-rollback-" + type, "-addext", "subjectAltName=IP:127.0.0.1", "-days", "1",
  ], { stdio: "ignore" });
  secrets[type] = { key: await fs.readFile(key, "utf8"), cert: await fs.readFile(cert, "utf8") };
}
const account = "12420000-2026-4121-a000-000000000013";
const operation = "12420000-2026-4121-a000-000000000014";
const token = "synthetic-rollback-token";
const db = new DatabaseSync(path.join(temp, "synthetic-ru.sqlite"));
db.exec("CREATE TABLE calculations(id TEXT PRIMARY KEY, user_id TEXT NOT NULL)");
db.prepare("INSERT INTO calculations VALUES (?, ?)").run("ru-baseline", account);
const rows = () => db.prepare("SELECT id, user_id FROM calculations ORDER BY id").all().map(row => ({...row}));
let callbackWrites = 0;
function reply(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}
function fixture() {
  return async (req, res) => {
    const route = new URL(req.url, "http://127.0.0.1");
    if (req.headers.authorization !== "Bearer " + token && req.headers.authorization !== "Bearer synthetic-admin") {
      return reply(res, 401, { message: "Synthetic token required" });
    }
    if (route.pathname === "/auth/v1/user") return reply(res, 200, {
      id: account, aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {},
    });
    if (route.pathname === "/rest/v1/calculations" && req.method === "GET") {
      assert.equal(route.searchParams.get("user_id"), "eq." + account);
      return reply(res, 200, rows());
    }
    if (route.pathname === "/rest/v1/rpc/save_manual_calculation_operation" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      assert.equal(JSON.parse(body).p_operation_id, operation);
      db.prepare("INSERT INTO calculations VALUES (?, ?)").run(operation, account);
      callbackWrites++;
      return reply(res, 200, { ok: true, mode: "manual", calculation_id: operation, status: "done" });
    }
    return reply(res, 404, { message: "Unknown fixture path" });
  };
}
const target = https.createServer({
  ...secrets.server, ca: secrets.client.cert, requestCert: true, rejectUnauthorized: true,
}, fixture());
let aiCalls = 0;
const gateway = http.createServer((_req, res) => {
  aiCalls++;
  reply(res, 500, { message: "Synthetic AI gateway must stay unused" });
});
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
await listen(target);
await listen(gateway);
const ruUrl = "https://127.0.0.1:" + target.address().port;
const portProbe = http.createServer();
await listen(portProbe);
const appPort = portProbe.address().port;
await new Promise(resolve => portProbe.close(resolve));

const payment = {
  "/api/payment/create": { plan: "single", intentId: operation },
  "/api/payment/webhook": { type: "notification", event: "payment.succeeded", object: { id: operation } },
};
let child;
let stage;
let maintenance = true;
let poll = true;
const results = [];
const appLog = [];
const ingress = http.createServer(async (req, res) => {
  const isPayment = Object.hasOwn(payment, req.url);
  if (maintenance && isPayment) return reply(res, 503, { code: "lab_cutover" });
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const upstream = await fetch("http://127.0.0.1:" + appPort + req.url, {
      method: req.method,
      headers: { authorization: req.headers.authorization || "", "content-type": "application/json",
        host: "mprof-seller.ru", "x-forwarded-proto": "https" },
      ...(req.method === "POST" ? {body} : {}),
      redirect: "manual", signal: AbortSignal.timeout(6000),
    });
    res.writeHead(upstream.status, {"content-type": "application/json"});
    res.end(await upstream.text());
  } catch {
    reply(res, 502, { code: "upstream_unavailable" });
  }
});
await listen(ingress);
const base = "http://127.0.0.1:" + ingress.address().port;
async function request(route, opts = {}, direct = false) {
  const url = direct ? "http://127.0.0.1:" + appPort : base;
  const res = await fetch(url + route, {
    ...opts, headers: { authorization: "Bearer " + token, "content-type": "application/json",
      host: "mprof-seller.ru", "x-forwarded-proto": "https" },
    redirect: "manual", signal: AbortSignal.timeout(8000),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const post = body => ({ method: "POST", body: JSON.stringify(body) });
const observe = (async () => {
  while (poll) {
    const current = stage;
    const sample = await Promise.all(Object.entries(payment).map(async ([route, body]) => {
      try { return (await request(route, post(body))).status; } catch { return 0; }
    }));
    results.push({ stage: current, sample });
    await delay(100);
  }
})();
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGTERM");
  const finished = await Promise.race([exited.then(() => true), delay(5000, false)]);
  if (!finished) { child.kill("SIGKILL"); await exited; }
}
const safeEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: temp, NEXT_TELEMETRY_DISABLED: "1",
  NEXT_PUBLIC_SUPABASE_URL: ruUrl, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "synthetic-publishable",
  SUPABASE_SERVICE_ROLE_KEY: "synthetic-admin", MPROF_SUPABASE_SERVER_URL: ruUrl,
  MPROF_SUPABASE_MTLS_KEY: secrets.client.key, MPROF_SUPABASE_MTLS_CERT: secrets.client.cert,
  MPROF_SUPABASE_MTLS_CA: secrets.server.cert,
  TIMEWEB_AI_GATEWAY_KEY: "synthetic-do-not-use",
  TIMEWEB_AI_GATEWAY_URL: "http://127.0.0.1:" + gateway.address().port,
};
function assertEnv(env) {
  assert.deepEqual(env, safeEnv, "runtime environment drift");
}
async function boot(dir, version, launcherEnv) {
  maintenance = true;
  stage = "transition-" + version;
  await delay(350);
  await stop();
  const env = {...launcherEnv, ...safeEnv};
  delete env.YOOKASSA_SECRET_KEY;
  assertEnv(env);
  child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", String(appPort)], {
    cwd: dir, env, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", data => {
    appLog.push(data.toString().slice(-800));
    if (appLog.length > 10) appLog.shift();
  });
  let ready = false;
  for (let attempt = 0; attempt < 45 && child.exitCode === null; attempt++) {
    const probe = await request("/api/cloud/calculations", {}, true).catch(() => null);
    if (probe?.status === 200) { ready = true; break; }
    await delay(250);
  }
  assert.ok(ready, "runtime readiness");
  for (const [route, body] of Object.entries(payment)) {
    assert.equal((await request(route, post(body), true)).status, 503);
  }
  maintenance = false;
  stage = "steady-" + version;
  await delay(350);
  assert.deepEqual((await request("/api/cloud/calculations")).data.data, rows());
  console.log("STAGE_PASS=" + version);
}
try {
  assert.throws(() => assertEnv({...safeEnv, MPROF_SUPABASE_SERVER_URL: "http://127.0.0.1:1"}), /runtime environment drift/);
  const staleEnv = {MPROF_SUPABASE_SERVER_URL: "http://127.0.0.1:1", YOOKASSA_SECRET_KEY: "synthetic-stale"};
  await boot(main, "149-initial", {});
  const save = await request("/api/cloud/calculation-operations", post({ mode: "manual", operationId: operation,
    inputs: { marketplace: "ozon", revenue: 100000, commission: 15000, logistics: 8000, storage: 2000, ads: 5000, cost: 40000, tax: 6000, other: 1500 },
  }));
  assert.equal(save.status, 200);
  assert.equal(save.data.data.calculationId, operation);
  await boot(reserve, "148-rollback", staleEnv);
  await boot(main, "149-return", staleEnv);
  assert.equal(rows().filter(row => row.id === operation).length, 1);
  assert.equal(callbackWrites, 1);
  assert.equal(aiCalls, 0);
  assert.ok(results.length > 12);
  for (const {sample} of results) assert.deepEqual(sample, [503, 503]);
  for (const version of ["149-initial", "148-rollback", "149-return"]) {
    assert.ok(results.some(r => r.stage === "transition-" + version));
    assert.ok(results.some(r => r.stage === "steady-" + version));
  }
  console.log("P08_PASS status_503=" + results.length * 2 + " external_network=none marker_count=1 env_restore=PASS");
} catch (error) {
  console.error("P08_FAIL stage=" + stage + " reason=" + error.message + " actual=" + (typeof error.actual === "number" ? error.actual : ""));
  if (appLog.length) console.error("runtime_tail=" + appLog.slice(-4).join("").slice(-2200));
  process.exitCode = 1;
} finally {
  poll = false;
  await observe;
  await stop();
  for (const server of [ingress, target, gateway]) server.closeAllConnections();
  await Promise.all([ingress, target, gateway].map(server => new Promise(resolve => server.close(resolve))));
  db.close();
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
