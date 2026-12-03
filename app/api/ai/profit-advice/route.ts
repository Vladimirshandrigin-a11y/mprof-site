import { aiMarketplace, aiProductReferences } from "../_lib/product-references";
import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest } from "../../cloud/_lib/auth";
import { claimAiRequest, finishAiRequest } from "../_lib/request-guard";

// LLM-вызов требует Node-рантайма (серверный ключ, произвольные заголовки).
export const runtime = "nodejs";
// Никогда не кешируем — каждый расчёт анализируется заново.
export const dynamic = "force-dynamic";

// ============================================================================
// /api/ai/profit-advice — AI Аналитика v1 (чистая реализация).
//
// Только через Timeweb AI Gateway (OpenAI-совместимый /chat/completions),
// модель — GPT-5 mini (TIMEWEB_AI_MODEL). НЕТ api.openai.com, НЕТ OPENAI_API_KEY,
// НЕТ rule-based fallback: при любом сбое Gateway возвращаем честное состояние
// { source: "timeweb_gateway_error" }, фронт показывает «временно недоступно».
//
// БЕЗОПАСНОСТЬ:
//   • TIMEWEB_AI_GATEWAY_KEY — серверный секрет, без NEXT_PUBLIC, в логи не пишем.
//   • auth + активный тариф unlimited (449₽) проверяются ДО любого вызова Gateway.
//   • в модель уходят числовые агрегаты, проверенный контекст и временные
//     ссылки на товары. Соответствие названию и SKU хранится в запросе M-PROF.
// ============================================================================

// OpenAI-совместимый endpoint Timeweb AI Gateway (env Timeweb App Platform).
// Запасной адрес — на случай, если переменная ещё не проброшена.
const GATEWAY_URL =
  process.env.TIMEWEB_AI_GATEWAY_URL?.trim() ||
  "https://api.timeweb.ai/v1/chat/completions";
// GPT-5 mini через Timeweb (формат провайдера). Реальная модель задаётся env.
const MODEL = process.env.TIMEWEB_AI_MODEL?.trim() || "openai/gpt-5-mini";
// gpt-5-* — reasoning-модель: бюджет токенов уходит и на рассуждение, и на вывод.
// Маленький лимит → пустой content → ошибка. Даём запас; настраивается env.
const MAX_TOKENS = (() => {
  const n = Number(process.env.TIMEWEB_AI_MAX_TOKENS);
  return Number.isFinite(n) && n >= 500 ? Math.floor(n) : 4000;
})();
// Жёсткий потолок ожидания Gateway, чтобы запрос не висел вечно.
const GATEWAY_TIMEOUT_MS = 45_000;

// ---------- production-safe лог (без секретов) ----------
// Пишем только статусы, флаги, имя модели, длины и причины. НИКОГДА —
// ключ/токен, тело отчёта, текст ответа модели, PII.
function aiLog(
  event: string,
  fields?: Record<string, string | number | boolean | null>
): void {
  // eslint-disable-next-line no-console
  if (fields) console.log("[ai/profit-advice]", event, fields);
  // eslint-disable-next-line no-console
  else console.log("[ai/profit-advice]", event);
}

// ---------- проверка активного тарифа 449₽ unlimited (server-side) ----------
// Идентична entitlements.isUnlimitedActive: plan==='unlimited' И premium_until>now.
// Клиенту не верим — читаем из profiles через service-role admin.
async function checkUnlimitedPlan(
  auth: Extract<Awaited<ReturnType<typeof authenticateRequest>>, { ok: true }>
): Promise<boolean> {
  try {
    const { data, error } = await auth.admin
      .from("profiles")
      .select("plan, premium_until")
      .eq("id", auth.userId)
      .single();
    if (error || !data) return false;
    if (data.plan !== "unlimited") return false;
    if (!data.premium_until) return false;
    return Date.parse(data.premium_until as string) > Date.now();
  } catch {
    return false;
  }
}

// ---------- входные данные ----------

type ProductRow = { name?: string; sku?: string; profit?: number; margin?: number };

type AnalyzeInput = {
  revenue?: number;
  profit?: number;
  margin?: number;
  commission?: number;
  logistics?: number;
  /** Optional AI categories for historical realization + UPD calculations. */
  updServices?: number;
  updAgentFee?: number;
  ads?: number;
  storage?: number;
  cost?: number;
  tax?: number;
  other_expenses?: number;
  marketplace?: string;
  /** Схема доставки, определённая фронтом. Любое иное значение → "unknown". */
  fulfillmentMode?: string;
  productsWithoutCost?: number;
  products?: unknown[];
};

