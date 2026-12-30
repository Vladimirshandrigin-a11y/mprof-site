import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, beforeEach, test } from "node:test";
import { buildRequire, payTestEnv, read } from "./helpers/pay-db.mjs";
import { installFetch, SERVICE_KEY, SUPABASE_URL, userJwt } from "./helpers/fetch-stub.mjs";

const { freshDb } = payTestEnv();
const migrations = [
  read("supabase/migrations/20261125155702_payment_intents.sql"),
  read("supabase/migrations/20261230120000_robokassa_checkout.sql"),
];
const publicRoute = buildRequire("./api/payment/create/route.js");
const { createOrder } = buildRequire("./api/payment/_lib/create-order.js");
const callback = buildRequire("./api/payment/robokassa/result/route.js");
const customerReturn = buildRequire("./api/payment/robokassa/return/route.js");
const refundRoute = buildRequire("./api/payment/robokassa/refund/route.js");
const merchant = "mprof-synthetic";
const password2 = "synthetic-password2";
const operatorToken = "local-only-strong-synthetic-refund-operator";
const providerRefundId = "10bdc10d-26ef-40ca-b8aa-63e12363025f";

const net = installFetch();
const localFetch = globalThis.fetch;
after(() => net.restore());
let db;
let state;
beforeEach(async () => {
  Object.assign(process.env, {
    MPROF_SALES_OPEN: "true",
    MPROF_PAYMENT_PROVIDER: "robokassa",
    ROBOKASSA_MODE: "live",
    ROBOKASSA_MERCHANT_LOGIN: merchant,
    ROBOKASSA_PASSWORD1: "synthetic-password1",
    ROBOKASSA_PASSWORD2: password2,
    ROBOKASSA_TEST_PASSWORD1: "synthetic-test-password1",
    ROBOKASSA_TEST_PASSWORD2: "synthetic-test-password2",
    ROBOKASSA_NPD_READY: "true",
    ROBOKASSA_PASSWORD3: "synthetic-password3",
    ROBOKASSA_REFUNDS_OPERATOR_TOKEN: operatorToken,
    ROBOKASSA_REFUNDS_ENABLED: "true",
    NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  });
  db = await freshDb({ extraMigrations: migrations });
  net.reset();
  net.state.pool = db.pool(16);
  state = { operations: new Map(), providerQueries: 0, refundCreates: 0, refundState: "processing", amount: 149, loseRefund: false };
  globalThis.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.hostname === "auth.robokassa.ru") {
      assert.equal(url.pathname, "/Merchant/WebService/Service.asmx/OpStateExt");
      assert.equal(options.method, "POST");
      const id = options.body.get("InvoiceID");
      assert.equal(options.body.get("MerchantLogin"), merchant);
      assert.equal(options.body.get("Signature"), signature(`${merchant}:${id}:${password2}`));
      state.providerQueries++;
      const record = state.operations.get(id);
      if (!record) return new Response("", { status: 503 });
      return new Response(`<OperationStateResponse xmlns="http://merchant.roboxchange.com/WebService/">
        <Result><Code>0</Code></Result><State><Code>${record.state ?? 100}</Code></State>
        <Info><OutSum>${record.total}.000000</OutSum><OutCurrLabel>RUB</OutCurrLabel><OpKey>${record.key}</OpKey></Info>
      </OperationStateResponse>`);
    }
    if (url.hostname === "services.robokassa.ru") {
      if (url.pathname === "/RefundService/Refund/Create") {
        state.refundCreates++;
        if (state.loseRefund) throw new Error("refund response lost");
        return Response.json({ success: true, requestId: providerRefundId });
      }
      assert.equal(url.pathname, "/RefundService/Refund/GetState");
      assert.equal(url.searchParams.get("id"), providerRefundId);
      return Response.json({ requestId: providerRefundId, amount: state.amount, label: state.refundState });
    }
    return localFetch(input, options);
  };
});

const signature = (value) => createHash("sha256").update(value).digest("hex");

async function checkout(user, intentId, plan = "single") {
  const response = await createOrder(new Request("https://mprof.test/api/payment/create", {
    method: "POST", headers: user ? { Authorization: `Bearer ${userJwt(user)}` } : {},
    body: JSON.stringify({ intentId, plan }),
  }));
  const body = await response.json();
  return { response, body, invId: body.confirmationUrl && Number(new URL(body.confirmationUrl).searchParams.get("InvId")) };
}

