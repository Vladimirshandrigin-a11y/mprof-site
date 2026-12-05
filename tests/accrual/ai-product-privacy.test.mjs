import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { BUILD_DIR, authLib } from "./helpers/modules.mjs";

const req = createRequire(path.join(BUILD_DIR, "loader.js"));
const analyze = req("./api/ai/analyze/route.js");
const advice = req("./api/ai/profit-advice/route.js");
const privateName = "private.product@example.invalid";
const privateSku = "private-sku-190825";
const unknownRef = "Pdeadbeef_99";
const outbound = (request) => {
  const content = request.messages.find(({ role }) => role === "user").content;
  return JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
};

const input = {
  revenue: 10000,
  userId: "private-user-uuid",
  email: "private-email@example.invalid",
  phone: "+7 000 111-22-33",
  apiKey: "private-client-api-key",
  document: "private-raw-XLSX",
  salary: 7077,
  loyaltyPayouts: 9099,
  profit: -250,
  margin: -2.5,
  marketplace: "private-market@example.invalid",
  period: "2026-10 private-period@example.invalid",
  fulfillmentMode: "private-fulfillment@example.invalid",
  mode: "private-mode@example.invalid",
  products: [{ name: privateName, sku: privateSku, profit: -250, margin: -2.5 }],
  recentCalcs: [{ name: privateName, marketplace: "private-history@example.invalid", profit: -250 }],
};