type SanitizedData = {
  revenue: number;
  profit: number;
  margin: number;
  commission: number;
  logistics: number;
  updServices: number;
  updAgentFee: number;
  ads: number;
  storage: number;
  cost: number;
  tax: number;
  other: number;
  marketplace: string;
  fulfillmentMode: FulfillmentMode;
  productsWithoutCost: number;
  products: ProductRow[];
};

// ---------- выходной контракт (aiDoc v1) ----------

type ProfitLeak = {
  title: string;
  why: string;
  action: string;
  expectedEffect: string;
};
type SkuInsight = { name: string; issue: string; action: string };
type ActionItem = { action: string; expectedEffect: string };

type AiDoc = {
  verdict: string;
  summary: string;
  profitLeaks: ProfitLeak[];
  skuInsights: SkuInsight[];
  actionPlan: ActionItem[];
};

// ---------- утилиты ----------

const num = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) ? v : 0;

const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

// ---------- схема доставки (fulfillment) ----------
// Значение приходит готовым с фронта (его ВРУЧНУЮ выбрал пользователь).
// Backend НИЧЕГО не вычисляет — только валидирует по фиксированному набору;
// любое странное/отсутствующее приводится к "unknown" (схема не навязывается).
type FulfillmentMode = "fbo" | "fbs" | "realfbs" | "mixed" | "unknown";
const FULFILLMENT_MODES: readonly FulfillmentMode[] = [
  "fbo",
  "fbs",
  "realfbs",
  "mixed",
  "unknown",
];
function coerceFulfillment(v: unknown): FulfillmentMode {
  return typeof v === "string" &&
    (FULFILLMENT_MODES as readonly string[]).includes(v)
    ? (v as FulfillmentMode)
    : "unknown";
}

/** Снимаем markdown-обёртку ```json … ``` / ``` … ```, если она есть. */
function stripCodeFences(s: string): string {
  const m = s.trim().match(/^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/);
  return (m ? m[1] : s).trim();
}

/** Принимаем ТОЛЬКО нужные бизнес-метрики; ничего лишнего в модель не уходит. */
function sanitize(input: AnalyzeInput): SanitizedData {
  // Optional portions of the original saved-column aggregates, not additional
  // expenses. Partition after the existing whole-ruble rounding so the model's
  // category total stays identical, including fractional and signed amounts.
  const updServices = Math.round(num(input.updServices));
  const updAgentFee = Math.round(num(input.updAgentFee));
  const products: ProductRow[] = Array.isArray(input.products)
    ? input.products
        .slice(0, 12)
        .map((p): ProductRow | null => {
          if (!p || typeof p !== "object") return null;
          const o = p as Record<string, unknown>;
          const row: ProductRow = {
            name: str(o.name, 80) || undefined,
            sku: str(o.sku, 40) || undefined,
            profit:
              typeof o.profit === "number" && Number.isFinite(o.profit)
                ? Math.round(o.profit)
                : undefined,
            margin:
              typeof o.margin === "number" && Number.isFinite(o.margin)
                ? Math.round(o.margin * 10) / 10
                : undefined,
          };
          return row.name || row.sku ? row : null;
        })
        .filter((p): p is ProductRow => p !== null)
    : [];

  return {
    revenue: Math.round(num(input.revenue)),
    profit: Math.round(num(input.profit)),
    margin: Math.round(num(input.margin) * 10) / 10,
    commission: Math.round(num(input.commission)) - updServices,
    logistics: Math.round(num(input.logistics)) - updAgentFee,
    updServices,
    updAgentFee,
    ads: Math.round(num(input.ads)),
    storage: Math.round(num(input.storage)),
    cost: Math.round(num(input.cost)),
    tax: Math.round(num(input.tax)),
    other: Math.round(num(input.other_expenses)),
    marketplace: aiMarketplace(input.marketplace),
    fulfillmentMode: coerceFulfillment(input.fulfillmentMode),
    productsWithoutCost: Math.round(num(input.productsWithoutCost)),
    products,
  };
}

// ---------- промпт ----------

