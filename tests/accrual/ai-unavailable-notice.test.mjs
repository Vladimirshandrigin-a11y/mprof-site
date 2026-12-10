import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import react from "react";
import jsxRuntime from "react/jsx-runtime";
import { NextResponse } from "next/server.js";

function load(file, imports, globals) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports, require: (name) => {
      assert.ok(Object.hasOwn(imports, name), "unexpected test dependency");
      return imports[name];
    },
    ...globals,
  });
  return exports;
}

function loadReleaseSwitch(value) {
  return load("../../app/ai-release.ts", {}, {
    process: { env: { NEXT_PUBLIC_MPROF_AI_ENABLED: value } },
  });
}

test("AI release switch requires explicit opt-in", () => {
  for (const value of [undefined, "", "0", "false", "True"]) {
    assert.equal(loadReleaseSwitch(value).AI_ANALYTICS_ENABLED, false);
  }
  assert.equal(loadReleaseSwitch("true").AI_ANALYTICS_ENABLED, true);
});

for (const route of ["analyze", "profit-advice"]) {
  test(`${route} rejects direct AI requests before auth, body or Gateway access`, async () => {
    const unexpected = () => assert.fail("disabled route attempted work");
    const { POST } = load(`../../app/api/ai/${route}/route.ts`, {
      "next/server": { NextResponse },
      "../../cloud/_lib/auth": { authenticateRequest: unexpected },
      "../../../ai-release": loadReleaseSwitch(undefined),
    }, {
      process: { env: { TIMEWEB_AI_GATEWAY_KEY: "synthetic-should-not-be-used" } },
      console: { info: unexpected, log: unexpected },
      fetch: unexpected,
    });
    const response = await POST({
      headers: new Headers({ Authorization: "Bearer synthetic" }),
      json: unexpected,
    });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await response.json(), { code: "ai_coming_soon", retryable: false });
  });
}

test("profit-advice distinguishes disabled Gateway before external fetch", async () => {
  let fetches = 0;
  const admin = {
    from: () => ({ select: () => ({ eq: () => ({
      single: async () => ({ data: { plan: "unlimited", premium_until: "2099-01-01" } }),
    }) }) }),
  };
  const { POST } = load("../../app/api/ai/profit-advice/route.ts", {
    "next/server": { NextResponse },
    "../../../ai-release": loadReleaseSwitch("true"),
    "../../cloud/_lib/auth": { authenticateRequest: async () => ({ ok: true, admin, userId: "fixture" }) },
  }, {
    process: { env: {} }, console: { info() {}, log() {} },
    fetch: async () => { fetches++; throw Error("external fetch disallowed"); },
  });
  const response = await POST({ json: async () => ({}) });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.errorCode, "gateway_disabled");
  assert.equal(body.retryable, false);
  assert.equal(fetches, 0);
});

function textOf(node) {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  return node?.props ? textOf(node.props.children) : "";
}

async function renderAfterResponse(http, data, hasPremium = true, enabled = true) {
  const state = [];
  let cursor = 0;
  let effect;
  let fetches = 0;
  let retryTimers = 0;
  let sessionReads = 0;
  const hooks = {
    ...react,
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (next) => { state[index] = next; }];
    },
    useEffect(next) { effect = next; },
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
  };
  const { AiAnalyticsV1 } = load("../../app/app/components/AiAnalyticsV1.tsx", {
    react: hooks,
    "react/jsx-runtime": jsxRuntime,
    "../../ai-release": loadReleaseSwitch(enabled ? "true" : undefined),
    "../lib/supabase-cloud": {
      supabase: { auth: { getSession: async () => {
        sessionReads++;
        return { data: { session: { access_token: "fixture" } } };
      } } },
    },
  }, {
    AbortController, setTimeout: () => { retryTimers++; return 1; }, clearTimeout() {},
    fetch: async () => {
      fetches++;
      return { status: http, ok: http === 200, json: async () => data };
    },
  });
  const props = { hasPremium, payloadSig: "{}", fulfillmentManual: "fbo" };
  AiAnalyticsV1(props);
  effect();
  await new Promise(setImmediate);
  cursor = 0;
  const card = AiAnalyticsV1(props);
  return { card, text: textOf(card), fetches, retryTimers, sessionReads };
}

test("disabled AI preserves the notice and offers no retry", async () => {
  const r = await renderAfterResponse(200, {
    source: "timeweb_gateway_error", errorCode: "gateway_disabled", retryable: false,
  });
  assert.match(r.text, /Ваши расчёты, история и подписка сохранены/);
  assert.doesNotMatch(r.text, /Повторить анализ/);
  assert.equal(r.fetches, 1);
  assert.equal(r.retryTimers, 0);
});

test("temporary provider error retains the existing retry, authorization does not", async () => {
  const timeout = await renderAfterResponse(200, {
    source: "timeweb_gateway_error", errorCode: "gateway_timeout", retryable: true,
  });
  assert.equal(timeout.retryTimers, 1);
  const denied = await renderAfterResponse(403, { code: "no_active_plan" });
  const free = await renderAfterResponse(403, null, false);
  for (const result of [denied, free]) {
    assert.match(result.text, /AI-аналитика на тарифе Безлимит/);
    assert.doesNotMatch(result.text, /Повторить анализ/);
    assert.equal(result.retryTimers, 0);
  }
  assert.equal(free.fetches, 0);
});

function hasControls(node) {
  if (Array.isArray(node)) return node.some(hasControls);
  if (!node?.props) return false;
  return ["a", "button", "input", "select", "textarea"].includes(node.type) ||
    hasControls(node.props.children);
}

test("coming-soon card performs no automatic work and has no interactive AI controls", async () => {
  for (const hasPremium of [false, true]) {
    const result = await renderAfterResponse(200, {}, hasPremium, false);
    assert.match(result.text, /Скоро/);
    assert.equal(result.fetches, 0);
    assert.equal(result.sessionReads, 0);
    assert.equal(result.retryTimers, 0);
    assert.equal(hasControls(result.card), false);
    assert.equal(/оплаченный доступ сохранены/.test(result.text), hasPremium);
  }
});
