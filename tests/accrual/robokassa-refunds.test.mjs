import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

const buildRequire = createRequire(join(process.env.ACCRUAL_BUILD_DIR, "loader.js"));
const { getRobokassaRefundState, requestRobokassaRefund } = buildRequire("./api/payment/_lib/robokassa-refunds.js");

const opKey = "11111111-1111-4111-a111-111111111111-demoABC123";
const requestId = "22222222-2222-4222-b222-22222222222a";
const intent = { opKey, paymentAmountKopecks: 14900, amountKopecks: 14900 };
const password3 = "synthetic-refund-password3";

test("builds the documented JWT for both full and partial cash refunds", async () => {
  for (const [amountKopecks, payload] of [[14900, { OpKey: opKey }], [999, { OpKey: opKey, RefundSum: 9.99 }]]) {
    let count = 0;
    const result = await requestRobokassaRefund({ ...intent, amountKopecks }, password3, async (url, options) => {
      count++;
      assert.equal(url, "https://services.robokassa.ru/RefundService/Refund/Create");
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      const [header, data, signature] = options.body.split(".");
      assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "HS256", typ: "JWT" });
      assert.deepEqual(JSON.parse(Buffer.from(data, "base64url")), payload);
      assert.equal(signature, createHmac("sha256", password3).update(`${header}.${data}`).digest("base64url"));
      return Response.json({ success: true, message: null, requestId: requestId.toUpperCase() });
    });
    assert.equal(count, 1);
    assert.deepEqual(result, { kind: "requested", requestId });
  }
});

test("indeterminate responses never retry Create or confirm a refund", async () => {
  for (const response of [
    null,
    new Response("size".repeat(4096)),
    new Response("upstream unavailable", { status: 503 }),
    new Response("{broken-json"),
    Response.json({ success: true, requestId: "invalid" }),
    Response.json({ success: false, requestId }),
  ]) {
    let count = 0;
    const result = await requestRobokassaRefund(intent, password3, async () => {
      count++;
      if (!response) throw new Error("response lost");
      return response;
    });
    assert.equal(count, 1);
    assert.deepEqual(result, { kind: "uncertain" });
  }

  const rejected = await requestRobokassaRefund(intent, password3, async () =>
    Response.json({ success: false, message: "NotEnoughOperationFunds", requestId: null }));
  assert.deepEqual(rejected, { kind: "rejected" });
});

test("fails locally before sending an invalid amount or operation key", async () => {
  for (const invalid of [
    { ...intent, opKey: "invalid key" },
    { ...intent, amountKopecks: 14901 },
    { ...intent, amountKopecks: 0 },
    { ...intent, amountKopecks: 100.1 },
  ]) {
    let count = 0;
    await assert.rejects(requestRobokassaRefund(invalid, password3, async () => {
      count++;
      return Response.json({});
    }), /invalid.*refund intent/i);
    assert.equal(count, 0);
  }
});

test("GetState accepts only matching provider ID, exact rubles and a documented status", async () => {
  const stored = { requestId, amountKopecks: 999 };
  const providerFields = { requestId: requestId.toUpperCase(), amount: 9.99 };
  const request = (body) => async (url, options) => {
    assert.equal(url, `https://services.robokassa.ru/RefundService/Refund/GetState?id=${requestId}`);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    return Response.json(body);
  };

  for (const label of ["finished", "processing", "canceled"]) {
    assert.equal(await getRobokassaRefundState(stored, request({ ...providerFields, label })), label);
  }
  for (const body of [
    { ...providerFields, label: "refunded" },
    { ...providerFields, label: "finished", amount: 9.99001 },
    { ...providerFields, label: "finished", amount: "9.99" },
    { ...providerFields, label: "finished", requestId: "11111111-1111-4111-a111-111111111111" },
    { message: "Id is invalid or request id does not exist" },
  ]) {
    assert.equal(await getRobokassaRefundState(stored, request(body)), "unverified");
  }
  assert.equal(await getRobokassaRefundState(stored, async () => {
    throw new Error("network unavailable");
  }), "unverified");
});