function buildPrompt(d: SanitizedData) {
  const productRefs = aiProductReferences(d.products);
  const hasUpd = d.updServices !== 0 || d.updAgentFee !== 0;

  const system = [
    "Помоги продавцу расставить приоритеты проверки расходов и товаров.",
    "Опирайся на переданный расчёт. Выбери до пяти текущих положительных статей расходов и до двенадцати товаров, которые нужно проверить первыми.",
    "Учитывай величину расходов и статус товара. Убыточные товары приоритетны. Для unknown не делай вывод о прибыльности.",
    "Возвращай только ключи из объекта расходы и временные метки ref из списка товары.",
    "Не добавляй текст, суммы, проценты, сценарии экономии, прогнозы или обещания. Пользователь не задал допущений для сценарного расчёта.",
    'Ответ должен быть одним объектом JSON: {"expensePriorities":["ключ статьи"],"productPriorities":["ref товара"]}. Если применимых статей или товаров нет, верни пустой массив.',
  ].join("\n");

  const metrics = {
    площадка: d.marketplace,
    схемаДоставки: d.fulfillmentMode,
    выручка: d.revenue,
    чистаяПрибыль: d.profit,
    маржаПроцент: d.margin,
    расходы: {
      себестоимость: { сумма: d.cost },
      комиссииМаркетплейса: { сумма: d.commission },
      логистика: { сумма: d.logistics },
      ...(hasUpd ? {
        расходыOzonПоУПД: { сумма: d.updServices },
        агентскоеВознаграждениеПоУПД: { сумма: d.updAgentFee },
      } : {}),
      реклама: { сумма: d.ads },
      хранение: { сумма: d.storage },
      налог: { сумма: d.tax },
      прочее: { сумма: d.other },
    },
    товаровБезСебестоимости: d.productsWithoutCost,
    товары: productRefs.externalRows,
  };

  const user = JSON.stringify(metrics);

  return { system, user, productRefs, expenses: metrics.расходы };
}

// ---------- валидация ответа модели ----------

const expenseGuidance = {
  себестоимость: ["Себестоимость", "Сверьте закупочные цены в каталоге со счетами поставщиков по товарам с наибольшими продажами."],
  комиссииМаркетплейса: ["Комиссии маркетплейса", "Сравните удержания по заказам с тарифами товарных категорий."],
  логистика: ["Логистика", "Сверьте начисления за доставку и возвраты по заказам."],
  расходыOzonПоУПД: ["Расходы Ozon по УПД", "Сверьте статью с УПД. Используйте расшифровку услуг, если она доступна."],
  агентскоеВознаграждениеПоУПД: ["Агентское вознаграждение по УПД", "Сверьте начисление с агентским отчётом и отдельной строкой УПД."],
  реклама: ["Реклама", "Сопоставьте расходы кампаний с продажами и маржой тех же товаров."],
  хранение: ["Хранение", "Проверьте начисления за хранение и список залежавшихся товаров."],
  налог: ["Налог", "Сверьте налоговую базу и учтённые начисления с расчётными документами."],
  прочее: ["Прочие расходы", "Разнесите прочие расходы по операциям и проверьте повторы."],
} as const;

const logisticsGuidance: Partial<Record<FulfillmentMode, string>> = {
  fbo: "Сверьте поставки, складские начисления и доставку по заказам.",
  fbs: "Проверьте габариты упаковки и начисления за передачу заказов в сортировку.",
  realfbs: "Сверьте стоимость собственной доставки и расходы на возвраты.",
  mixed: "Сверьте расходы отдельно по каждой схеме доставки.",
};

const productGuidance = {
  loss: ["Товар убыточный по текущему расчёту.", "Сверьте его цену, себестоимость, комиссии и логистику по заказам."],
  low_margin: ["У товара низкая маржа по текущему расчёту.", "Проверьте цену, себестоимость и расходы по заказам."],
  unknown: ["Прибыльность товара не определена.", "Добавьте недостающую себестоимость и сверенные расходы по товару."],
  other: ["Отдельный признак убыточности или низкой маржи не установлен.", "Сверьте товарные расходы и цену перед изменением условий продаж."],
} as const;

const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const amountText = (value: number) => money.format(value) + " ₽";

function selectKnown<T>(priorities: unknown[], facts: Map<string, T>, limit: number): T[] {
  const selected: T[] = [];
  for (const id of new Set(priorities)) {
    if (typeof id !== "string") continue;
    const fact = facts.get(id);
    if (fact !== undefined) selected.push(fact);
    if (selected.length === limit) break;
  }
  return selected.length > 0 ? selected : [...facts.values()].slice(0, limit);
}