function result(invId, rubles = 149, secret = password2) {
  const amount = `${rubles}.000000`;
  return callback.POST(new Request("https://mprof.test/api/payment/robokassa/result", {
    method: "POST", body: new URLSearchParams({
      InvId: String(invId), OutSum: amount, SignatureValue: signature(`${amount}:${invId}:${secret}`),
    }),
  }));
}

async function refund(operation, token = operatorToken) {
  const response = await refundRoute.POST(new Request("https://mprof.test/api/payment/robokassa/refund", {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(operation),
  }));
  return { status: response.status, body: await response.json() };
}

async function paid(user, plan = "single") {
  const order = await checkout(user, randomUUID(), plan);
  assert.equal(order.response.status, 200, JSON.stringify(order.body));
  const amount = plan === "single" ? 149 : 449;
  state.operations.set(String(order.invId), { total: amount, key: `op-${order.invId}` });
  const response = await result(order.invId, amount);
  assert.equal(response.status, 200, await response.text());
  return order;
}

test("provider confirmation changes account limits exactly once; expired unlimited stops", async () => {
  const who = await db.user(), other = await db.user();
  const client = await db.client("authenticated");
  async function consume(user) {
    await client.query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
    return (await client.query("select public.consume_calculation() as r")).rows[0].r.ok;
  }
  assert.equal(await consume(who), true);
  assert.equal(await consume(who), false);
  const once = await paid(who);
  assert.equal((await result(once.invId)).status, 200);
  assert.equal(await db.daysLeft(who), null);
  assert.equal(await consume(who), true);
  assert.equal(await consume(who), false);

  const plan = await paid(who, "unlimited");
  assert.equal((await result(plan.invId, 449)).status, 200);
  assert.equal(await db.daysLeft(who), 30);
  assert.equal(await db.daysLeft(other), null);
  assert.equal(await consume(who), true);
  assert.equal(await consume(who), true);
  await db.main.query("update public.profiles set premium_until=now()-interval '1 second' where id=$1", [who]);
  assert.equal(await consume(who), false);
  assert.equal((await result(plan.invId, 449)).status, 200);
  assert.equal(await consume(who), false);
  assert.equal((await db.activations(who)).length, 1);
});

