import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beforeEach, it } from "node:test";
import { buildRequire, payTestEnv, read } from "./helpers/pay-db.mjs";

const env = payTestEnv();
const migration = read("supabase/migrations/20261129100827_ai_request_guard.sql");
const first = "a".repeat(64);
const second = "b".repeat(64);
let db;

beforeEach(async () => {
  db = await env.freshDb({ migrated: false, extraMigrations: [migration] });
});

async function claim(client, user, fingerprint, token = randomUUID()) {
  const result = await client.query("select public.claim_ai_request($1,$2,$3) as delay", [user, fingerprint, token]);
  return result.rows[0].delay;
}

function finish(client, user, token) {
  return client.query("select public.finish_ai_request($1,$2)", [user, token]);
}

function expireLease(user) {
  return db.main.query("update public.ai_request_guard set blocked_until = clock_timestamp() - interval '1 second' where user_id = $1", [user]);
}

it("независимые соединения допускают ровно одну попытку для аккаунта", async () => {
  const user = await db.user();
  const another = await db.user();
  const [left, right] = await db.serviceMany(2);
  const delays = await Promise.all([claim(left, user, first), claim(right, user, second)]);
  assert.equal(delays.filter((delay) => delay === 0).length, 1);
  assert.ok(delays.some((delay) => delay > 0 && delay <= 90));
  assert.equal(await claim(right, another, first), 0);
});

it("повтор A/B/A подавляется, новый вход доступен после паузы", async () => {
  const user = await db.user();
  const service = await db.service();
  const token = randomUUID();
  assert.equal(await claim(service, user, first, token), 0);
  await finish(service, user, token);
  assert.ok(await claim(service, user, second) > 0);
  await expireLease(user);
  assert.equal(await claim(service, user, second), 0);
  await expireLease(user);
  assert.ok(await claim(service, user, first) > 0);

  await db.main.query("update public.ai_request_guard set recent_requests = jsonb_build_object($2::text, clock_timestamp() - interval '1 second') where user_id = $1", [user, first]);
  assert.equal(await claim(service, user, second), 0);
  const stored = await db.main.query("select recent_requests from public.ai_request_guard where user_id = $1", [user]);
  assert.deepEqual(Object.keys(stored.rows[0].recent_requests), [second]);
});

it("утрата ответа сохраняет допуск, просроченный токен не освобождает новый", async () => {
  const user = await db.user();
  const service = await db.service();
  const abandoned = randomUUID();
  const current = randomUUID();
  assert.equal(await claim(service, user, first, abandoned), 0);
  assert.ok(await claim(service, user, second) > 0);
  await expireLease(user);
  assert.equal(await claim(service, user, second, current), 0);
  await finish(service, user, abandoned);
  assert.ok(await claim(service, user, first) > 5);
  const row = await db.main.query("select lease_token from public.ai_request_guard where user_id = $1", [user]);
  assert.equal(row.rows[0].lease_token, current);
});

it("публичные роли не читают журнал и не вызывают RPC", async () => {
  const user = await db.user();
  for (const role of ["anon", "authenticated"]) {
    const client = await db.client(role);
    await assert.rejects(claim(client, user, first), { code: "42501" });
    await assert.rejects(finish(client, user, randomUUID()), { code: "42501" });
    await assert.rejects(client.query("select * from public.ai_request_guard"), { code: "42501" });
  }
  const service = await db.service();
  await assert.rejects(claim(service, user, "invalid"), { code: "22023" });
  assert.equal(await claim(service, user, first), 0);
  await db.main.query("delete from auth.users where id = $1", [user]);
  const result = await db.main.query("select count(*)::int as count from public.ai_request_guard");
  assert.equal(result.rows[0].count, 0);
});

it("оба POST между независимыми соединениями отправляют только один запрос в Gateway", async (t) => {
  const user = await db.user({ plan: "unlimited", premium: "1 day" });
  const [adviceConnection, analyzeConnection] = await db.serviceMany(2);
  const auth = buildRequire("./api/cloud/_lib/auth.js");
  const advice = buildRequire("./api/ai/profit-advice/route.js");
  const analyze = buildRequire("./api/ai/analyze/route.js");
  const previousKey = process.env.TIMEWEB_AI_GATEWAY_KEY;
  process.env.TIMEWEB_AI_GATEWAY_KEY = "synthetic-test-only";
  t.after(() => {
    if (previousKey === undefined) delete process.env.TIMEWEB_AI_GATEWAY_KEY;
    else process.env.TIMEWEB_AI_GATEWAY_KEY = previousKey;
  });

  t.mock.method(auth, "authenticateRequest", async (request) => {
    const connection = request.url.endsWith("/profit-advice") ? adviceConnection : analyzeConnection;
    const profileQuery = {
      select: () => profileQuery,
      eq(column, value) {
        assert.equal(column, "id");
        assert.equal(value, user);
        return profileQuery;
      },
      single: async () => ({ data: await db.profile(user) }),
    };
    return {
      ok: true,
      userId: user,
      admin: {
        from(table) {
          assert.equal(table, "profiles");
          return profileQuery;
        },
        rpc(name, args) {
          return {
            async abortSignal() {
              if (name === "claim_ai_request") {
                return { data: await claim(connection, args.p_user_id, args.p_fingerprint, args.p_token) };
              }
              assert.equal(name, "finish_ai_request");
              await finish(connection, args.p_user_id, args.p_token);
              return { data: null };
            },
          };
        },
      },
    };
  });
  t.mock.method(console, "log", () => {});

  let providerCalls = 0;
  const providerEntered = Promise.withResolvers();
  const releaseProvider = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    providerCalls++;
    assert.equal(options.redirect, "error");
    providerEntered.resolve();
    await releaseProvider.promise;
    const document = { verdict: "Тест", summary: "Тест", actionPlan: [{ action: "Сверить", expectedEffect: "Контроль" }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(document) } }] });
  });

  const request = (route) => new Request(`https://mprof-isolated.test/api/ai/${route}`, {
    method: "POST", body: JSON.stringify({ revenue: 1234 }),
  });
  const firstResponse = advice.POST(request("profit-advice"));
  try {
    await Promise.race([providerEntered.promise, firstResponse.then(() => assert.fail("Gateway was not reached"))]);
    const rejected = await analyze.POST(request("analyze"));
    assert.equal(rejected.status, 429);
    assert.ok(Number(rejected.headers.get("retry-after")) > 0);
    assert.equal(providerCalls, 1);
  } finally {
    releaseProvider.resolve();
    await firstResponse;
  }
  assert.equal((await (await firstResponse).json()).source, "timeweb_gateway");
  assert.equal(providerCalls, 1);
});
