import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { it } from "node:test";

const buildRequire = createRequire(join(process.env.DB_TEST_BUILD_DIR, "loader.js"));
const { captureLanding } = buildRequire("./analytics/browser.js");
const { attributionOf } = buildRequire("./analytics/model.js");
const { metricParameters } = buildRequire("./analytics/server.js");

const vkCreativeIds = [
  "v15_revenue_to_profit_9x16", "v30_manual_calculator_9x16", "v60_two_products_9x16",
  ...["b01_revenue_profit", "b02_ozon_question", "b03_same_revenue", "b04_expense_breakdown", "b05_free_first"]
    .flatMap((creative) => ["1x1", "4x5", "9x16"].map((format) => `${creative}_${format}`)),
];

it("passes each approved VK link from browser capture to the Metrika pageview URL", () => {
  for (const creative of vkCreativeIds) {
    const expected = {
      utm_source: "vk", utm_medium: "organic_social", utm_campaign: "mprof_launch_14d", utm_content: creative,
    };
    const source = captureLanding(new URLSearchParams({ ...expected, email: "person@example.test" }).toString());
    assert.deepEqual(source, expected);

    const params = metricParameters({ id: "123", token: "synthetic" }, {
      type: "view", clientId: "1123456789012345678", path: "/", source,
    });
    assert.deepEqual(Object.fromEntries(new URL(params.get("dl")).searchParams), expected);
  }
});

it("drops unknown VK creative IDs, misplaced values and unapproved input", () => {
  const incoming = {
    utm_source: "mprof_launch_14d", utm_medium: "vk", utm_campaign: "organic_social",
    utm_content: "b01_revenue_profit_3x4", utm_term: "person@example.test", yclid: "79991234567",
  };
  assert.deepEqual(attributionOf(incoming, new Set()), {});
});

it("keeps separately approved values and the existing yclid format", () => {
  const otherCampaign = { utm_source: "telegram", utm_campaign: "interviews", yclid: "123456789012345678" };
  assert.deepEqual(attributionOf(otherCampaign, new Set(["telegram", "interviews"])), otherCampaign);
});
