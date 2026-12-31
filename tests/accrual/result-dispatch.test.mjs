import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { dispatcher, register, formType, resultPath } from "../../ops/robokassa-dispatch/dispatch.mjs";
import { endpoint, production } from "../../ops/robokassa-dispatch/transport.mjs";

const testKey = randomBytes(32).toString("hex");
const liveKey = randomBytes(32).toString("hex");
const reservation = {
  single: 1400000001, unlimited: 1400000002, cancelSingle: 1400000003, cancelUnlimited: 1400000004,
};
const invoices = register(reservation);
const config = { testKey, liveKey, invoices };
const raw = s => Buffer.from(s);
function form(key, id, amount, suffix = "") {
  const digest = createHash("sha256").update([amount, id, key].join(":")).digest("hex");
  return raw(new URLSearchParams({
    OutSum: amount, InvId: String(id), SignatureValue: digest.toUpperCase(),
  }) + suffix);
}
const qaOK = async bytes => ({ status: 200, body: "OK" + new URLSearchParams(bytes.toString()).get("InvId") });

test("registry and verification pairs must be disjoint before opening ingress", () => {
  for (const id of [undefined, reservation.single, -1, 2147483648, 1.5, "1450000000"]) {
    assert.throws(() => register({ ...reservation, unlimited: id }));
  }
  assert.throws(() => dispatcher({ ...config, liveKey: testKey }, { qa: qaOK, live: qaOK }));
  assert.throws(() => dispatcher(config, { qa: qaOK }));
  assert.throws(() => dispatcher({ invoices, testKey }, { live: qaOK, qa: qaOK }));
});

test("test key, reserved ID and exact price precede any live client, even without IsTest", async () => {
  let qa = 0, live = 0;
  const handle = dispatcher(config, {
    qa: bytes => {
      qa++;
      assert.deepEqual([...new URLSearchParams(bytes.toString()).keys()], ["InvId", "OutSum", "SignatureValue"]);
      return qaOK(bytes);
    },
    live: () => { live++; throw new Error(); },
  });
  for (const [id, sum, optional] of [
    [reservation.single, "149.000000", "&Email=synthetic%40example.invalid"],
    [reservation.unlimited, "449.00", "&IsTest=1"],
  ]) {
    assert.deepEqual(await handle(form(testKey, id, sum, optional)), { status: 200, body: "OK" + id });
  }
  assert.deepEqual([qa, live], [2, 0]);
});

test("no upstream on forged, conflicting, cancelled, unissued or ambiguous notifications", async () => {
  let calls = 0;
  const deny = () => { calls++; throw new Error(); };
  const handle = dispatcher(config, { qa: deny, live: deny });
  const { single, cancelSingle, cancelUnlimited } = reservation;
  for (const body of [
    form(testKey, single, "449"), form(testKey, single, "149.000001"),
    form(testKey, single, "149", "&IsTest=0"), form(liveKey, 83, "149", "&IsTest=1"),
    form(liveKey, single, "149"), form(testKey, 83, "149"), form(testKey, cancelSingle, "149"),
    form(testKey, cancelUnlimited, "449"), form(testKey, single, "149", "&IsTest=2"),
    form(testKey, single, "149", "&InvId=5"), form(testKey, single, "149", "&outsum=149"),
    form(testKey, single, "149", "&Signature%56alue=X"), form(testKey, single, "149", "&Shp_X=x"),
    form(testKey, single, "149", "&istest=1"), form(testKey, single, "149", "&IsTest=1&IsTest=0"),
    form(testKey, single, "149", "&unknown=%FF"), form(testKey, "0" + single, "149"),
    raw(form(testKey, single, "149").toString().replace("149&", "449&")),
    raw("InvId=1&SignatureValue=bad&OutSum=149"), Buffer.alloc(4097), Buffer.from([255]),
  ]) assert.ok([400, 503].includes((await handle(body)).status));
  assert.equal(calls, 0);
});

test("failure, timeout and wrong ACK can never fall back to the working handler", async () => {
  let calls = 0;
  const live = async () => { calls++; return { status: 200, body: "OK" + reservation.single }; };
  for (const qa of [async () => { throw Error(); }, async () => ({ status: 503, body: "retry" }),
    async () => ({ status: 200, body: "OK2" }), async () => ({ status: 302, body: "" })]) {
    const handle = dispatcher(config, { qa, live });
    assert.equal((await handle(form(testKey, reservation.single, "149"))).status, 503);
  }
  assert.equal(calls, 0);
});

test("real branch receives the unchanged form and retains retry semantics during QA failure", async t => {
  const seen = [];
  const server = createServer(endpoint(async bytes => {
    seen.push(bytes);
    return seen.length === 1 ? { status: 503, body: "verification_pending" } : { status: 200, body: "OK71" };
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const handle = dispatcher(config, {
    qa: async () => { throw Error(); }, live: production(server.address().port),
  });
  const valid = form(liveKey, 71, "449.000000", "&IsTest=0&IncCurrLabel=synthetic");
  assert.deepEqual(await handle(valid), { status: 503, body: "verification_pending" });
  assert.deepEqual(await handle(valid), { status: 200, body: "OK71" });
  assert.deepEqual(seen, [valid, valid]);
  const closed = dispatcher({ invoices, testKey }, { qa: qaOK });
  assert.notEqual((await closed(valid)).status, 200);
});

test("only the exact POST is admitted, no GET, opaque encodings or oversize bodies", async t => {
  let calls = 0;
  const listener = createServer(endpoint(async () => { calls++; return { status: 200, body: "OK" }; }));
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  t.after(() => listener.close());
  const url = "http://127.0.0.1:" + listener.address().port + resultPath;
  for (const [suffix, method, type, body] of [
    ["", "GET", formType, undefined], ["?IsTest=1", "POST", formType, "x"],
    ["/", "POST", formType, "x"], ["", "POST", "application/json", "{}"],
    ["", "POST", formType, "x".repeat(4097)],
  ]) {
    const response = await fetch(url + suffix, { method, headers: { "content-type": type }, body });
    assert.ok(response.status >= 400);
  }
  assert.equal(calls, 0);
});