test("rollback rejects new purchases even with the primary's live environment and an authenticated user", async () => {
  const who = await db.user();
  for (const mode of ["live", "test"]) {
    process.env.ROBOKASSA_MODE = mode;
    process.env.ROBOKASSA_TEST_USER_ID = who;
    process.env.MPROF_SALES_OPEN = mode === "live" ? "true" : "false";
    const response = await publicRoute.POST(new Request("https://mprof.test/api/payment/create", {
      method: "POST", headers: { Authorization: "Bearer " + userJwt(who) },
      body: JSON.stringify({ plan: "single", intentId: randomUUID() }),
    }));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(net.state.log.length, 0);
  assert.ok(await db.holds("(select count(*)=0 from public.robokassa_invoices)"));
});

test("provider defaults, legacy credentials and closed sales never create a payment", async () => {
  const user = await db.user();
  process.env.YOOKASSA_SHOP_ID = "test-shop";
  process.env.YOOKASSA_SECRET_KEY = "test-secret";
  for (const value of [undefined, "", "yookassa", "disabled", "unknown"]) {
    if (value === undefined) delete process.env.MPROF_PAYMENT_PROVIDER;
    else process.env.MPROF_PAYMENT_PROVIDER = value;
    assert.equal((await checkout(user, randomUUID())).response.status, 503);
  }
  process.env.MPROF_PAYMENT_PROVIDER = "robokassa";
  process.env.MPROF_SALES_OPEN = "true";
  process.env.ROBOKASSA_MODE = "invalid";
  assert.equal((await checkout(user, randomUUID())).response.status, 503);
  process.env.ROBOKASSA_MODE = "live";
  delete process.env.MPROF_SALES_OPEN;
  assert.equal((await checkout(user, randomUUID())).response.status, 503);
  assert.equal(net.rpcCalls().length, 0);
  assert.equal(net.state.log.length, 0);
});

test("cutover stops writes, browser success and failure never unlock a plan", async () => {
  const u = await db.user();
  const legacy = buildRequire("./api/payment/webhook/route.js");
  delete process.env.MPROF_LEGACY_RECONCILIATION;
  const oldNotice = await legacy.POST(new Request("https://mprof.test/api/payment/webhook", {
    method: "POST", body: "{}",
  }));
  assert.equal(oldNotice.status, 503);
  assert.equal(net.state.log.length, 0);
  process.env.MPROF_PAYMENT_CUTOVER_HOLD = "true";
  try {
    assert.equal((await checkout(u, randomUUID())).response.status, 503);
    assert.equal((await result(1)).status, 503);
    assert.equal((await refund({ action: "request", id: randomUUID() })).status, 503);
    assert.equal(state.providerQueries + state.refundCreates, 0);
  } finally { delete process.env.MPROF_PAYMENT_CUTOVER_HOLD; }

  for (const [plan, price] of [["single", 149], ["unlimited", 449]]) {
    const order = await checkout(u, randomUUID(), plan);
    const id = order.invId;
    for (const navigate of [customerReturn.GET, customerReturn.POST]) {
      assert.equal(navigate(new Request("https://mprof.test/?payment=success")).status, 303);
    }
    const duplicate = new URLSearchParams({ InvId: String(id), OutSum: String(price),
      SignatureValue: signature(price + ":" + id + ":" + password2) });
    duplicate.append("InvId", String(id));
    assert.equal((await callback.POST(new Request("https://mprof.test/api/payment/robokassa/result",
      { method: "POST", body: duplicate }))).status, 400);
    state.operations.set(String(id), { state: 60, total: price, key: "cancel-" + id });
    assert.equal((await result(id, price)).status, 503);
    assert.equal((await db.subRow(order.body.subscriptionId)).status, "pending");
  }
  assert.equal(await db.daysLeft(u), null);
  assert.ok(await db.holds("(select count(*)=0 from public.single_payment_activations)"));
});

test("checkout is gated and one invoice survives concurrent retries, account and provider boundaries", async () => {
  const a = await db.user();
  const b = await db.user();
  const intentId = randomUUID();
  assert.equal((await checkout(null, intentId)).response.status, 401);
  process.env.ROBOKASSA_NPD_READY = "false";
  assert.equal((await checkout(a, intentId)).response.status, 503);
  assert.equal(net.rpcCalls().length, 0);
  process.env.ROBOKASSA_NPD_READY = "true";

  const legacyId = randomUUID();
  const legacy = await db.service();
  const order = await legacy.query("select public.claim_payment_intent($1,$2,'single','https://mprof.test','old-shop') as r", [a, legacyId]);
  assert.ok(order.rows[0].r.ok);
  assert.equal((await checkout(a, legacyId)).body.code, "reconciliation_required");

  const responses = await Promise.all(Array.from({ length: 8 }, () => checkout(a, intentId)));
  assert.ok(responses.every(({ response }) => response.status === 200), JSON.stringify(responses[0].body));
  assert.equal(new Set(responses.map(({ invId }) => invId)).size, 1);
  assert.equal(new Set(responses.map(({ body }) => body.subscriptionId)).size, 1);
  const another = await checkout(b, intentId);
  assert.notEqual(another.invId, responses[0].invId);
  assert.equal((await checkout(a, intentId, "unlimited")).response.status, 409);
  assert.equal((await legacy.query("select public.claim_payment_intent($1,$2,'single','https://mprof.test','old-shop') as r",
    [a, intentId])).rows[0].r.ok, false);
  assert.ok(await db.holds("(select count(*) = 3 from public.payment_intents)"));
  assert.ok(await db.holds("(select count(*) = 2 from public.robokassa_invoices)"));
});

test("verified callbacks issue one 149 ₽ credit and preserve the same invoice after a lost commit response", async () => {
  const u = await db.user(), intentId = randomUUID();
  const order = await checkout(u, intentId);
  const id = order.invId;
  state.operations.set(String(id), { state: 50, total: 149, key: "robo-single" });
  assert.equal((await result(id, 449)).status, 400);
  assert.equal((await result(id, 149, "invalid-password")).status, 400);
  assert.equal(state.providerQueries, 0);
  assert.equal((await result(id)).status, 503);
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "pending");
  state.operations.set(String(id), { total: 149, key: "robo-single" });

  net.state.dropAfterCommit = ({ path }) => path.endsWith("/grant_robokassa_payment");
  assert.equal((await result(id)).status, 503);
  net.state.dropAfterCommit = null;
  const retries = await Promise.all(Array.from({ length: 7 }, () => result(id)));
  assert.deepEqual(await Promise.all(retries.map((res) => res.text())), Array(7).fill(`OK${id}`));
  assert.ok(await db.holds("(select count(*) = 1 from public.single_payment_activations)"));
  assert.equal((await checkout(u, intentId)).body.code, "payment_succeeded");
  assert.equal((await db.subRow(order.body.subscriptionId)).provider_payment_id, `robokassa:${merchant}:${id}`);
});

