// Counterfactual live branch on loopback. No provider or real database is contacted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { build } from "./prepare-qa.mjs";
import { register, dispatcher, formType, resultPath } from "./dispatch.mjs";
import { endpoint, production } from "./transport.mjs";

const require = createRequire(import.meta.url);
const fixture = { single: 1800000001, unlimited: 1800000002, cancelSingle: 1800000003, cancelUnlimited: 1800000004 };
const merchant = "synthetic-only";
const key = () => randomBytes(32).toString("hex");
const testKey = key(), liveKey = key();
const sign = (pass, n) => Buffer.from(new URLSearchParams({
  OutSum: "149.00", InvId: String(n),
  SignatureValue: createHash("sha256").update(["149.00", n, pass].join(":")).digest("hex"),
}).toString());

test("both real candidate live handlers behind ingress: retry, commit, duplicate, rollback", async t => {
  assert.ok(!Object.keys(process.env).some(k => k.startsWith("ROBOKASSA_")));
  const folder = mkdtempSync(join(tmpdir(), "mprof-live-double-"));
  const fetchBefore = globalThis.fetch;
  const grants = new Set();
  const callbacks = [];
  let downstream = 0, candidate, checks = 0, qaCalls = 0;
  let state = 10;
  const db = {
    from(table) {
      const pairs = new Map();
      return {
        select() { return this; },
        eq(name, value) { pairs.set(name, value); return this; },
        maybeSingle() {
          if (table === "robokassa_invoices" && pairs.get("mode") === "live" &&
              pairs.get("merchant") === merchant && pairs.get("inv_id") === 71) {
            return { data: { subscription_id: "synthetic-live" } };
          }
          if (table === "payment_intents" && pairs.get("subscription_id") === "synthetic-live") {
            return { data: { plan: "single" } };
          }
          throw Error("Scope violation");
        },
      };
    },
    rpc(name, data) {
      if (name !== "grant_robokassa_payment" || data.p_inv_id !== 71 ||
          data.p_merchant !== merchant || data.p_amount_kopecks !== 14900 ||
          data.p_subscription_id !== "synthetic-live" || data.p_op_key !== "local-operation") {
        throw Error("Unexpected grant");
      }
      const granted = !grants.has(data.p_inv_id);
      grants.add(data.p_inv_id);
      return { data: { ok: true, granted } };
    },
  };
  const output = createServer(endpoint(async body => {
    const reply = await candidate(new Request("http://localhost" + resultPath, {
      method: "POST", headers: { "content-type": formType }, body,
    }));
    return { status: reply.status, body: await reply.text() };
  }));
  t.after(() => {
    output.closeAllConnections();
    output.close();
    globalThis.fetch = fetchBefore;
    for (const k of ["MODE", "MERCHANT_LOGIN", "PASSWORD1", "PASSWORD2"]) delete process.env["ROBOKASSA_" + k];
    rmSync(folder, { recursive: true, force: true });
  });
  for (const role of ["A", "B"]) {
    const root = join(folder, role);
    build(role, root, process.env.QA_DEPS);
    const admin = require(join(root, "_lib/supabase-admin.js"));
    admin.getSupabaseAdmin = () => { downstream++; return db; };
    callbacks.push(require(join(root, "robokassa/result/route.js")).POST);
  }
  process.env.ROBOKASSA_MODE = "live";
  process.env.ROBOKASSA_MERCHANT_LOGIN = merchant;
  process.env.ROBOKASSA_PASSWORD1 = key();
  process.env.ROBOKASSA_PASSWORD2 = liveKey;
  globalThis.fetch = async (target, options) => {
    checks++;
    if (!target.endsWith("/OpStateExt") || options.method !== "POST" || options.body.get("InvoiceID") !== "71") {
      throw Error("Unexpected provider query");
    }
    return new Response(`<OperationStateResponse xmlns="http://merchant.roboxchange.com/WebService/">
      <Result><Code>0</Code></Result><State><Code>${state}</Code></State>
      <Info><OutSum>149.00</OutSum><OutCurrLabel>RUB</OutCurrLabel><OpKey>local-operation</OpKey></Info>
      </OperationStateResponse>`);
  };
  output.listen(0, "127.0.0.1");
  await once(output, "listening");
  const route = dispatcher({ invoices: register(fixture), testKey, liveKey }, {
    live: production(output.address().port),
    qa: () => { qaCalls++; throw Error("VM offline"); },
  });
  for (const handler of callbacks) {
    candidate = handler;
    assert.equal((await route(sign(testKey, fixture.single))).status, 503);
    assert.equal((await route(sign(testKey, 71))).status, 400);
    assert.equal((await route(sign(liveKey, fixture.single))).status, 400);
  }
  assert.deepEqual([qaCalls, downstream, checks, grants.size], [2, 0, 0, 0]);
  const notice = sign(liveKey, 71);
  candidate = callbacks[0];
  assert.equal((await route(notice)).status, 503);
  assert.equal(grants.size, 0);
  state = 100;
  for (const handler of [callbacks[0], callbacks[1], callbacks[0]]) {
    candidate = handler;
    assert.deepEqual(await route(notice), { status: 200, body: "OK71" });
  }
  assert.deepEqual([qaCalls, downstream, checks, grants.size], [2, 4, 4, 1]);
});
