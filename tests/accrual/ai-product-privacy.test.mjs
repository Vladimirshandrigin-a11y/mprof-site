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
const ref = "MPROF_REF_1";
const unknownRef = "MPROF_REF_99";

const input = {
  revenue: 10000,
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

  beforeEach(() => {
    previousKey = process.env.TIMEWEB_AI_GATEWAY_KEY;
    process.env.TIMEWEB_AI_GATEWAY_KEY = "synthetic-key";
    sent = [];
    gatewayFailure = null;
    serverLogs = [];
    const profile = {
      select: () => profile,
      eq: () => profile,
      single: async () => ({ data: { plan: "unlimited", premium_until: "2099-01-01" } }),
    };
    mock.method(authLib, "authenticateRequest", async () => ({
      ok: true,
      userId: "synthetic-user",
      admin: {
        from: () => profile,
        rpc: () => ({ abortSignal: async () => ({ data: 0, error: null }) }),
      },
    }));
    mock.method(globalThis, "fetch", async (_url, init) => {
      sent.push(JSON.parse(init.body));
      if (gatewayFailure) return Response.json({ error: gatewayFailure }, { status: 502 });
      return Response.json({ choices: [{ message: { content: JSON.stringify(document) }, finish_reason: "private-finish@example.invalid" }] });
    });
    mock.method(console, "log", (...parts) => serverLogs.push(parts));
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
    assert.doesNotMatch(JSON.stringify(sent[0]), /private[-.]|example\.invalid/);
    const content = sent[0].messages.find(({ role }) => role === "user").content;
    const metrics = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
    const output = await response.json();
    assert.equal(output.source, "timeweb_gateway");
    assert.doesNotMatch(JSON.stringify(serverLogs), /private-finish|synthetic-user/);
    return { metrics, output };
  }

  it("profit-advice sends numeric rows and restores only known references", async () => {
    document = {
      verdict: "Расчёт убыточен",
      summary: `Проверьте ${ref}`,
      skuInsights: [
        { name: ref, issue: "Отрицательная маржа", action: "Сверить расходы" },
        { name: unknownRef, issue: "Посторонняя строка" },
      ],
      actionPlan: [{ action: "Сверить расходы" }],
    };
    const { metrics, output } = await request(advice, "profit-advice", input);
    assert.equal(metrics.площадка, "unknown");
    assert.equal(metrics.период, "не указан");
    assert.equal(metrics.схемаДоставки, "unknown");
    assert.equal(metrics.чистаяПрибыль, -250);
    assert.deepEqual(metrics.товары, [{ ref, profit: -250, margin: -2.5 }]);
    assert.equal(output.aiDoc.summary, `Проверьте ${privateName}`);
    assert.deepEqual(output.aiDoc.skuInsights, [
      { name: privateName, issue: "Отрицательная маржа", action: "Сверить расходы" },
    ]);
  });

  it("analyze sends the same reference in loss rows and restores the local SKU", async () => {
    document = {
      diagnosis: { mainConclusion: "Убыток составляет 250 ₽" },
      finalActions: [{ title: "Сверить расходы", action: "Проверить документы" }],
      skuAudit: [
        { sku: ref, name: ref, profit: -250, margin: -2.5, action: "Сверить расходы" },
        { sku: unknownRef, name: unknownRef, profit: 5, margin: 1 },
      ],
    };
    const { metrics, output } = await request(analyze, "analyze", {
      ...input, marketplace: "wb", period: "2026-10-27",
    });
    const rows = [{ ref, profit: -250, margin: -2.5 }];
    assert.equal(metrics.маркетплейс, "wb");
    assert.equal(metrics.период_отчёта, "2026-10");
    assert.equal(metrics.чистая_прибыль, -250);
    assert.equal(metrics.последние_расчёты[0].marketplace, "unknown");
    assert.deepEqual(metrics.товары_топ15, rows);
    assert.deepEqual(metrics.убыточные_товары, rows);
    assert.equal(output.aiDoc.skuAudit.length, 1);
    const [product] = output.aiDoc.skuAudit;
    assert.equal(product.name, privateName);
    assert.equal(product.sku, privateSku);
    assert.equal(product.profit, -250);
    assert.equal(product.margin, -2.5);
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
