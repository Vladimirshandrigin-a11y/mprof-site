// Webhook ЮKassa целиком (POST route.ts) → supabase-js → RPC на НАСТОЯЩЕЙ PostgreSQL.
// Запуск: TEST_DATABASE_URL=… npm run test:db.
//
// Сеть подменена (tests/db/helpers/fetch-stub.mjs): ответ ЮKassa задаёт тест, запросы
// supabase-js к /rest/v1 выполняются SQL-ом на временной базе от имени service_role —
// каждый в своём соединении и своей транзакции. Настоящей ЮKassa и production нет.
//
// Проверяются два обработчика:
//   • ТЕКУЩИЙ — app/api/payment/webhook/route.ts этой ветки (скомпилирован run.mjs);
//   • СТАРЫЙ  — тот же файл из базовой production b1264168 (git show), без изменений:
//     его фактическая последовательность «прочитать → UPDATE подписки → UPSERT профиля».
// Пересечения задаются паузами конкретных HTTP-запросов обработчика.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { SERVICE_KEY, SUPABASE_URL, gate, installFetch } from "./helpers/fetch-stub.mjs";
import { MIGRATION, buildRequire, payTestEnv, read, root, runScript } from "./helpers/pay-db.mjs";

const BASE_SHA = "b1264168cf1f3abac0c672f600fd0884566b4674"; // production до PR #105
const HEAD_BEFORE_FENCE = "143434f7a2d552805c7a7e9b91b429b0e32b5752"; // первая версия PR #105
const MIGRATION_PATH = "supabase/migrations/20260927_unlimited_payment_extension.sql";
const EXCEPTIONS_PATH = "supabase/migrations/20261214193000_yookassa_webhook_exceptions.sql";
const EXCEPTIONS_ENDPOINT = "/rest/v1/yookassa_webhook_exceptions";

const gitShow = (sha, p) => {
  try {
    return execFileSync("git", ["show", `${sha}:${p}`], { cwd: root, encoding: "utf8" });
  } catch (e) {
    throw new Error(`git show ${sha}:${p} не удался — тест требует историю репозитория: ${e.message}`);
  }
};

// Переменные окружения только этого тестового процесса (ключи фиктивные).
process.env.MPROF_LEGACY_RECONCILIATION = "enabled";
process.env.YOOKASSA_SHOP_ID = "test-shop";
process.env.YOOKASSA_SECRET_KEY = "test-secret";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;

const CURRENT = buildRequire("./api/payment/webhook/route.js");

/** Freeze the historical handler AND its helpers: current provider parsing may
 * evolve, but legacy-race evidence must continue to execute the historical code. */
const LEGACY = (() => {
  const ts = createRequire(path.join(root, "package.json"))("typescript");
  const appRequire = createRequire(path.join(root, "package.json"));
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} }; cache.set(file, mod);
    const js = ts.transpileModule(gitShow(BASE_SHA, file), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019, esModuleInterop: true },
    }).outputText;
    const require = spec => spec.startsWith(".")
      ? load(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec + ".ts")))
      : appRequire(spec);
    new Function("exports", "require", "module", js)(mod.exports, require, mod);
    return mod.exports;
  }
  return load("app/api/payment/webhook/route.ts");
})();

const net = installFetch();
const { state } = net;
const { freshDb } = payTestEnv();

/** Платежи «в ЮKassa»: id → ответ GET /v3/payments/{id} или сбой. */
const yookassa = new Map();
state.yookassa = (id) => {
  const p = yookassa.get(id);
  if (!p) return new Response(JSON.stringify({ type: "error", code: "not_found" }), { status: 404 });
  if (p.networkError) throw new TypeError("fetch failed");
  if (p.httpStatus) return new Response("{}", { status: p.httpStatus });
  return new Response(JSON.stringify(p), { status: 200, headers: { "content-type": "application/json" } });
};
function paid(sub, plan, over = {}) {
  const p = {
    id: sub.paymentId,
    status: "succeeded",
    paid: true,
    amount: { value: plan === "unlimited" ? "449.00" : "149.00", currency: "RUB" },
    metadata: { subscription_id: sub.id, plan },
    ...over,
  };
  yookassa.set(sub.paymentId, p);
  return p;
}