test("sandbox both plans: signature, amount, duplicates, no paid grant", async () => {
  process.env.ROBOKASSA_MODE = "test";
  delete process.env.MPROF_SALES_OPEN;
  const u = await db.user();
  delete process.env.ROBOKASSA_TEST_USER_ID;
  assert.equal((await checkout(u, randomUUID())).response.status, 503);
  process.env.ROBOKASSA_TEST_USER_ID = u;
  assert.equal((await checkout(await db.user(), randomUUID())).response.status, 403);
  for (const [plan, price] of [["single", 149], ["unlimited", 449]]) {
    const intent = randomUUID();
    const order = await checkout(u, intent, plan);
    const id = order.invId;
    const url = new URL(order.body.confirmationUrl);
    assert.equal(url.searchParams.get("IsTest"), "1");
    assert.equal(url.searchParams.get("OutSum"), price.toFixed(2));
    assert.equal(url.searchParams.get("SignatureValue") === signature(
      [merchant, price.toFixed(2), id, process.env.ROBOKASSA_TEST_PASSWORD1].join(":")), true);
    assert.equal((await result(id, price)).status, 400);
    assert.equal((await result(id, price + 1, process.env.ROBOKASSA_TEST_PASSWORD2)).status, 400);
    for (let n=0; n<2; n++) {
      const res = await result(id, price, process.env.ROBOKASSA_TEST_PASSWORD2);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "OK" + id);
    }
    assert.equal((await checkout(u, intent, plan)).invId, id);
    assert.equal((await db.subRow(order.body.subscriptionId)).status, "pending");
  }
  assert.equal(state.providerQueries, 0);
  assert.ok(await db.holds("(select count(*)=2 from public.robokassa_invoices where mode='test' and op_key is null)"));
  assert.ok(await db.holds("(select count(*)=0 from public.single_payment_activations)"));
  assert.ok(await db.holds("(select count(*)=0 from public.payment_activations)"));
});

test("test callback and browser return grant no rights or share provider parameters", async () => {
  process.env.ROBOKASSA_MODE = "test";
  const testPassword = process.env.ROBOKASSA_TEST_PASSWORD1;
  process.env.ROBOKASSA_TEST_PASSWORD1 = process.env.ROBOKASSA_PASSWORD2;
  assert.equal((await checkout(await db.user(), randomUUID())).response.status, 503);
  process.env.ROBOKASSA_TEST_PASSWORD1 = testPassword;
  delete process.env.MPROF_SALES_OPEN;
  process.env.ROBOKASSA_NPD_READY = "false";
  const user = await db.user(), intentId = randomUUID();
  process.env.ROBOKASSA_TEST_USER_ID = user;
  const order = await checkout(user, intentId);
  assert.equal(order.response.status, 200, JSON.stringify(order.body));
  assert.equal(new URL(order.body.confirmationUrl).searchParams.get("IsTest"), "1");
  assert.equal((await result(order.invId, 149, "synthetic-test-password2")).status, 200);
  assert.equal(state.providerQueries, 0);
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "pending");
  process.env.ROBOKASSA_MODE = "live";
  assert.equal((await result(order.invId)).status, 400);
  for (const returnToApp of [customerReturn.GET, customerReturn.POST]) {
    const res = returnToApp(new Request("https://mprof.test/api/payment/robokassa/return?site=https://malicious.test"));
    assert.equal(res.headers.get("location"), "/app?payment=return");
    assert.equal(res.status, 303);
  }
});

test("parallel 449 ₽ orders stack once per operation and preserve legacy YooKassa history", async () => {
  const u = await db.user();
  const old = await db.sub(u, "unlimited");
  const service = await db.service();
  assert.equal((await service.query("select public.grant_unlimited_payment($1,$2) as r", [old.id, old.paymentId])).rows[0].r.granted, true);
  const orders = await Promise.all(Array.from({ length: 2 }, () => checkout(u, randomUUID(), "unlimited")));
  for (const o of orders) state.operations.set(String(o.invId), { total: 449, key: `op-${o.invId}` });
  for (const response of await Promise.all(orders.flatMap((o) => [result(o.invId, 449), result(o.invId, 449)]))) {
    assert.equal(response.status, 200, await response.text());
  }
  assert.equal((await db.activations(u)).length, 3);
  assert.equal(await db.daysLeft(u), 90);
  assert.equal((await db.subRow(old.id)).provider_payment_id, old.paymentId);
  const conflict = await checkout(u, randomUUID(), "unlimited");
  state.operations.set(String(conflict.invId), { total: 449, key: `op-${orders[0].invId}` });
  assert.equal((await result(conflict.invId, 449)).status, 503);
  assert.equal((await db.subRow(conflict.body.subscriptionId)).status, "pending");
});

