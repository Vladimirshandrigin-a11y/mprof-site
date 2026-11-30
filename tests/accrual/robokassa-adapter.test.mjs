import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { robokassa } from "./helpers/modules.mjs";

const { createRobokassaAdapter } = robokassa;

const config = { merchant: "synthetic-only", password1: "fake-create", password2: "fake-result", mode: "live" };
const single = { subscriptionId: "s1", userId: "u1", plan: "single" };
const unlimited = { subscriptionId: "s2", userId: "u2", plan: "unlimited" };
const digest = (text) => createHash("sha256").update(text).digest("hex");
const notice = (id, value, password = config.password2) => new URLSearchParams({
  InvId: String(id),
  OutSum: value,
  SignatureValue: digest(`${value}:${id}:${password}`).toUpperCase(),
});

function stateXml({ result = "0", state = "100", amount = "149.000000", currency = "RUB", key = "fake-operation" } = {}) {
  return `<OperationStateResponse xmlns="http://merchant.roboxchange.com/WebService/">
    <Result><Code>${result}</Code></Result><State><Code>${state}</Code></State>
    <Info><OutSum>${amount}</OutSum><OutCurrLabel>${currency}</OutCurrLabel><OpKey>${key}</OpKey></Info>
  </OperationStateResponse>`;
}

function fixture({ mode = config.mode, response = stateXml(), failGrant = false } = {}) {
  const invoices = new Map();
  const grants = new Map();
  const calls = [];
  const store = {
    async claimInvoice({ subscriptionId, userId, plan }) {
      if (!invoices.has(subscriptionId)) {
        invoices.set(subscriptionId, { subscriptionId, userId, plan, invId: invoices.size + 1 });
      }
      const invoice = invoices.get(subscriptionId);
      if (invoice.userId !== userId) throw new Error("wrong owner");
      return invoice;
    },
    async findInvoice(invId) {
      return [...invoices.values()].find((i) => i.invId === invId) ?? null;
    },
    async grantOnce(payment) {
      await Promise.resolve();
      if (failGrant) throw new Error("synthetic storage failure");
      const existing = grants.get(payment.paymentId);
      if (existing) {
        assert.deepEqual(existing, payment);
        return "duplicate";
      }
      grants.set(payment.paymentId, payment);
      return "granted";
    },
  };
  const adapter = createRobokassaAdapter({ ...config, mode }, store, async (url, options) => {
    calls.push({ url, options });
    return new Response(response);
  });
  return { adapter, calls, grants };
}

test("checkout uses signed server prices and reuses the stored invoice on parallel retries", async () => {
  const { adapter } = fixture({ mode: "test" });
  const urls = await Promise.all([adapter.createCheckout(single), adapter.createCheckout(single), adapter.createCheckout(unlimited)]);
  assert.equal(urls[0].href, urls[1].href);
  assert.equal(urls[0].origin, "https://auth.robokassa.ru");
  assert.equal(urls[0].searchParams.get("IsTest"), "1");
  assert.equal(urls[0].searchParams.get("OutSum"), "149.00");
  assert.equal(urls[0].searchParams.get("InvId"), "1");
  assert.equal(urls[0].searchParams.get("SignatureValue"), digest("synthetic-only:149.00:1:fake-create"));
  assert.equal(urls[2].searchParams.get("InvId"), "2");
  assert.equal(urls[2].searchParams.get("OutSum"), "449.00");
  await assert.rejects(adapter.createCheckout({ ...single, userId: "unexpected" }), /wrong owner/);
  await assert.rejects(adapter.createCheckout({ ...single, plan: "unlimited" }), /binding mismatch/);
});

test("ResultURL validates the raw signature and the server-side invoice before lookup", async () => {
  const { adapter, calls } = fixture();
  await adapter.createCheckout(single);
  const duplicate = notice(1, "149.00");
  duplicate.append("OutSum", "149.00");
  const unsupportedFields = notice(1, "149.00");
  unsupportedFields.append("Shp_order", "foreign");
  for (const payload of [
    duplicate, unsupportedFields, notice(1, "149.00", config.password1),
    notice(1, "449.000000"), notice(1, "149.000001"), notice(2, "149"),
    notice("01", "149.00"), notice(2_147_483_648, "149.00"),
  ]) {
    assert.deepEqual(await adapter.confirmResult(payload), { status: "rejected" });
  }
  assert.equal(calls.length, 0);
});

test("concurrent and retried deliveries acknowledge one grant through the order store", async () => {
  const { adapter, calls, grants } = fixture();
  await adapter.createCheckout(single);
  const deliveries = Array.from({ length: 8 }, () => adapter.confirmResult(notice(1, "149.000000")));
  for (const response of await Promise.all(deliveries)) assert.deepEqual(response, { status: "ack", body: "OK1" });
  assert.equal(grants.size, 1);
  assert.equal(grants.get("robokassa:synthetic-only:1").amountKopecks, 14900);
  const { url, options } = calls[0];
  assert.equal(url, "https://auth.robokassa.ru/Merchant/WebService/Service.asmx/OpStateExt");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.equal(options.body.get("Signature"), digest("synthetic-only:1:fake-result"));
});

test("449 ₽ verifies without access to the single-payment order or provider history", async () => {
  const { adapter, grants } = fixture({ response: stateXml({ amount: "449.00" }) });
  await adapter.createCheckout(unlimited);
  assert.deepEqual(await adapter.confirmResult(notice(1, "449")), { status: "ack", body: "OK1" });
  assert.equal(grants.get("robokassa:synthetic-only:1").plan, "unlimited");
});

test("test callbacks never call OpStateExt and never grant rights", async () => {
  const { adapter, calls, grants } = fixture({ mode: "test" });
  await adapter.createCheckout(single);
  assert.deepEqual(await adapter.confirmResult(notice(1, "149.00")), { status: "test_only" });
  assert.equal(calls.length, 0);
  assert.equal(grants.size, 0);
});

test("provider pending, ambiguous responses and mismatched amount or currency cannot grant", async () => {
  for (const [response, status] of [
    [stateXml({ state: "50" }), "retry"],
    [stateXml({ result: "4" }), "retry"],
    [stateXml({ amount: "148.00" }), "rejected"],
    [stateXml({ currency: "USD" }), "rejected"],
    [stateXml({ key: "" }), "rejected"],
  ]) {
    const { adapter, grants } = fixture({ response });
    await adapter.createCheckout(single);
    assert.deepEqual(await adapter.confirmResult(notice(1, "149.00")), { status });
    assert.equal(grants.size, 0);
  }
});

test("unreadable or unsafe provider XML and storage errors acknowledge no payment", async () => {
  for (const options of [
    { response: "x".repeat(33 * 1024) },
    { response: '<!DOCTYPE r [<!ENTITY example "test">]>' + stateXml() },
    { response: stateXml().replace("<Code>0</Code>", "<Code>0</Code><Code>0</Code>") },
    { response: "<malformed>" },
    { failGrant: true },
  ]) {
    const { adapter, grants } = fixture(options);
    await adapter.createCheckout(single);
    await assert.rejects(adapter.confirmResult(notice(1, "149.00")));
    assert.equal(grants.size, 0);
  }
});