/** Уведомление ЮKassa в обработчик. Тело — только указатель на платёж (или подделка). */
async function webhook(handler, paymentId, body) {
  const req = new Request("http://localhost/api/payment/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? { type: "notification", event: "payment.succeeded", object: { id: paymentId } }),
  });
  const res = await handler.POST(req);
  return { status: res.status, body: await res.json() };
}

const writes = () => net.dbRequests().filter((r) => r.method !== "GET");
const isProfileWrite = (userId) => (r) => r.method === "POST" && r.path === "/rest/v1/profiles" && r.body?.id === userId;
const isSubPatch = (subId) => (r) => r.method === "PATCH" && r.path === "/rest/v1/subscriptions" && r.url.includes(`id=eq.${subId}`);

const realConsoleError = console.error;
before(() => {
  console.error = () => {}; // обработчики пишут в лог ожидаемые отказы
});
after(() => {
  console.error = realConsoleError;
  net.restore();
});
beforeEach(() => net.reset());

// ─────────────────────────────────────────────────────────────────────────────
describe("текущий webhook (route.ts) → RPC grant_unlimited_payment", () => {
  let db;
  before(async () => {
    db = await freshDb({ extraMigrations: [
      read("supabase/migrations/20261125155702_payment_intents.sql"),
      read(EXCEPTIONS_PATH),
    ] });
  });
  beforeEach(() => {
    state.pool = db.pool(12);
  });

  it("подтверждённый безлимит: проверка у ЮKassa, затем ровно один вызов RPC с правильными аргументами и ключом", async () => {
    const u = await db.user({ premium: "10 days", plan: "unlimited" });
    const start = (await db.profile(u)).premium_until;
    const s = await db.sub(u);
    paid(s, "unlimited");
    const out = await webhook(CURRENT, s.paymentId);

    const ykCalls = state.log.filter((r) => r.url.startsWith("https://api.yookassa.ru/"));
    assert.equal(ykCalls.length, 1);
    assert.equal(ykCalls[0].method, "GET");
    assert.equal(ykCalls[0].url, `https://api.yookassa.ru/v3/payments/${s.paymentId}`);
    assert.equal(ykCalls[0].headers.authorization, `Basic ${Buffer.from("test-shop:test-secret").toString("base64")}`);

    const rpc = net.rpcCalls();
    assert.equal(rpc.length, 1);
    assert.equal(rpc[0].method, "POST");
    assert.equal(rpc[0].path, "/rest/v1/rpc/grant_unlimited_payment");
    assert.deepEqual(rpc[0].body, { p_subscription_id: s.id, p_payment_id: s.paymentId });
    assert.equal(rpc[0].headers.apikey, SERVICE_KEY);
    assert.equal(rpc[0].headers.authorization, `Bearer ${SERVICE_KEY}`);
    assert.deepEqual(writes().map((r) => r.path), ["/rest/v1/rpc/grant_unlimited_payment"], "срок пишет только RPC");

    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.granted, true);
    assert.equal(out.body.plan, "unlimited");
    assert.equal(out.body.status, "active");
    assert.equal(out.body.subscriptionId, s.id);
    const until = (await db.profile(u)).premium_until;
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz + interval '30 days'", [until, start]));
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz", [out.body.expiresAt, until]), "ответ содержит новый срок");
  });

  it("«уже обработано»: повторное уведомление завершается 200 без продления", async () => {
    const u = await db.user();
    const s = await db.sub(u);
    paid(s, "unlimited");
    const first = await webhook(CURRENT, s.paymentId);
    const snap = await db.snapshot();
    net.reset();
    const again = await webhook(CURRENT, s.paymentId);
    assert.equal(again.status, 200);
    assert.equal(again.body.ok, true);
    assert.equal(again.body.granted, false);
    assert.equal(again.body.expiresAt, first.body.expiresAt);
    assert.equal(net.rpcCalls().length, 1);
    assert.equal(await db.snapshot(), snap);
  });

  it("одновременная доставка одного уведомления в 4 обработчика: одна выдача, остальные «уже обработано»", async () => {
    const u = await db.user({ premium: "5 days", plan: "unlimited" });
    const start = (await db.profile(u)).premium_until;
    const s = await db.sub(u);
    paid(s, "unlimited");
    const outs = await Promise.all([1, 2, 3, 4].map(() => webhook(CURRENT, s.paymentId)));
    assert.ok(outs.every((o) => o.status === 200 && o.body.ok === true));
    assert.equal(outs.filter((o) => o.body.granted === true).length, 1);
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz + interval '30 days'", [(await db.profile(u)).premium_until, start]));
  });

  it("повтор после успешной транзакции и потерянного ответа RPC не продлевает снова", async () => {
    const u = await db.user({ premium: "3 days", plan: "unlimited" });
    const start = (await db.profile(u)).premium_until;
    const s = await db.sub(u);
    paid(s, "unlimited");
    state.dropAfterCommit = (r) => r.path.startsWith("/rest/v1/rpc/");
    const lost = await webhook(CURRENT, s.paymentId);
    assert.equal(lost.status, 500, "без ответа RPC обработчик не подтверждает выдачу");
    assert.equal(lost.body.ok, false);
    assert.equal(lost.body.error, "grant_failed");
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz + interval '30 days'", [(await db.profile(u)).premium_until, start]), "транзакция зафиксирована");
    state.dropAfterCommit = null;
    const retry = await webhook(CURRENT, s.paymentId); // ЮKassa повторяет уведомление
    assert.equal(retry.status, 200);
    assert.equal(retry.body.granted, false);
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz + interval '30 days'", [(await db.profile(u)).premium_until, start]), "не +60");
  });

  const rpcFailures = [
    ["RPC отвечает 500", () => new Response(JSON.stringify({ code: "XX000", message: "internal" }), { status: 500 })],
    ["сеть до RPC недоступна", () => { throw new TypeError("fetch failed"); }],
    ["RPC вернула пустой ответ", () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })],
  ];
  for (const [title, respond] of rpcFailures) {
    it(`ошибка RPC не подтверждается как выдача: ${title} → 500 grant_failed, срок не меняется`, async () => {
      const u = await db.user({ premium: "8 days", plan: "unlimited" });
      const s = await db.sub(u);
      paid(s, "unlimited");
      const snap = await db.snapshot();
      state.override = (r) => (r.path.startsWith("/rest/v1/rpc/") ? respond() : undefined);
      const out = await webhook(CURRENT, s.paymentId);
      assert.equal(out.status, 500);
      assert.deepEqual(out.body, { ok: false, error: "grant_failed" });
      assert.equal(await db.snapshot(), snap);
      assert.equal((await db.activations(u)).length, 0);
    });
  }

  it("платёж не той подписки получает 422, срок не меняется", async () => {
    const u = await db.user();
    const s = await db.sub(u, "unlimited", { paymentId: "pay-already-bound-elsewhere" });
    paid({ id: s.id, paymentId: "pay-other" }, "unlimited"); // metadata указывает на эту подписку
    const snap = await db.snapshot();
    const out = await webhook(CURRENT, "pay-other");
    assert.equal(out.status, 422);
    assert.deepEqual(out.body, { ok: false, reason: "payment_mismatch" });
    assert.equal(await db.snapshot(), snap);
  });

  const verificationFailures = [
    ["ЮKassa: платёж не найден (404)", { httpStatus: 404 }, 502, { ok: false, error: "verification_failed" }],
    ["ЮKassa: 500", { httpStatus: 500 }, 502, { ok: false, error: "verification_failed" }],
    ["ЮKassa недоступна", { networkError: true }, 502, { ok: false, error: "verification_failed" }],
    ["ЮKassa: pending", { status: "pending", paid: false }, 409, { ok: false, error: "payment_not_confirmed" }],
    ["ЮKassa: succeeded, но paid=false", { paid: false }, 409, { ok: false, error: "payment_not_confirmed" }],
    ["ЮKassa: сумма 448", { amount: { value: "448.00", currency: "RUB" } }, 422, { ok: false, reason: "amount_mismatch" }],
    ["ЮKassa: валюта USD", { amount: { value: "449.00", currency: "USD" } }, 422, { ok: false, reason: "amount_mismatch" }],
    ["ЮKassa: тариф single", { metadata: "single" }, 422, { ok: false, reason: "plan_mismatch" }],
  ];
  for (const [title, over, status, body] of verificationFailures) {
    it(`отказ проверки платежа не вызывает выдачу: ${title}`, async () => {
      const u = await db.user({ premium: "2 days", plan: "unlimited" });
      const s = await db.sub(u);
      const p = paid(s, "unlimited", over.metadata ? {} : over);
      if (over.metadata) p.metadata = { subscription_id: s.id, plan: over.metadata };
      const snap = await db.snapshot();
      // Подделанное тело «всё оплачено» не влияет: решает ответ ЮKassa.
      const out = await webhook(CURRENT, s.paymentId, {
        type: "notification", event: "payment.succeeded",
        object: { id: s.paymentId, status: "succeeded", paid: true, amount: { value: "449.00", currency: "RUB" } },
      });
      assert.equal(out.status, status);
      assert.deepEqual(out.body, body);
      assert.equal(net.rpcCalls().length, 0);
      assert.deepEqual(writes().map((entry) => entry.path), status === 422 ? [EXCEPTIONS_ENDPOINT] : []);
      assert.equal(await db.snapshot(), snap);
    });
  }

  it("некорректное уведомление → 400 без обращения к ЮKassa и БД", async () => {
    const out = await webhook(CURRENT, null, { event: "payment.succeeded", object: {} });
    assert.equal(out.status, 400);
    assert.deepEqual(state.log, []);
  });

  it("некорректный ID не доходит до провайдера", async () => {
    const out = await webhook(CURRENT, "invalid/payment");
    assert.equal(out.status, 400);
    assert.deepEqual(state.log, []);
  });

  for (const heldPaid of [false, true]) {
    it(`capture с paid=${heldPaid} подтверждается только после записи без выдачи прав`, async () => {
      const id = `still-waiting-for-capture-${heldPaid}`;
      paid({ paymentId: id }, "single", { status: "waiting_for_capture", paid: heldPaid, metadata: {} });
      const body = { type: "notification", event: "payment.waiting_for_capture", object: { id } };
      const block = (req) => req.path === EXCEPTIONS_ENDPOINT;
      state.dropAfterCommit = block;
      try {
        assert.equal((await webhook(CURRENT, id, body)).status, 503);
      } finally {
        state.dropAfterCommit = null;
      }
      const retries = await Promise.all([webhook(CURRENT, id, body), webhook(CURRENT, id, body)]);
      assert.deepEqual(retries.map(r => r.status), [200, 200]);
      assert.ok(writes().every(entry => entry.path === EXCEPTIONS_ENDPOINT));
      const { rows } = await db.main.query(
        "select reason from public.yookassa_webhook_exceptions where object_id=$1", [id]);
      assert.deepEqual(rows, [{ reason: "waiting_for_capture" }]);
      assert.equal(net.rpcCalls().length, 0);
    });
  }

  it("неизвестный платёж сохраняется при повторах, сверка позже выдаёт права только один раз", async () => {
    const id = "old-verified-payment";
    const u = await db.user();
    paid({ paymentId: id }, "single", { metadata: {} });
    const original = await db.snapshot();
    const replies = await Promise.all([1, 2, 3].map(() => webhook(CURRENT, id)));
    assert.ok(replies.every((reply) => reply.status === 503 && reply.body.reason === "subscription_not_found"));
    assert.equal(await db.snapshot(), original);
    const { rows } = await db.main.query(
      "select shop_id, event, payment_id, amount, currency, reason from public.yookassa_webhook_exceptions where object_id=$1", [id]);
    assert.deepEqual(rows, [{
      shop_id: "test-shop", event: "payment.succeeded", payment_id: id,
      amount: "149.00", currency: "RUB", reason: "subscription_not_found",
    }]);

    // The operator finds the binding in the reconciled records after webhook retries end.
    const sub = await db.sub(u, "single", { paymentId: id });
    const restored = await webhook(CURRENT, id);
    assert.equal(restored.body.granted, true);
    assert.equal((await webhook(CURRENT, id)).body.granted, false);
    assert.equal((await db.subRow(sub.id)).status, "active");
  });

  it("разовый кредит: один атомарный receipt, повтор не начисляет заново и не меняет premium", async () => {
    const u = await db.user({ premium: "6 days", plan: "unlimited" });
    const before = await db.profile(u);
    const s = await db.sub(u, "single"); paid(s, "single");
    const first = await webhook(CURRENT, s.paymentId);
    assert.equal(first.status, 200); assert.equal(first.body.granted, true);
    const again = await webhook(CURRENT, s.paymentId);
    assert.equal(again.status, 200); assert.equal(again.body.granted, false);
    assert.deepEqual(await db.profile(u), before);
    assert.equal((await db.subRow(s.id)).expires_at, null);
    assert.equal((await db.main.query("select count(*)::int as n from public.subscriptions where user_id=$1 and plan='single' and status='active'", [u])).rows[0].n, 1);
    assert.equal((await db.main.query("select count(*)::int as n from public.single_payment_activations where subscription_id=$1", [s.id])).rows[0].n, 1);
  });

  for (const value of ["149garbage", "149.001", "1.49e2", "149.00 ", " 149.00"]) {
    it(`строгая сумма отклоняет ${JSON.stringify(value)} без активации`, async () => {
      const u = await db.user(); const s = await db.sub(u, "single");
      paid(s, "single", { amount: { value, currency: "RUB" } });
      const out = await webhook(CURRENT, s.paymentId);
      assert.deepEqual(out, { status: 422, body: { ok: false, reason: "amount_mismatch" } });
      assert.equal((await db.subRow(s.id)).status, "pending");
      assert.equal(net.rpcCalls().length, 0);
    });
  }

  it("GET ЮKassa обязан вернуть тот же payment_id, который проверяем", async () => {
    const u = await db.user(); const s = await db.sub(u, "single");
    paid(s, "single", { id: "another-provider-payment" });
    const out = await webhook(CURRENT, s.paymentId);
    assert.deepEqual(out, { status: 502, body: { ok: false, error: "verification_failed" } });
    assert.equal(net.rpcCalls().length, 0);
    assert.equal((await db.subRow(s.id)).status, "pending");
  });

  it("другой подтверждённый платёж не активирует single-заказ через metadata fallback", async () => {
    const u = await db.user(); const s = await db.sub(u, "single");
    paid({ id: s.id, paymentId: "another-provider-payment" }, "single");
    const out = await webhook(CURRENT, "another-provider-payment");
    assert.deepEqual(out, { status: 422, body: { ok: false, reason: "payment_mismatch" } });
    assert.equal((await db.subRow(s.id)).status, "pending");
    assert.equal(net.rpcCalls().length, 0);
  });

  it("четыре параллельных single webhook выдают один receipt и один кредит", async () => {
    const u = await db.user(); const s = await db.sub(u, "single"); paid(s, "single");
    const out = await Promise.all([1,2,3,4].map(() => webhook(CURRENT, s.paymentId)));
    assert.ok(out.every(x => x.status === 200 && x.body.ok));
    assert.equal(out.filter(x => x.body.granted === true).length, 1);
    assert.equal((await db.main.query("select count(*)::int as n from public.single_payment_activations where subscription_id=$1", [s.id])).rows[0].n, 1);
    assert.equal((await db.main.query("select count(*)::int as n from public.subscriptions where user_id=$1 and plan='single' and status='active'", [u])).rows[0].n, 1);
  });

  it("single COMMIT с потерянным ответом восстанавливается без двойной выдачи", async () => {
    const u = await db.user(); const s = await db.sub(u, "single"); paid(s, "single");
    state.dropAfterCommit = req => req.path === "/rest/v1/rpc/grant_single_payment";
    const lost = await webhook(CURRENT, s.paymentId);
    assert.equal(lost.status, 500); assert.equal((await db.subRow(s.id)).status, "active");
    state.dropAfterCommit = null;
    const retry = await webhook(CURRENT, s.paymentId);
    assert.equal(retry.body.granted, false);
    assert.equal((await db.main.query("select count(*)::int as n from public.single_payment_activations where subscription_id=$1", [s.id])).rows[0].n, 1);
  });

  it("устаревшая отмена не перезаписывает параллельную успешную активацию", async () => {
    const u = await db.user(); const s = await db.sub(u, "single");
    paid(s, "single", { status: "canceled", paid: false });
    const pause = gate(req => req.path === "/rest/v1/rpc/cancel_pending_payment");
    state.gates.push(pause);
    const cancel = webhook(CURRENT, s.paymentId);
    await pause.reached;
    paid(s, "single"); const activated = await webhook(CURRENT, s.paymentId);
    assert.equal(activated.body.granted, true);
    pause.open(); const canceled = await cancel;
    assert.equal(canceled.status, 200); assert.equal(canceled.body.status, "active");
    assert.equal((await db.subRow(s.id)).status, "active");
  });

  it("отмена другого provider payment не меняет связанный single-заказ", async () => {
    const u = await db.user(); const s = await db.sub(u, "single");
    paid({ id: s.id, paymentId: "other-cancel" }, "single", { status: "canceled", paid: false });
    const out = await webhook(CURRENT, "other-cancel");
    assert.deepEqual(out, { status: 422, body: { ok: false, reason: "payment_mismatch" } });
    assert.equal((await db.subRow(s.id)).status, "pending");
  });

  it("порядок event не заменяет актуальное подтверждённое состояние ЮKassa", async () => {
    const u = await db.user(); const s = await db.sub(u, "single"); paid(s, "single");
    const out = await webhook(CURRENT, s.paymentId, { type: "notification", event: "payment.canceled", object: { id: s.paymentId } });
    assert.equal(out.body.granted, true);
    assert.equal((await db.subRow(s.id)).status, "active");
  });

  it("старый expired single не реактивируется и не получает новый receipt", async () => {
    const u = await db.user(); const s = await db.sub(u, "single", { status: "expired" }); paid(s, "single");
    const out = await webhook(CURRENT, s.paymentId);
    assert.equal(out.status, 200); assert.equal(out.body.granted, false); assert.equal(out.body.status, "expired");
    assert.equal((await db.subRow(s.id)).status, "expired");
    assert.equal((await db.main.query("select count(*)::int as n from public.single_payment_activations where subscription_id=$1", [s.id])).rows[0].n, 0);
  });

  it("поздний авторитетный succeeded после cancelled выдаёт single один раз", async () => {
    const u = await db.user(); const s = await db.sub(u, "single");
    paid(s, "single", { status: "canceled", paid: false });
    const canceled = await webhook(CURRENT, s.paymentId);
    assert.equal(canceled.body.status, "cancelled");
    paid(s, "single"); const paidResult = await webhook(CURRENT, s.paymentId);
    assert.equal(paidResult.body.granted, true);
    assert.equal((await webhook(CURRENT, s.paymentId)).body.granted, false);
    assert.equal((await db.subRow(s.id)).status, "active");
  });

  it("неподтверждённый refund: запрос только к refunds API, никаких изменений прав", async () => {
    const out = await webhook(CURRENT, "refund-test", { type: "notification", event: "refund.succeeded", object: { id: "refund-test", payment_id: "untrusted" } });
    assert.deepEqual(out, { status: 502, body: { ok: false, error: "refund_verification_failed" } });
    assert.deepEqual(state.log.map(({ method, path }) => [method, path]), [["GET", "/v3/refunds/refund-test"]]);
  });

  for (const body of [null, [], { object: { id: "x" } }, { type: "notification", event: "unknown", object: { id: "x" } }]) {
    it(`неподдерживаемое/поддельное уведомление не запускает внешние запросы: ${JSON.stringify(body)}`, async () => {
      const req = new Request("http://localhost/api/payment/webhook", { method: "POST", body: JSON.stringify(body) });
      const res = await CURRENT.POST(req);
      assert.equal(res.status, 400); assert.deepEqual(state.log, []);
    });
  }

  it("миграция не применена: RPC нет (PGRST202) → 500 migration_missing, доступ не выдан; после миграции повтор выдаёт один раз", async () => {
    const bare = await freshDb({ migrated: false });
    state.pool = bare.pool(4);
    const u = await bare.user({ premium: "10 days", plan: "unlimited" });
    const start = (await bare.profile(u)).premium_until;
    const s = await bare.sub(u);
    paid(s, "unlimited");
    const snap = await bare.snapshot();
    const out = await webhook(CURRENT, s.paymentId);
    assert.equal(out.status, 500);
    assert.deepEqual(out.body, { ok: false, error: "migration_missing" });
    assert.equal(net.rpcCalls().length, 1);
    assert.deepEqual(writes().map((r) => r.path), ["/rest/v1/rpc/grant_unlimited_payment", EXCEPTIONS_ENDPOINT]);
    assert.equal(await bare.snapshot(), snap);

    await runScript(bare.main, MIGRATION);
    const retry = await webhook(CURRENT, s.paymentId);
    assert.equal(retry.body.granted, true);
    assert.ok(await bare.holds("$1::timestamptz = $2::timestamptz + interval '30 days'", [(await bare.profile(u)).premium_until, start]));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Пересечение СТАРОГО (production до PR #105) и НОВОГО обработчиков.
// Оплаченные дни считаются по правилу PR: каждый платёж, выданный новым кодом, — +30 дней.

async function scenarioDifferentPayments(db, t) {
  // Старый A прочитал подписку, посчитал абсолютный срок, отметил подписку и встал перед
  // записью профиля; новый B того же пользователя продлил срок; старый A продолжил.
  const u = await db.user({ premium: "10 days", plan: "unlimited" });
  const a = await db.sub(u);
  const b = await db.sub(u);
  paid(a, "unlimited");
  paid(b, "unlimited");
  const g = gate(isProfileWrite(u));
  state.gates.push(g);
  const oldA = webhook(LEGACY, a.paymentId);
  await g.reached;
  const newB = await webhook(CURRENT, b.paymentId);
  const afterB = await db.daysLeft(u);
  g.open();
  const oldRes = await oldA;
  const final = await db.daysLeft(u);
  t.diagnostic(`было 10 дн. → новый B: ${afterB} дн. (granted=${newB.body.granted}) → после записи старого A: ${final} дн., ответ старого ${oldRes.status}`);
  return { u, a, b, afterB, final, oldRes, newB };
}

async function scenarioSamePayment(db, t) {
  // Старый обработчик прочитал ещё не обработанный платёж A и посчитал срок; новый код
  // успел активировать A; старый продолжил запись.
  const u = await db.user({ premium: "10 days", plan: "unlimited" });
  const a = await db.sub(u);
  paid(a, "unlimited");
  const g = gate(isSubPatch(a.id));
  state.gates.push(g);
  const oldA = webhook(LEGACY, a.paymentId);
  await g.reached;
  const newA = await webhook(CURRENT, a.paymentId);
  const afterNew = await db.daysLeft(u);
  g.open();
  const oldRes = await oldA;
  const final = await db.daysLeft(u);
  t.diagnostic(`было 10 дн. → новый A: ${afterNew} дн. → после записи старого A: ${final} дн., ответ старого ${oldRes.status}`);
  return { u, a, afterNew, final, oldRes, newA };
}

describe(`пересечение обработчиков: до ограждения (миграция ${HEAD_BEFORE_FENCE.slice(0, 7)}) — воспроизведение`, () => {
  let db;
  before(async () => {
    db = await freshDb({ migration: gitShow(HEAD_BEFORE_FENCE, MIGRATION_PATH) });
  });
  beforeEach(() => {
    state.pool = db.pool(8);
  });

  it("разные платежи: запоздавшая запись старого A стирает продление нового B", async (t) => {
    const r = await scenarioDifferentPayments(db, t);
    assert.ok(Math.abs(r.afterB - 40) < 0.01, "B продлил 10 → 40");
    assert.ok(Math.abs(r.final - 30) < 0.01, "старый A перезаписал «сейчас + 30»: потеряны 10 оставшихся дней и 30 дней B");
  });

  it("один платёж: старый обработчик, прочитавший его до активации, затирает остаток", async (t) => {
    const r = await scenarioSamePayment(db, t);
    assert.ok(Math.abs(r.afterNew - 40) < 0.01);
    assert.ok(Math.abs(r.final - 30) < 0.01, "потеряны 10 оставшихся дней");
  });
});

describe("пересечение обработчиков: с ограждением (текущая миграция)", () => {
  let db;
  before(async () => {
    db = await freshDb();
  });
  beforeEach(() => {
    state.pool = db.pool(8);
  });

  it("разные платежи: старый A после миграции получает отказ, B продлевает, повтор A новым кодом — все 60 дней на месте", async (t) => {
    const u = await db.user({ premium: "10 days", plan: "unlimited" });
    const start = (await db.profile(u)).premium_until;
    const a = await db.sub(u);
    const b = await db.sub(u);
    paid(a, "unlimited");
    paid(b, "unlimited");
    const g = gate(isSubPatch(a.id)); // старый A прочитал и посчитал срок, стоит перед записью
    state.gates.push(g);
    const oldA = webhook(LEGACY, a.paymentId);
    await g.reached;
    const newB = await webhook(CURRENT, b.paymentId);
    g.open();
    const oldRes = await oldA;
    const afterOld = await db.daysLeft(u);
    const retryA = await webhook(CURRENT, a.paymentId); // ЮKassa повторяет A — уже новому коду
    const final = await db.daysLeft(u);
    t.diagnostic(`было 10 дн. → новый B: +30 → старый A: ${oldRes.status} ${JSON.stringify(oldRes.body)}, срок ${afterOld} дн. → повтор A новым кодом: ${final} дн.`);
    assert.equal(newB.body.granted, true);
    assert.deepEqual(oldRes, { status: 500, body: { ok: false, error: "sub_update_failed" } });
    assert.ok(Math.abs(afterOld - 40) < 0.01, "старый A ничего не записал");
    assert.equal(retryA.body.granted, true);
    assert.ok(await db.holds("$1::timestamptz = $2::timestamptz + interval '60 days'", [(await db.profile(u)).premium_until, start]), "10 + 30 + 30");
    assert.equal((await db.subRow(a.id)).status, "active");
  });

  it("один платёж: старый обработчик, прочитавший его до активации новым кодом, получает отказ; остаток цел", async (t) => {
    const r = await scenarioSamePayment(db, t);
    assert.ok(Math.abs(r.afterNew - 40) < 0.01);
    assert.deepEqual(r.oldRes, { status: 500, body: { ok: false, error: "sub_update_failed" } });
    assert.ok(Math.abs(r.final - 40) < 0.01, "срок не уменьшен");
    const retry = await webhook(CURRENT, r.a.paymentId);
    assert.equal(retry.body.granted, false);
    assert.ok(Math.abs((await db.daysLeft(r.u)) - 40) < 0.01);
  });

  it("повтор уже выданного платежа старым обработчиком (запоздавший или после отката кода) не уменьшает срок", async (t) => {
    const u = await db.user();
    const p1 = await db.sub(u);
    const p2 = await db.sub(u);
    paid(p1, "unlimited");
    paid(p2, "unlimited");
    await webhook(CURRENT, p1.paymentId);
    await webhook(CURRENT, p2.paymentId);
    const before = await db.daysLeft(u);
    const old = await webhook(LEGACY, p1.paymentId); // старый «чинит» профиль сроком p1
    const final = await db.daysLeft(u);
    t.diagnostic(`две выдачи: ${before} дн. → старый повтор p1: ${old.status} ${JSON.stringify(old.body)} → ${final} дн.`);
    assert.deepEqual(old, { status: 500, body: { ok: false, error: "profile_update_failed" } });
    assert.ok(Math.abs(final - before) < 0.001 && Math.abs(final - 60) < 0.01);
  });

  it("старый обработчик после миграции: новый безлимит не активирует (500, ЮKassa повторит), разовый работает как прежде", async () => {
    const u = await db.user();
    const s = await db.sub(u);
    const single = await db.sub(u, "single");
    paid(s, "unlimited");
    paid(single, "single");
    const snap = await db.snapshot();
    const out = await webhook(LEGACY, s.paymentId);
    assert.deepEqual(out, { status: 500, body: { ok: false, error: "sub_update_failed" } });
    assert.equal(await db.snapshot(), snap);
    const outSingle = await webhook(LEGACY, single.paymentId);
    assert.equal(outSingle.status, 200);
    assert.equal((await db.subRow(single.id)).status, "active");
  });

  it("старый A успел отметить подписку ДО миграции и стоит перед записью профиля: миграция не применяется, пока A не завершится", async (t) => {
    const bare = await freshDb({ migrated: false });
    state.pool = bare.pool(6);
    const u = await bare.user({ premium: "10 days", plan: "unlimited" });
    const a = await bare.sub(u);
    const b = await bare.sub(u);
    paid(a, "unlimited");
    paid(b, "unlimited");
    const g = gate(isProfileWrite(u));
    state.gates.push(g);
    const oldA = webhook(LEGACY, a.paymentId);
    await g.reached; // подписка A уже active, профиль ещё не записан
    const refused = await runScript(bare.main, MIGRATION).then(() => null, (e) => e.message);
    t.diagnostic(`миграция во время незавершённой активации: ${refused}`);
    assert.match(refused ?? "", /незавершённ/);
    assert.equal((await bare.main.query("select to_regprocedure('public.grant_unlimited_payment(uuid,text)') as f")).rows[0].f, null, "ничего не создано");
    g.open();
    assert.equal((await oldA).status, 200); // A завершился по-старому (до выпуска)
    const afterA = await bare.daysLeft(u);
    await runScript(bare.main, MIGRATION);
    const newB = await webhook(CURRENT, b.paymentId);
    const final = await bare.daysLeft(u);
    t.diagnostic(`старый A (до миграции): ${afterA} дн. → миграция → новый B: ${final} дн.`);
    assert.equal(newB.body.granted, true);
    assert.ok(Math.abs(final - afterA - 30) < 0.01, "после выпуска B добавил полные 30 дней к сроку A");
  });
});