/** Model output is a selection of known facts. No model-authored prose is rendered. */
function groundAdvice(raw: unknown, data: SanitizedData, prompt: ReturnType<typeof buildPrompt>): AiDoc | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { expensePriorities, productPriorities } = raw as Record<string, unknown>;
  if (!Array.isArray(expensePriorities) || !Array.isArray(productPriorities)) return null;

  const expenses = new Map<string, ProfitLeak>();
  const entries = Object.entries(prompt.expenses).sort((a, b) => b[1].сумма - a[1].сумма);
  for (const [id, { сумма }] of entries) {
    if (сумма <= 0) continue;
    const [title, guidance] = expenseGuidance[id as keyof typeof expenseGuidance];
    const share = data.revenue > 0 ? сумма / data.revenue * 100 : null;
    const shareText = share !== null && Number.isFinite(share) ? ` (${money.format(share)}% выручки)` : "";
    const action = id === "логистика" ? logisticsGuidance[data.fulfillmentMode] ?? guidance : guidance;
    expenses.set(id, {
      title,
      why: `За текущий расчёт учтено ${amountText(сумма)}${shareText}.`,
      action,
      expectedEffect: "Уточнить состав и корректность начислений.",
    });
  }

  const products = new Map<string, SkuInsight>();
  // The default order puts confirmed losses first if the model supplies no valid refs.
  const refs = [...prompt.productRefs.externalRows].sort((a, b) => Number(b.status === "loss") - Number(a.status === "loss"));
  for (const { ref, status } of refs) {
    const product = prompt.productRefs.get(ref);
    if (!product) continue;
    const [issue, action] = productGuidance[status as keyof typeof productGuidance];
    products.set(ref, { name: product.name || product.sku || "Товар без названия", issue, action });
  }

  const profitLeaks = selectKnown(expensePriorities, expenses, 5);
  const skuInsights = selectKnown(productPriorities, products, 12);
  const actionPlan = profitLeaks.map(({ action, expectedEffect }) => ({ action, expectedEffect }));
  if (actionPlan.length === 0) {
    actionPlan.push({
      action: "Сверьте выручку и состав расходов с отчётом маркетплейса за этот период.",
      expectedEffect: "Проверить полноту исходных данных расчёта.",
    });
  }
  const verdict = data.profit < 0 ? "За этот период получен убыток." :
    data.profit > 0 ? "За этот период получена прибыль." : "За этот период чистый результат равен нулю.";
  const summary = `Выручка ${amountText(data.revenue)}, чистый результат ${amountText(data.profit)}, маржа ${money.format(data.margin)}%.`;

  return { verdict, summary, profitLeaks, skuInsights, actionPlan };
}

const noStore = { "Cache-Control": "no-store" } as const;

// Безопасные коды ошибок Gateway, которые отдаём фронту (без секретов/деталей).
type GatewayErrorCode =
  | "gateway_timeout"
  | "gateway_rate_limited"
  | "gateway_http_5xx"
  | "gateway_invalid_json"
  | "gateway_empty_response"
  | "gateway_unavailable";

// Keep retryable=false for older clients that would otherwise send a second request.
function gatewayError(
  errorCode: GatewayErrorCode,
  reason: string
): NextResponse {
  aiLog("final source", {
    source: "timeweb_gateway_error",
    errorCode,
    reason,
  });
  return NextResponse.json(
    {
      source: "timeweb_gateway_error",
      errorCode,
      retryable: false,
      message: "AI temporarily unavailable",
    },
    { status: 200, headers: noStore }
  );
}

type AttemptResult =
  | { ok: true; aiDoc: AiDoc }
  | { ok: false; errorCode: GatewayErrorCode; reason: string };