describe("AI routes minimize outbound product data", { concurrency: false }, () => {
  let previousKey;
  let sent;
  let document;
  let gatewayFailure;
  let serverLogs;
  let plan;
  let invalidReply;
  let userGuard;

  beforeEach(() => {
    previousKey = process.env.TIMEWEB_AI_GATEWAY_KEY;
    process.env.TIMEWEB_AI_GATEWAY_KEY = "synthetic-key";
    sent = [];
    gatewayFailure = null;
    serverLogs = [];
    plan = "unlimited";
    invalidReply = false;
    userGuard = null;
    const profile = {
      select: () => profile,
      eq: () => profile,
      single: async () => ({ data: { plan, premium_until: "2099-01-01" } }),
    };
    mock.method(authLib, "authenticateRequest", async (request) => ({
      ok: true,
      userId: request.headers.get("x-qa-user") ?? "synthetic-user",
      admin: {
        from: () => profile,
        rpc: (name, args) => ({
          abortSignal: async () => ({ data: userGuard?.(name, args) ?? 0, error: null }),
        }),
      },
    }));
    mock.method(globalThis, "fetch", async (_url, init) => {
      sent.push(JSON.parse(init.body));
      if (gatewayFailure) return Response.json({ error: gatewayFailure }, { status: 502 });
      if (invalidReply) return Response.json({ choices: [{ message: { content: null } }] });
      const reply = typeof document === "function" ? await document(outbound(sent.at(-1))) : document;
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) }, finish_reason: "private-finish@example.invalid" }] });
    });
    mock.method(console, "log", (...parts) => serverLogs.push(parts));
    mock.method(console, "warn", (...parts) => serverLogs.push(parts));
  });

  afterEach(() => {
    mock.restoreAll();
    if (previousKey === undefined) delete process.env.TIMEWEB_AI_GATEWAY_KEY;
    else process.env.TIMEWEB_AI_GATEWAY_KEY = previousKey;
  });

  async function request(route, slug, payload) {
    const response = await route.POST(new Request(`https://mprof-isolated.test/api/ai/${slug}`, {
      method: "POST", body: JSON.stringify(payload),
    }));
    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(JSON.stringify(sent[0]), /private[-.]|example\.invalid|synthetic-key|000 111-22-33|2026-10/);
    const metrics = outbound(sent[0]);
    const output = await response.json();
    assert.equal(output.source, "timeweb_gateway");
    assert.doesNotMatch(JSON.stringify(serverLogs), /private-finish|synthetic-user/);
    return { metrics, output };
  }

  it("tells both Gateway routes to rank at most five expenses when the input contains more", async () => {
    const data = { ...input, cost: 4100, commission: 1200, logistics: 700, ads: 500, storage: 300, tax: 600 };
    document = { expensePriorities: [], productPriorities: [] };
    for (const [route, slug] of [[analyze, "analyze"], [advice, "profit-advice"]]) {
      sent = [];
      const { metrics } = await request(route, slug, data);
      assert.ok(Object.keys(metrics.расходы).length > 5);
      const system = sent[0].messages.find(({ role }) => role === "system").content;
      assert.match(system, /expensePriorities: максимум 5 элементов по убыванию приоритета\./);
      assert.match(system, /productPriorities: максимум 15 элементов\./);
      assert.deepEqual(sent[0].response_format, { type: "json_object" });
    }
  });

  it("profit-advice sends ranges and restores only known references", async () => {
    document = ({ товары: [{ ref }] }) => ({
      expensePriorities: [], productPriorities: [ref, unknownRef],
      summary: `Проверьте ${ref} и сэкономьте 17%`,
    });
    const { metrics, output } = await request(advice, "profit-advice", input);
    assert.equal(metrics.площадка, "unknown");
    assert.equal(Object.hasOwn(metrics, "период"), false);
    assert.equal(metrics.схемаДоставки, "unknown");
    assert.deepEqual(metrics.результат, { result: "loss", margin: "negative" });
    assert.doesNotMatch(JSON.stringify(metrics), /10000|-250|-2\.5/);
    assert.match(output.aiDoc.summary, /10\s000 ₽.*250 ₽/);
    assert.deepEqual(metrics.товары, [{ ref: metrics.товары[0].ref, status: "loss" }]);
    assert.doesNotMatch(JSON.stringify(output.aiDoc), /17%|сэкономьте/);
    assert.deepEqual(output.aiDoc.skuInsights, [
      { name: privateName, issue: "Товар убыточный по текущему расчёту.", action: "Сверьте его цену, себестоимость, комиссии и логистику по заказам." },
    ]);
  });

  it("analyze keeps exact product figures local and sends only comparative directions", async () => {
    document = (metrics) => {
      const [{ ref }] = metrics.товары_топ15;
      return {
        expensePriorities: ["логистика", "реклама", "unknown"],
        productPriorities: [ref, unknownRef],
        diagnosis: { mainConclusion: "Фиктивная экономия 12345 ₽" },
      };
    };
    const { metrics, output } = await request(analyze, "analyze", {
      ...input, ads: 789.01, logistics: 1234.56, marketplace: "wb", period: "2026-10-27",
      recentCalcs: [
        { marketplace: "wb", revenue: 21021, profit: -55, margin: -0.5, note: privateName },
        { marketplace: "wb", revenue: 19019, profit: -50, margin: -0.5, id: privateSku },
      ],
    });
    assert.equal(metrics.маркетплейс, "wb");
    assert.deepEqual(metrics.результат, { result: "loss", margin: "negative" });
    assert.deepEqual(metrics.расходы, { реклама: "5_to_15", логистика: "5_to_15" });
    assert.match(output.aiDoc.diagnosis.mainConclusion, /250 ₽.*10\s000 ₽/);
    assert.deepEqual(output.aiDoc.profitLeaks.map(({ title, amount }) => [title, amount]), [["Логистика", 1234.56], ["Реклама", 789.01]]);
    assert.equal(output.aiDoc.sevenDayPlan.length, 7);
    assert.doesNotMatch(JSON.stringify(output), /12345|Фиктивная/);
    assert.deepEqual(metrics.сравнение_расчётов, { выручка: "выше", прибыль: "ниже", маржа: "без изменений" });
    for (const key of ["период_отчёта", "последние_расчёты", "убыточные_товары", "низкомаржинальные_товары", "зарплата", "выплаты_партнёрам"]) {
      assert.equal(Object.hasOwn(metrics, key), false, key);
    }
    assert.doesNotMatch(JSON.stringify(metrics), /21021|19019|7077|9099|1234\.56|789\.01|10000|-250|-2\.5/);
    assert.deepEqual(metrics.товары_топ15, [{ ref: metrics.товары_топ15[0].ref, status: "loss" }]);
    assert.deepEqual(output.aiDoc.skuAudit.map(({ name, sku, profit, margin }) => ({ name, sku, profit, margin })), [
      { name: privateName, sku: privateSku, profit: -250, margin: -2.5 },
    ]);
  });

  it("separates profitable periods and missing product facts without inventing zeroes", async () => {
    document = ({ товары_топ15 }) => ({
      expensePriorities: ["хранение"], productPriorities: [товары_топ15[1].ref, товары_топ15[0].ref],
    });
    const data = {
      revenue: 71683.12, profit: 18201.37, margin: 25.39, storage: 4818.21,
      products: [{ name: privateName, sku: privateSku, profit: 123.45, margin: 9.87 }, { name: "QA B" }],
    };
    const { metrics, output } = await request(analyze, "analyze", data);
    assert.deepEqual(metrics.результат, { result: "profit", margin: "15_to_30" });
    assert.doesNotMatch(JSON.stringify(metrics), /71683|18201|25\.39|4818|123\.45|9\.87|QA B/);
    assert.deepEqual(output.aiDoc.skuAudit.map(({ profit, margin }) => [profit, margin]), [[null, null], [123.45, 9.87]]);
    assert.equal(output.aiDoc.moneyBreakdown[0].amount, 4818.21);
    assert.match(output.aiDoc.diagnosis.mainConclusion, /18\s201,37 ₽.*71\s683,12 ₽.*25,39%/);
  });

  it("reports missing headline values without calculating a share or claiming break-even", async () => {
    document = { expensePriorities: [], productPriorities: [] };
    const { metrics, output } = await request(analyze, "analyze", { cost: 31.52 });
    assert.deepEqual(metrics.результат, { result: "unknown", margin: "unavailable" });
    assert.equal(metrics.расходы.себестоимость, "unavailable");
    assert.equal(output.aiDoc.moneyBreakdown[0].percent, null);
    assert.match(output.aiDoc.diagnosis.mainConclusion, /не указан/);
  });

  it("blocks both routes for a single-purchase account before any Gateway request", async () => {
    plan = "single";
    for (const route of [analyze, advice]) {
      const response = await route.POST(new Request("https://mprof-isolated.test", { method: "POST", body: JSON.stringify(input) }));
      assert.equal(response.status, 403);
    }
    assert.equal(sent.length, 0);
  });

  it("handles malformed Gateway replies without exposing logs or retrying", async () => {
    invalidReply = true;
    for (const [route, source] of [[analyze, "fallback"], [advice, "timeweb_gateway_error"]]) {
      const response = await route.POST(new Request("https://mprof-isolated.test", { method: "POST", body: JSON.stringify(input) }));
      assert.equal((await response.json()).source, source);
    }
    assert.equal(sent.length, 2);
    assert.doesNotMatch(JSON.stringify(serverLogs), /private[-.]|synthetic-user|synthetic-key/);
  });

  it("keeps concurrent requests and product references isolated across users", async () => {
    const claims = new Set();
    userGuard = (name, args) => {
      if (name !== "claim_ai_request") return 0;
      if (claims.has(args.p_user_id)) return 90;
      claims.add(args.p_user_id);
      return 0;
    };
    let release, started;
    const pending = new Promise((resolve) => { release = resolve; });
    const firstStarted = new Promise((resolve) => { started = resolve; });
    document = async ({ товары: [{ ref }] }) => {
      if (sent.length === 1) { started(); await pending; }
      return { expensePriorities: [], productPriorities: [ref] };
    };
    const post = (route, user, name) => route.POST(new Request("https://mprof-isolated.test", {
      method: "POST", headers: { "x-qa-user": user },
      body: JSON.stringify({ ...input, products: [{ name, profit: -250, margin: -2.5 }] }),
    }));
    const first = post(advice, "private-user-a", privateName);
    await firstStarted;
    try {
      assert.equal((await post(analyze, "private-user-a", privateName)).status, 429);
      const second = await post(advice, "private-user-b", "Другой синтетический товар");
      assert.equal((await second.json()).aiDoc.skuInsights[0].name, "Другой синтетический товар");
    } finally {
      release();
    }
    assert.equal((await (await first).json()).aiDoc.skuInsights[0].name, privateName);
    assert.equal(sent.length, 2);
    assert.notEqual(outbound(sent[0]).товары[0].ref, outbound(sent[1]).товары[0].ref);
    assert.doesNotMatch(JSON.stringify(serverLogs), /private-user-/);
  });

  it("omits untrusted gateway diagnostics and account IDs from logs and error responses", async () => {
    gatewayFailure = {
      type: "private-type@example.invalid",
      code: "private-code@example.invalid",
      message: "private-message@example.invalid",
    };

    for (const [slug, route, expectedSource] of [
      ["analyze", analyze, "fallback"],
      ["profit-advice", advice, "timeweb_gateway_error"],
    ]) {
      const response = await route.POST(new Request(`https://mprof-isolated.test/api/ai/${slug}`, {
        method: "POST", body: JSON.stringify(input),
      }));
      assert.equal(response.status, 200);
      const output = await response.json();
      assert.equal(output.source, expectedSource);
      assert.doesNotMatch(JSON.stringify(output), /private-(type|code|message)|synthetic-user/);
    }

    assert.equal(sent.length, 2);
    assert.doesNotMatch(JSON.stringify(serverLogs), /private-(type|code|message)|synthetic-user/);
    assert.match(JSON.stringify(serverLogs), /"status":502/);
  });
});