test("only one refund request is sent and only a terminal verified full refund revokes the eligible credit", async () => {
  const u = await db.user();
  const old = await db.sub(u, "single");
  const service = await db.service();
  assert.equal((await service.query("select public.grant_single_payment($1,$2) as r", [old.id, old.paymentId])).rows[0].r.granted, true);
  const order = await paid(u);
  const operation = { action: "request", id: randomUUID(), invId: order.invId, amountKopecks: 14900 };
  assert.equal((await refund(operation, "invalid-operator")).status, 401);
  const attempts = await Promise.all(Array.from({ length: 6 }, () => refund(operation)));
  assert.equal(attempts.filter((reply) => reply.status === 202).length, 1, JSON.stringify(attempts));
  assert.equal(state.refundCreates, 1);
  const check = { id: operation.id, action: "reconcile" };
  assert.equal((await refund(check)).status, 202);
  state.refundState = "finished";
  state.amount = 148;
  assert.equal((await refund(check)).status, 503);
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "active");
  state.amount = 149;
  const applied = await Promise.all([refund(check), refund(check)]);
  assert.ok(applied.every(({ status }) => status === 200), JSON.stringify(applied));
  assert.ok(applied.every(({ body }) => body.outcome === "revoked_single"), JSON.stringify(applied));
  assert.ok(await db.holds("(select count(*) = 1 from public.payment_refunds)"));
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "cancelled");
  assert.equal((await db.subRow(old.id)).status, "active");
  assert.equal((await result(order.invId)).status, 200);
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "cancelled");
});

test("partial refunds enter review, cumulative refunds are capped and unknown sends are never retried", async () => {
  const user = await db.user();
  const order = await paid(user);
  const operation = { action: "request", id: randomUUID(), invId: order.invId, amountKopecks: 7000 };
  assert.equal((await refund(operation)).status, 202);
  state.amount = 70;
  state.refundState = "finished";
  assert.equal((await refund({ action: "reconcile", id: operation.id })).body.outcome, "review_partial");
  assert.equal((await db.subRow(order.body.subscriptionId)).status, "active");
  assert.equal((await refund({ ...operation, id: randomUUID(), amountKopecks: 8000 })).status, 409);
  const second = { ...operation, id: randomUUID(), amountKopecks: 7900 };
  state.loseRefund = true;
  assert.equal((await refund(second)).body.code, "reconciliation_required");
  assert.equal((await refund(second)).body.state, "uncertain");
  assert.equal((await refund({ ...second, id: randomUUID() })).status, 409);
  assert.equal(state.refundCreates, 2);
});

test("full Robokassa refund of a 449 ₽ tail leaves the earlier YooKassa period intact", async () => {
  const user = await db.user();
  const old = await db.sub(user, "unlimited");
  const service = await db.service();
  assert.equal((await service.query("select public.grant_unlimited_payment($1,$2) as r", [old.id, old.paymentId])).rows[0].r.granted, true);
  const oldUntil = (await db.profile(user)).premium_until;
  const order = await paid(user, "unlimited");
  const id = randomUUID();
  assert.equal((await refund({ action: "request", id, invId: order.invId, amountKopecks: 44900 })).status, 202);
  state.refundState = "finished";
  state.amount = 449;
  assert.equal((await refund({ id, action: "reconcile" })).body.outcome, "revoked_unlimited");
  assert.equal((await db.profile(user)).premium_until, oldUntil);
  assert.equal((await db.subRow(old.id)).status, "active");

  const legacyRefund = await service.query("select public.apply_payment_refund($1,$2,$3,44900,true) as r",
    [randomUUID(), old.id, old.paymentId]);
  assert.equal(legacyRefund.rows[0].r.outcome, "revoked_unlimited");
});

test("invoice ledger and service-only RPCs reject anon and authenticated", async () => {
  for (const role of ["anon", "authenticated"]) {
    const client = await db.client(role);
    for (const sql of [
      "select * from public.robokassa_invoices",
      "select * from public.robokassa_refund_requests",
      "select public.claim_robokassa_invoice(null,null,null,null,null)",
      "select public.grant_robokassa_payment(null,null,null,null,null)",
      "select public.begin_robokassa_refund(null,null,null,null)",
      "select public.apply_robokassa_refund(null,null)",
    ]) await assert.rejects(client.query(sql), { code: "42501" });
  }
});
