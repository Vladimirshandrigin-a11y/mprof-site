import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import path from "node:path";
import { test, mock } from "node:test";
import { authLib, BUILD_DIR, cryptoLib, nextServer } from "./helpers/modules.mjs";
import { numberedReportFixture } from "./helpers/numbered-report-fixture.mjs";

const req = createRequire(path.join(BUILD_DIR, "numbered-diagnostic.cjs"));
const route = req("./api/ozon/accrual-migration-diagnostic/route.js");
const { NextRequest, NextResponse } = nextServer;
const owner = "fixture-authorized-owner";
const routeUrl = "https://fixture.invalid/api/ozon/accrual-migration-diagnostic";
const input = () => new NextRequest(routeUrl, {
  method: "POST",
  body: JSON.stringify({ month: "2026-06", realizationOnly: true }),
});

test("owner diagnostic calls the numbered reports and never writes or falls back", async (t) => {
  const prev = process.env.OZON_ACCRUAL_DIAGNOSTIC_USER_IDS;
  process.env.OZON_ACCRUAL_DIAGNOSTIC_USER_IDS = owner;
  t.after(() => {
    mock.restoreAll();
    if (prev === undefined) delete process.env.OZON_ACCRUAL_DIAGNOSTIC_USER_IDS;
    else process.env.OZON_ACCRUAL_DIAGNOSTIC_USER_IDS = prev;
  });
  let user = null;
  const reads = [];
  const admin = {
    from(table) {
      reads.push(table);
      assert.match(table, /^(profiles|ozon_connections)$/);
      return { select: () => ({ eq: (_column, value) => ({ maybeSingle: async () => {
        assert.equal(value, owner);
        const row = table === "profiles"
          ? { plan: "unlimited", premium_until: "2099-01-01", calculations_used: 0 }
          : { client_id: "fixture-seller", api_key_encrypted: "fixture-encrypted" };
        return { data: row, error: null };
      } }) }) };
    },
    rpc() { assert.fail("diagnostic must not call a write or quota RPC"); },
  };
  mock.method(authLib, "authenticateRequest", async () => user
    ? { ok: true, userId: user, admin }
    : { ok: false, response: NextResponse.json({}, { status: 401 }) });
  mock.method(cryptoLib, "isEncryptionConfigured", () => true);
  mock.method(cryptoLib, "decryptOzonApiKey", () => "fixture-oauth");
  let now = Date.parse("2026-12-10T12:00:00Z");
  mock.method(Date, "now", () => now);
  const fixture = numberedReportFixture({ number: "21348181" });
  mock.method(globalThis, "fetch", async (url, opts = {}) => fixture.upstream({
    url, body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers,
  }));
  assert.equal((await route.POST(input())).status, 401);
  user = "fixture-not-authorized";
  assert.equal((await route.POST(input())).status, 404);
  assert.equal((await route.GET(new NextRequest(routeUrl))).status, 404);
  assert.deepEqual(reads, []);
  assert.deepEqual(fixture.calls, []);
  user = owner;
  assert.equal((await route.GET(new NextRequest(routeUrl))).status, 200);
  assert.deepEqual(reads, []);
  const pending = await (await route.POST(input())).json();
  assert.equal(pending.realizationCheck.errorCode, "realization_pending");
  now += 45_001;
  const checked = await (await route.POST(input())).json();
  assert.equal(checked.realizationCheck.dataComplete, true);
  assert.equal(checked.realizationCheck.source, "numbered_realization");
  assert.equal(checked.realizationCheck.sums.saleQuantity, 16);
  assert.equal(checked.realizationCheck.evidence.documentNumber, "21348181");
  assert.equal(checked.realizationCheck.evidence.uniqueSkuCount, 3);
  const totals = [[111, "10", "2", "150000", "30000"], [222, "5", "0", "90000", "0"], [333, "1", "0", "10000", "0"]];
  const expectedDigest = createHash("sha256").update(JSON.stringify(totals)).digest("hex");
  assert.equal(checked.realizationCheck.evidence.skuTotalsSha256, expectedDigest);
  const methods = fixture.calls.map(call => call.p);
  for (const suffix of ["/list", "/number/create", "/number/posting/create", "/report/info"]) {
    assert.ok(methods.some(method => method.endsWith(suffix)));
  }
  assert.ok(methods.every(method => method.startsWith("/v1/report/") || ["/standard", "/posting"].includes(method)));
  assert.deepEqual(reads, ["profiles", "ozon_connections", "profiles", "ozon_connections"]);
  assert.doesNotMatch(JSON.stringify(checked), /fixture-oauth|ART-A|10001|fixture-seller/);

  const invalid = numberedReportFixture({ partialLine: true });
  globalThis.fetch.mock.mockImplementation(async (url, opts = {}) => invalid.upstream({
    url, body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers,
  }));
  assert.equal((await (await route.POST(input())).json()).realizationCheck.errorCode, "realization_pending");
  now += 45_001;
  const rejected = await (await route.POST(input())).json();
  assert.equal(rejected.realizationCheck.errorCode, "realization_incomplete");
  assert.equal(rejected.realizationCheck.dataComplete, false);
  assert.equal(rejected.realizationCheck.evidence, null);
  assert.equal(rejected.truncated, true);
});