/** Один вызов Timeweb AI Gateway + разбор/валидация ответа модели. */
async function attemptGateway(
  key: string,
  data: SanitizedData
): Promise<AttemptResult> {
  const prompt = buildPrompt(data);
  const { system, user } = prompt;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GATEWAY_TIMEOUT_MS);

  let upstream: Response;
  let rawText: string;
  try {
    upstream = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        // gpt-5-* — reasoning: temperature дефолтная (не задаём),
        // лимит вывода — через max_completion_tokens (max_tokens модель отвергает).
        max_completion_tokens: MAX_TOKENS,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      redirect: "error",
      signal: controller.signal,
    });
    rawText = await upstream.text();
  } catch (e) {
    const isTimeout = e instanceof Error && e.name === "AbortError";
    aiLog("gateway unreachable", { timeout: isTimeout });
    return isTimeout
      ? { ok: false, errorCode: "gateway_timeout", reason: "gateway_timeout" }
      : { ok: false, errorCode: "gateway_unavailable", reason: "gateway_unreachable" };
  } finally {
    clearTimeout(timer);
  }
  aiLog("gateway response", {
    status: upstream.status,
    ok: upstream.ok,
    model: MODEL,
    bodyLength: rawText.length,
  });

  if (!upstream.ok) {
    aiLog("gateway error", { status: upstream.status });
    const s = upstream.status;
    if (s === 429)
      return { ok: false, errorCode: "gateway_rate_limited", reason: "gateway_http_429" };
    if (s === 500 || s === 502 || s === 503 || s === 504)
      return { ok: false, errorCode: "gateway_http_5xx", reason: `gateway_http_${s}` };
    return { ok: false, errorCode: "gateway_unavailable", reason: `gateway_http_${s}` };
  }

  // Разбор конверта ответа Gateway.
  let content = "";
  let lengthLimitReached = false;
  try {
    const envelope = JSON.parse(rawText) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
    };
    content = envelope?.choices?.[0]?.message?.content ?? "";
    lengthLimitReached = envelope?.choices?.[0]?.finish_reason === "length";
  } catch {
    return { ok: false, errorCode: "gateway_invalid_json", reason: "envelope_parse_failed" };
  }
  aiLog("gateway content", { contentLength: content.length, lengthLimitReached });
  if (!content.trim())
    return { ok: false, errorCode: "gateway_empty_response", reason: "empty_content" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripCodeFences(content));
  } catch {
    return { ok: false, errorCode: "gateway_invalid_json", reason: "invalid_json" };
  }

  const aiDoc = groundAdvice(parsed, data, prompt);
  if (!aiDoc)
    return { ok: false, errorCode: "gateway_invalid_json", reason: "invalid_content" };

  return { ok: true, aiDoc };
}

// ---------- handler ----------

export async function POST(req: NextRequest) {
  aiLog("ai route called");

  // 1) Аутентификация (нет сессии → 401).
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    aiLog("final source", { source: "none", reason: "unauthorized_401" });
    return auth.response;
  }

  // 2) Активный тариф 449₽ unlimited (нет → 403). Gateway не дёргаем.
  const isUnlimited = await checkUnlimitedPlan(auth);
  aiLog("user premium", { premium: isUnlimited });
  if (!isUnlimited) {
    aiLog("final source", { source: "none", reason: "no_active_plan_403" });
    return NextResponse.json(
      { error: "AI-аналитика доступна на тарифе Безлимит", code: "no_active_plan" },
      { status: 403, headers: noStore }
    );
  }

  // 3) Тело запроса (битое → 400).
  let input: AnalyzeInput;
  try {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected object");
    input = body as AnalyzeInput;
  } catch {
    aiLog("final source", { source: "none", reason: "bad_request_body_400" });
    return NextResponse.json(
      { error: "Некорректное тело запроса", code: "bad_request" },
      { status: 400, headers: noStore }
    );
  }
  const data = sanitize(input);

  // 4) Ключ Gateway. Отсутствует/битый формат → честная ошибка (без fallback).
  const rawKey = process.env.TIMEWEB_AI_GATEWAY_KEY ?? "";
  const key = rawKey.trim();
  aiLog("gateway config", {
    gatewayUrlEnvSet: !!process.env.TIMEWEB_AI_GATEWAY_URL,
    modelEnvSet: !!process.env.TIMEWEB_AI_MODEL,
    model: MODEL,
    hasKey: !!key,
    maxTokens: MAX_TOKENS,
  });
  if (!key) return gatewayError("gateway_unavailable", "missing_api_key");
  if (/[=\s]/.test(key))
    return gatewayError("gateway_unavailable", "invalid_key_format");

  const admission = await claimAiRequest(auth, "profit-advice", MODEL, data);
  if (!admission.ok) return admission.response;

  const result = await attemptGateway(key, data);
  if (!result.ok) {
    return gatewayError(result.errorCode, result.reason);
  }

  await finishAiRequest(auth, admission.token);
  aiLog("final source", { source: "timeweb_gateway", reason: "aiDoc" });
  return NextResponse.json(
    { source: "timeweb_gateway", model: MODEL, aiDoc: result.aiDoc },
    { status: 200, headers: noStore }
  );
}
