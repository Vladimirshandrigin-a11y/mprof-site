import {
  expenseBands, expenseGuidance, financialBands, priorityResponse,
  productGuidance, readPriorities, selectKnown,
} from "../_lib/financial-priorities";
import { aiMarketplace, aiProductReferences } from "../_lib/product-references";
import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest } from "../../cloud/_lib/auth";
import { claimAiRequest, finishAiRequest } from "../_lib/request-guard";

// LLM-вызов требует Node-рантайма (серверный ключ, произвольные заголовки).
export const runtime = "nodejs";
// Никогда не кешируем — каждый расчёт анализируется заново.
export const dynamic = "force-dynamic";

// ============================================================================
// /api/ai/analyze — реальная AI-аналитика расчёта через Timeweb AI Gateway
// (OpenAI-совместимый API; НЕ чат-бот, НЕ AI Agent — прямой вызов /chat/completions).
//
// БЕЗОПАСНОСТЬ:
//   • TIMEWEB_AI_GATEWAY_KEY — серверный секрет, без NEXT_PUBLIC.
//   • auth + план проверяются ДО любого вызова Gateway — токены не тратятся
//     на free/single пользователей.
//   • в модель уходят числовые агрегаты, проверенный контекст и временные
//     ссылки на товары. Соответствие названию и SKU хранится в запросе M-PROF.
//   • любой сбой Gateway → rule-based fallback с source:"fallback";
//     сайт не падает.
// ============================================================================

// OpenAI-совместимый endpoint Timeweb AI Gateway. Берём из env Timeweb App
// Platform (process.env.TIMEWEB_AI_GATEWAY_URL); запасной адрес — на случай,
// если переменная ещё не проброшена, чтобы поведение не ломалось.
const GATEWAY_URL =
  process.env.TIMEWEB_AI_GATEWAY_URL?.trim() ||
  "https://api.timeweb.ai/v1/chat/completions";
const MODEL = process.env.TIMEWEB_AI_MODEL?.trim() || "openai/gpt-5-mini";
// gpt-5-* — reasoning-модели: бюджет токенов уходит и на рассуждение, и на вывод.
// При маленьком лимите модель «думает», упирается в потолок и возвращает пустой
// content → невалидный JSON → fallback. Поэтому даём запас; настраивается env.
const MAX_TOKENS = (() => {
  const n = Number(process.env.TIMEWEB_AI_MAX_TOKENS);
  return Number.isFinite(n) && n >= 500 ? Math.floor(n) : 4000;
})();

// ---------- входные типы ----------

type ProductRow = {
  name?: string;
  sku?: string;
  profit?: number;
  margin?: number;
};

type AnalyzeInput = {
  revenue?: number;
  profit?: number;
  margin?: number;
  commission?: number;
  logistics?: number;
  ads?: number;
  storage?: number;
  cost?: number;
  tax?: number;
  other_expenses?: number;
  // расширенные поля из NetProfitBreakdown
  loyaltyPayouts?: number;
  updServicesTotal?: number;
  updCommissionTotal?: number;
  packaging?: number;
  delivery?: number;
  salary?: number;
  netProfit?: number;
  productsWithoutCost?: number;
  marketplace?: string;
  mode?: string;
  products?: unknown[];
  // Недавние расчёты в порядке от нового к старому.
  recentCalcs?: unknown[];
};

// ---------- выходной тип (новый формат) ----------

type KeyInsight = {
  title: string;
  description: string;
  severity: "low" | "medium" | "high";
};

type ProfitLeak = {
  area: string;
  amount: number | null;
  comment: string;
};

type ProductRisk = {
  name: string;
  sku?: string;
  reason: string;
  action: string;
};

type RecommendedAction = {
  priority: number;
  action: string;
  why: string;
  expectedEffect: string;
};

export type FallbackReason =
  | "missing_api_key"
  | "invalid_key_format"
  | "openai_error"
  | "invalid_json"
  | "timeout"
  | "unknown";

export type AiDebugInfo = {
  hasGatewayKey: boolean;
  hasGatewayModel: boolean;
  gatewayModel: string;
  runtime: "server";
  // Заполняется при ошибке Gateway (upstream.ok === false)
  gatewayStatus?: number | null;
  gatewayErrorMessage?: string | null;
};

// ---------- новый структурированный формат «книжки» ----------
// Модель возвращает готовые страницы: заголовок, тип, строки-выводы, метрики
// (для шкал), действия и риски. Числа остаются детерминированными (считаем
// локально), AI отвечает за текстовый разбор — никаких выдуманных сумм.
export type ProfitStatus = "good" | "warning" | "bad";

export type AiPageType =
  | "summary"
  | "expense_structure"
  | "profit_leaks"
  | "sku"
  | "actions"
  | "risks"
  | "plan";

export type AiMetric = {
  label: string;
  value: string; // готовая строка для показа, напр. "98 180 ₽"
  share: number | null; // доля в % от выручки (ширина шкалы) или null
  tone: "good" | "warning" | "bad" | "neutral";
};

export type AiBookPageDoc = {
  title: string;
  type: AiPageType;
  lines: string[]; // 4–6 коротких смысловых строк
  metrics: AiMetric[]; // опц. (для «структуры расходов»)
  actions: string[]; // опц.: проблема → почему → что сделать
  risks: string[]; // опц.: строки рисков
};

export type AiAnalysisDoc = {
  summary: {
    mainConclusion: string;
    profitStatus: ProfitStatus;
    mainProblem: string;
    mainAction: string;
  };
  pages: AiBookPageDoc[];
};

// ---------- готовые данные 7 страниц AI Аналитики (контракт с фронтом) ----------
// Клиентская книжка собирается из фактов расчёта по выбранным моделью приоритетам.
export type AiRiskLevel = "low" | "medium" | "high";

export type AiDoc = {
  diagnosis: {
    mainConclusion: string;
    mainRisk: string;
    profitSafety: string;
  };
  moneyBreakdown: {
    label: string;
    amount: number;
    percent: number | null;
    comment: string;
  }[];
  profitLeaks: {
    title: string;
    amount: number;
    whyItMatters: string;
    action: string;
    expectedEffect: string;
  }[];
  skuAudit: {
    sku: string;
    name: string;
    problem: string;
    profit: number | null;
    margin: number | null;
    action: string;
  }[];
  risks: {
    level: AiRiskLevel;
    title: string;
    reason: string;
    action: string;
  }[];
  sevenDayPlan: {
    day: number;
    task: string;
    expectedResult: string;
  }[];
  finalActions: {
    title: string;
    action: string;
    expectedEffect: string;
  }[];
};

export type AiResult = {
  source: "timeweb_gateway" | "fallback";
  fallbackReason?: FallbackReason;
  /** Диагностика: только в source=fallback, НЕ раскрывает секреты. */
  debug?: AiDebugInfo;
  summary: string;
  healthScore: number;
  mainProblem: string;
  keyInsights: KeyInsight[];
  profitLeaks: ProfitLeak[];
  productRisks: ProductRisk[];
  recommendedActions: RecommendedAction[];
  missingData: string[];
  /** Прежний структурированный разбор книжки (legacy-формат summary+pages). */
  analysis?: AiAnalysisDoc;
  /** Готовые данные 7 страниц от модели (заполнены ТОЛЬКО при source=timeweb_gateway). */
  aiDoc?: AiDoc;
};

// ---------- хелперы ----------

const isFinNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

const num = (v: unknown): number => (isFinNum(v) ? v : 0);

const clamp = (min: number, max: number, v: number) =>
  Math.max(min, Math.min(max, v));

function fmtRub(n: number): string {
  return Math.round(n).toLocaleString("ru-RU") + " ₽";
}

/** Только ожидаемые числа + 2 enum-строки + топ-15 товаров (имя + числа). */
function sanitizeInput(p: AnalyzeInput) {
  const products: ProductRow[] = [];
  if (Array.isArray(p.products)) {
    for (const item of p.products.slice(0, 15)) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      products.push({
        name: typeof o.name === "string" ? o.name.trim().slice(0, 80) : undefined,
        sku: typeof o.sku === "string" ? o.sku.trim().slice(0, 40) : undefined,
        profit: isFinNum(o.profit) ? o.profit : undefined,
        margin: isFinNum(o.margin) ? o.margin : undefined,
      });
    }
  }
  const recentCalcs = (Array.isArray(p.recentCalcs) ? p.recentCalcs.slice(0, 2) : [])
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const row = item as Record<string, unknown>;
      return {
        revenue: isFinNum(row.revenue) ? row.revenue : null,
        profit: isFinNum(row.profit) ? row.profit : null,
        margin: isFinNum(row.margin) ? row.margin : null,
        marketplace: aiMarketplace(row.marketplace),
      };
    });
  return {
    revenue: num(p.revenue),
    profit: num(p.profit),
    margin: num(p.margin),
    hasRevenue: isFinNum(p.revenue),
    hasProfit: isFinNum(p.profit),
    hasMargin: isFinNum(p.margin),
    commission: num(p.commission),
    logistics: num(p.logistics),
    ads: num(p.ads),
    storage: num(p.storage),
    cost: num(p.cost),
    tax: num(p.tax),
    other_expenses: num(p.other_expenses),
    loyaltyPayouts: num(p.loyaltyPayouts),
    updServicesTotal: num(p.updServicesTotal),
    updCommissionTotal: num(p.updCommissionTotal),
    packaging: num(p.packaging),
    delivery: num(p.delivery),
    salary: num(p.salary),
    netProfit: num(p.netProfit),
    productsWithoutCost: num(p.productsWithoutCost),
    marketplace: aiMarketplace(p.marketplace),
    mode:
      typeof p.mode === "string" && p.mode.trim()
        ? p.mode.trim().slice(0, 16)
        : "manual",
    products,
    recentCalcs,
  };
}

type SanitizedData = ReturnType<typeof sanitizeInput>;

// ---------- проверка плана (auth уже пройден) ----------

/** Проверяем: plan='unlimited' AND premium_until > now(). */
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
    return Date.parse(data.premium_until) > Date.now();
  } catch {
    return false;
  }
}

// ---------- rule-based fallback ----------

function buildFallback(
  d: SanitizedData,
  reason: FallbackReason = "unknown",
  debug?: AiDebugInfo
): AiResult {
  const r = d.revenue;
  const pct = (v: number) =>
    r > 0 ? Math.round((v / r) * 1000) / 10 : 0; // 1 знак после точки

  const commPct = pct(d.commission);
  const logPct = pct(d.logistics);
  const adsPct = pct(d.ads);
  const taxPct = pct(d.tax);
  const costPct = pct(d.cost);
  const margin = d.margin;

  // healthScore
  let healthScore = 50;
  if (margin > 25) healthScore = 82;
  else if (margin > 15) healthScore = 66;
  else if (margin > 8) healthScore = 50;
  else if (margin > 0) healthScore = 30;
  else healthScore = 12;
  if (adsPct > 20) healthScore -= 10;
  if (commPct > 25) healthScore -= 8;
  if (logPct > 20) healthScore -= 5;
  healthScore = Math.round(clamp(5, 95, healthScore));

  // наибольшая статья расходов
  const expenseList = [
    { area: "Комиссии" as const, amount: d.commission, pct: commPct, warnAt: 20 },
    { area: "Логистика" as const, amount: d.logistics, pct: logPct, warnAt: 15 },
    { area: "Реклама" as const, amount: d.ads, pct: adsPct, warnAt: 15 },
    { area: "Налог" as const, amount: d.tax, pct: taxPct, warnAt: 8 },
    { area: "Себестоимость" as const, amount: d.cost, pct: costPct, warnAt: 45 },
  ].filter((e) => e.amount > 0);

  const highExpenses = expenseList.filter((e) => e.pct > e.warnAt);

  let mainProblem: string;
  if (margin <= 0) {
    mainProblem =
      "Проверьте чистый результат и состав расходов";
  } else if (highExpenses.length > 0) {
    mainProblem = `Высокая доля ${highExpenses[0].area.toLowerCase()} (${highExpenses[0].pct}% от выручки) снижает чистую прибыль`;
  } else {
    mainProblem =
      "Финансовые показатели в норме, есть точки для оптимизации";
  }

  const summary =
    r > 0
      ? `Маржа ${margin.toFixed(1)}%, чистая прибыль ${fmtRub(d.profit)} при выручке ${fmtRub(r)}. ${mainProblem}.`
      : "Недостаточно данных для формирования вывода.";

  // keyInsights — минимум 3, всегда с конкретными цифрами
  const keyInsights: KeyInsight[] = [];

  // 1. Маржа (всегда)
  if (margin <= 0) {
    keyInsights.push({
      title: d.hasProfit && d.profit < 0 ? "Убыток по расчёту" : "Проверка чистого результата",
      description: `Чистый результат по расчёту: ${fmtRub(d.profit)}. Сверьте состав расходов.`,
      severity: "high",
    });
  } else if (margin <= 8) {
    keyInsights.push({
      title: "Критически низкая маржа",
      description: `Маржа ${margin.toFixed(1)}% — минимальный запас прочности. Проверьте влияние комиссии и логистики на результат.`,
      severity: "high",
    });
  } else if (margin <= 15) {
    keyInsights.push({
      title: "Маржа ниже среднего",
      description: `Маржа ${margin.toFixed(1)}% по текущему расчёту. Чистая прибыль ${fmtRub(d.profit)}.`,
      severity: "medium",
    });
  } else {
    keyInsights.push({
      title: "Хорошая маржа",
      description: `Маржа ${margin.toFixed(1)}% по текущему расчёту. Чистая прибыль ${fmtRub(d.profit)} при выручке ${fmtRub(r)}.`,
      severity: "low",
    });
  }

  // 2. Реклама
  if (adsPct > 15) {
    keyInsights.push({
      title: "Высокие расходы на рекламу",
      description: `Реклама ${fmtRub(d.ads)} — это ${adsPct}% выручки. Проверьте расходы и продажи кампаний.`,
      severity: adsPct > 20 ? "high" : "medium",
    });
  } else if (d.ads > 0) {
    keyInsights.push({
      title: "Реклама в норме",
      description: `Расходы на рекламу ${fmtRub(d.ads)} (${adsPct}%).`,
      severity: "low",
    });
  }

  // 3. Комиссия
  if (commPct > 22) {
    keyInsights.push({
      title: "Высокая комиссия маркетплейса",
      description: `Комиссия ${fmtRub(d.commission)} (${commPct}% выручки). Проверьте, правильно ли выбрана категория товара.`,
      severity: "medium",
    });
  } else if (d.commission > 0 && keyInsights.length < 3) {
    keyInsights.push({
      title: "Комиссия маркетплейса",
      description: `Комиссия составила ${fmtRub(d.commission)} — ${commPct}% от выручки. Это основная статья расходов.`,
      severity: commPct > 18 ? "medium" : "low",
    });
  }

  // 4. Логистика
  if (logPct > 18) {
    keyInsights.push({
      title: "Высокая логистика",
      description: `Логистика ${fmtRub(d.logistics)} (${logPct}%) — проверьте детализацию доставки и возвратов.`,
      severity: "medium",
    });
  } else if (d.logistics > 0 && keyInsights.length < 3) {
    keyInsights.push({
      title: "Логистика",
      description: `Расходы на логистику: ${fmtRub(d.logistics)} (${logPct}% выручки).`,
      severity: logPct > 12 ? "medium" : "low",
    });
  }

  // 5. УПД-услуги Ozon
  if (d.updServicesTotal > 0 && d.updServicesTotal > d.commission * 0.3) {
    keyInsights.push({
      title: "Значительные услуги по УПД",
      description: `Услуги Ozon по УПД: ${fmtRub(d.updServicesTotal)} — проверьте состав и корректность списаний.`,
      severity: "medium",
    });
  }

  // Гарантируем минимум 3 инсайта: добавляем универсальный, если мало
  if (keyInsights.length < 3 && r > 0) {
    keyInsights.push({
      title: "Структура расходов",
      description: `Из ${fmtRub(r)} выручки: комиссия ${fmtRub(d.commission)}, логистика ${fmtRub(d.logistics)}, реклама ${fmtRub(d.ads)}.`,
      severity: "low",
    });
  }
  if (keyInsights.length < 3 && d.productsWithoutCost > 0) {
    keyInsights.push({
      title: "Неполные данные о себестоимости",
      description: `${d.productsWithoutCost} товаров без себестоимости — реальная прибыль может быть ниже расчётной.`,
      severity: "medium",
    });
  }

  // profitLeaks
  const profitLeaks: ProfitLeak[] = expenseList.map((e) => ({
    area: e.area,
    amount: Math.round(e.amount),
    comment: `${e.pct}% от выручки${e.pct > e.warnAt ? " — проверьте детализацию" : ""}`,
  }));
  if (d.updServicesTotal > 0) {
    profitLeaks.push({
      area: "УПД",
      amount: Math.round(d.updServicesTotal),
      comment: "Услуги Ozon по УПД-отчёту",
    });
  }

  // productRisks из переданных данных
  const productRisks: ProductRisk[] = (d.products ?? [])
    .filter((p) => isFinNum(p.profit) && (p.profit as number) < 0)
    .slice(0, 5)
    .map((p) => ({
      name: p.name ?? "Товар без названия",
      sku: p.sku,
      reason: `Убыток ${fmtRub(p.profit ?? 0)}`,
      action: "Проверьте ценообразование и себестоимость",
    }));

  if (d.productsWithoutCost > 0) {
    productRisks.push({
      name: `${d.productsWithoutCost} товаров без себестоимости`,
      reason: "Прибыль рассчитана без учёта себестоимости",
      action: "Добавьте себестоимость в справочник товаров",
    });
  }

  // recommendedActions — всегда 3-5 конкретных пунктов
  const recommendedActions: RecommendedAction[] = [];
  let p = 1;

  // Реклама
  if (adsPct > 15) {
    recommendedActions.push({
      priority: p++,
      action: "Снизить расходы на рекламу",
      why: `Реклама ${fmtRub(d.ads)} — это ${adsPct}% выручки`,
      expectedEffect: `Проверка фактических затрат по кампаниям`,
    });
  } else if (d.ads > 0 && adsPct < 5) {
    recommendedActions.push({
      priority: p++,
      action: "Рассмотреть увеличение рекламного бюджета",
      why: `Реклама ${adsPct}% — возможно, низкая видимость товаров на площадке`,
      expectedEffect: "Получить данные о продажах и расходах по кампаниям",
    });
  }

  // Маржа / цена
  if (d.hasProfit && d.profit < 0) {
    recommendedActions.push({
      priority: p++,
      action: "Срочно пересмотреть ценообразование",
      why: `Расчёт убыточен: ${fmtRub(d.profit)}. сверьте результат по каждому товару`,
      expectedEffect: "Проверить вклад цены и себестоимости в результат",
    });
  } else if (d.hasMargin && margin < 10) {
    recommendedActions.push({
      priority: p++,
      action: "Пересмотреть цену или пересчитать себестоимость",
      why: `Маржа ${margin.toFixed(1)}% — критически низкий запас. сверьте статьи расходов`,
      expectedEffect: `Проверить, какие расходы снижают маржу`,
    });
  }

  // Комиссия
  if (commPct > 22) {
    recommendedActions.push({
      priority: p++,
      action: "Проверить категорию размещения товара",
      why: `Комиссия ${fmtRub(d.commission)} (${commPct}%) — выглядит высокой для данной категории`,
      expectedEffect: "Сверить начисленную комиссию с условиями площадки",
    });
  }

  // Себестоимость
  if (d.productsWithoutCost > 0) {
    recommendedActions.push({
      priority: p++,
      action: "Заполнить себестоимость для всех товаров",
      why: `${d.productsWithoutCost} товаров считаются без себестоимости — прибыль завышена`,
      expectedEffect: "Точный расчёт чистой прибыли по каждой позиции после заполнения справочника",
    });
  }

  // Логистика
  if (logPct > 18) {
    recommendedActions.push({
      priority: p++,
      action: "Проверить причины высокой логистики",
      why: `Логистика ${fmtRub(d.logistics)} (${logPct}%) — проверьте детализацию. Возможны возвраты или нерациональная упаковка`,
      expectedEffect: "Уточнить состав логистических затрат",
    });
  }

  // Убыточные товары
  const lossProducts = (d.products ?? []).filter(
    (pr) => isFinNum(pr.profit) && (pr.profit as number) < 0
  );
  if (lossProducts.length > 0) {
    recommendedActions.push({
      priority: p++,
      action: `Разобраться с убыточными товарами (${lossProducts.length} шт.)`,
      why: `${lossProducts.length} товаров приносят убыток — они тянут общую прибыль вниз`,
      expectedEffect: "Оценить цену и состав расходов по каждой позиции",
    });
  }

  // Гарантируем минимум 3 рекомендации — добавляем универсальные
  if (recommendedActions.length < 3) {
    if (!d.cost) {
      recommendedActions.push({
        priority: p++,
        action: "Внести себестоимость товаров в систему",
        why: "Без себестоимости расчёт показывает валовую прибыль, а не чистую",
        expectedEffect: "Полная картина рентабельности каждой позиции",
      });
    }
    if (recommendedActions.length < 3) {
      recommendedActions.push({
        priority: p++,
        action: "Провести ABC-анализ товарного портфеля",
        why: "Определить вклад товаров в прибыль по отчёту",
        expectedEffect: "Уточнить вклад товаров в итоговый результат",
      });
    }
    if (recommendedActions.length < 3 && r > 0) {
      recommendedActions.push({
        priority: p++,
        action: "Сравнить показатели с прошлым периодом",
        why: "Динамика маржи и выручки покажет тренд — рост или падение",
        expectedEffect: "Своевременное выявление ухудшения позволит принять меры раньше",
      });
    }
  }

  // missingData
  const missingData: string[] = [];
  if (!d.cost) missingData.push("Себестоимость товаров");
  if (!d.updServicesTotal && !d.updCommissionTotal)
    missingData.push("Данные УПД-отчёта (для детального анализа услуг Ozon)");
  if (!d.products || d.products.length === 0)
    missingData.push("Детализация по товарам (для выявления убыточных позиций)");

  return {
    source: "fallback" as const,
    fallbackReason: reason,
    debug,
    summary,
    healthScore,
    mainProblem,
    keyInsights: keyInsights.slice(0, 5),
    profitLeaks,
    productRisks,
    recommendedActions: recommendedActions.slice(0, 5),
    missingData,
  };
}

const AI_DEV = process.env.NODE_ENV !== "production";
function devLog(msg: string, extra?: unknown): void {
  if (!AI_DEV) return;
  // eslint-disable-next-line no-console
  if (extra !== undefined) console.log("[ai/analyze][dev] " + msg, extra);
  // eslint-disable-next-line no-console
  else console.log("[ai/analyze][dev] " + msg);
}
function devWarn(msg: string, extra?: unknown): void {
  if (!AI_DEV) return;
  // eslint-disable-next-line no-console
  if (extra !== undefined) console.warn("[ai/analyze][dev] " + msg, extra);
  // eslint-disable-next-line no-console
  else console.warn("[ai/analyze][dev] " + msg);
}
function devError(msg: string, extra?: unknown): void {
  if (!AI_DEV) return;
  // eslint-disable-next-line no-console
  if (extra !== undefined) console.error("[ai/analyze][dev] " + msg, extra);
  // eslint-disable-next-line no-console
  else console.error("[ai/analyze][dev] " + msg);
}

// ---------- production-safe диагностика (видна в server logs Timeweb) ----------
/**
 * Безопасный лог, который ОСТАЁТСЯ в production (в отличие от devLog) — чтобы по
 * логам Timeweb было видно, почему запрос ушёл в fallback. Пишем ТОЛЬКО безопасные
 * скаляры: статусы, флаги true/false, имя модели, длины, причины, userId (UUID).
 * НИКОГДА не пишем: ключ/токен, тело отчёта, текст ответа модели, прочие PII.
 */
function aiLog(
  event: string,
  fields?: Record<string, string | number | boolean | null>
): void {
  // eslint-disable-next-line no-console
  if (fields) console.log("[ai/analyze]", event, fields);
  // eslint-disable-next-line no-console
  else console.log("[ai/analyze]", event);
}

// ---------- свободный текст как запасной формат ----------

/** Снимаем markdown-обёртку ```json … ``` / ``` … ```, если она есть. */
function stripCodeFences(s: string): string {
  const m = s.trim().match(/^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/);
  return (m ? m[1] : s).trim();
}

/**
 * Если модель ответила не JSON-ом, а осмысленным текстом — возвращаем
 * почищенный текст; для мусора/слишком короткого ответа возвращаем "".
 */
function compareDirection(current: number | null, previous: number | null) {
  if (current === null || previous === null) return undefined;
  if (current > previous) return "выше";
  return current < previous ? "ниже" : "без изменений";
}

function buildPrompt(d: SanitizedData) {
  const productRefs = aiProductReferences(d.products);
  const expenses = {
    себестоимость: d.cost,
    комиссииМаркетплейса: d.commission,
    логистика: d.logistics,
    реклама: d.ads,
    хранение: d.storage,
    налог: d.tax,
    прочее: d.other_expenses,
    расходыOzonПоУПД: d.updServicesTotal,
    агентскоеВознаграждениеПоУПД: d.updCommissionTotal,
    упаковка: d.packaging,
    доставкаДоСклада: d.delivery,
  };
  const [current, previous] = d.recentCalcs;
  const comparison = current && previous && current.marketplace !== "unknown" &&
    current.marketplace === previous.marketplace ? {
      выручка: compareDirection(current.revenue, previous.revenue),
      прибыль: compareDirection(current.profit, previous.profit),
      маржа: compareDirection(current.margin, previous.margin),
    } : undefined;
  const system = [
    "Расставь приоритеты проверки расходов и товаров по диапазонам долей выручки.",
    "Учитывай направления изменений и отмечай убыточные товары первыми. Для unknown не делай вывод о прибыльности.",
    priorityResponse,
  ].join("\n");
  const user = JSON.stringify({
    маркетплейс: d.marketplace,
    результат: financialBands(d.hasProfit ? d.profit : null, d.hasMargin ? d.margin : null, d.revenue),
    расходы: expenseBands(expenses, d.revenue),
    естьТоварыБезСебестоимости: d.productsWithoutCost > 0,
    товары_топ15: productRefs.externalRows,
    сравнение_расчётов: comparison,
  });
  return { system, user, expenses, productRefs, comparison };
}

function groundedAnalysis(raw: unknown, d: SanitizedData, prompt: ReturnType<typeof buildPrompt>): AiDoc | null {
  const priorities = readPriorities(raw);
  if (!priorities) return null;
  const orderedExpenses = Object.entries(prompt.expenses).sort((a, b) => b[1] - a[1]);
  const facts = new Map(orderedExpenses.filter(([, amount]) => amount !== 0).map(([id, amount]) => {
    const [label, action] = expenseGuidance[id as keyof typeof expenseGuidance];
    const share = d.revenue > 0 ? amount / d.revenue * 100 : null;
    const percent = share !== null && Number.isFinite(share) ? share : null;
    return [id, { label, amount, percent, action }] as const;
  }));
  const selected = selectKnown(priorities.expensePriorities, facts, 5);
  const products = new Map<string, AiDoc["skuAudit"][number]>();
  const refs = [...prompt.productRefs.externalRows].sort((a, b) => Number(b.status === "loss") - Number(a.status === "loss"));
  for (const { ref, status } of refs) {
    const row = prompt.productRefs.get(ref);
    if (!row) continue;
    const [problem, action] = productGuidance[status as keyof typeof productGuidance];
    products.set(ref, {
      sku: row.sku ?? "", name: row.name || row.sku || "Товар без названия",
      profit: row.profit ?? null, margin: row.margin ?? null, problem, action,
    });
  }

  const fmt = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
  const result = d.hasProfit ? `Чистый результат ${fmt.format(d.profit)} ₽` : "Чистый результат не указан";
  const revenue = d.hasRevenue ? `выручка ${fmt.format(d.revenue)} ₽` : "выручка не указана";
  const margin = d.hasMargin && d.revenue > 0 ? `, маржа ${fmt.format(d.margin)}%` : "";
  const changes = prompt.comparison && Object.entries(prompt.comparison)
    .filter(([, direction]) => direction !== undefined)
    .map(([field, direction]) => `${field}: ${direction}`).join(", ");
  const skuAudit = selectKnown(priorities.productPriorities, products, 12);
  const expectedEffect = "Уточнить состав и корректность исходных данных.";
  const finalActions: AiDoc["finalActions"] = selected.slice(0, 3).map(({ label, action }) => ({ title: label, action, expectedEffect }));
  if (finalActions.length < 3 && skuAudit.length > 0) {
    finalActions.push({ title: "Товарные расходы", action: skuAudit[0].action, expectedEffect });
  }
  if (finalActions.length === 0) {
    finalActions.push({ title: "Полнота расчёта", action: "Сверьте исходные показатели с отчётом маркетплейса.", expectedEffect });
  }
  const mainRisk = d.hasProfit && d.profit < 0 ? "За расчётный период получен убыток." :
    selected[0] ? `Первый приоритет проверки — ${selected[0].label}.` : "Сверьте полноту исходных показателей.";
  return {
    diagnosis: {
      mainConclusion: `${result}, ${revenue}${margin}.`,
      mainRisk,
      profitSafety: changes ? `Изменения относительно предыдущего расчёта: ${changes}.` : "",
    },
    moneyBreakdown: [...facts.values()].map(({ label, amount, percent, action }) => ({
      label, amount, percent, comment: action,
    })),
    profitLeaks: selected.filter(({ amount }) => amount > 0).map(({ label, amount, action }) => ({
      title: label, amount, whyItMatters: "Статья учтена в исходном расчёте.", action, expectedEffect,
    })),
    skuAudit,
    risks: d.hasProfit && d.profit < 0 ? [{
      level: "high", title: "Убыток", reason: result, action: finalActions[0].action,
    }] : [],
    sevenDayPlan: [
      ...finalActions.map(({ action }) => action),
      "Сверьте товарные расходы и себестоимость с документами.",
      "Проверьте возвраты и корректировки в отчёте маркетплейса.",
      "Сопоставьте расчёт с предыдущим сопоставимым периодом.",
      "Зафиксируйте расхождения и повторите расчёт после их устранения.",
      "Отметьте задачи, которые требуют дополнительной проверки.",
      "Проверьте полноту итоговых данных.",
    ].slice(0, 7).map((task, i) => ({ day: i + 1, task, expectedResult: "" })),
    finalActions,
  };
}

// ============================================================================
// POST /api/ai/analyze
// ============================================================================

export async function POST(req: NextRequest) {
  // Безопасная диагностика без секретов: сам факт вызова роута (виден в server
  // logs Timeweb, в т.ч. в production). Ключи/токены/тело с PII здесь НЕ пишем.
  aiLog("ai route called");

  // ── 1. Аутентификация: Bearer JWT → userId (fail-closed) ──────────────────
  const auth = await authenticateRequest(req);
  if (!auth.ok) {
    aiLog("final source", { source: "none", reason: "unauthorized" });
    return auth.response;
  }
  // Безопасная диагностика: userId (UUID, не PII отчёта) — чтобы соотнести запрос.

  // ── 2. Авторизация: только active unlimited ───────────────────────────────
  // Клиенту НЕ верим: проверяем plan и premium_until в Supabase.
  const isUnlimited = await checkUnlimitedPlan(auth);
  // Безопасная диагностика без секретов: результат проверки тарифа (true/false).
  aiLog("user premium", { premium: isUnlimited });
  if (!isUnlimited) {
    // Нет активного тарифа 449₽ → 403 и Gateway НЕ вызывается.
    aiLog("final source", { source: "none", reason: "no_active_plan_403" });
    return NextResponse.json(
      {
        ok: false,
        error: "AI Аналитика доступна только в тарифе Безлимит (449₽/мес)",
      },
      { status: 403 }
    );
  }

  // ── 3. Читаем и санируем тело запроса ────────────────────────────────────
  let rawBody: AnalyzeInput;
  try {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("expected object");
    rawBody = body as AnalyzeInput;
  } catch {
    aiLog("final source", { source: "none", reason: "bad_request_body_400" });
    return NextResponse.json(
      { ok: false, error: "Некорректный JSON в теле запроса" },
      { status: 400 }
    );
  }
  const data = sanitizeInput(rawBody);

  // ── 4. Читаем ключ строго из env и ОБЯЗАТЕЛЬНО trim ──────────────────────
  // Частая причина 401: в env попал лишний мусор
  // (целиком "TIMEWEB_AI_GATEWAY_KEY=...", кавычки, пробелы, перенос строки).
  const rawApiKey = process.env.TIMEWEB_AI_GATEWAY_KEY;
  const apiKey = rawApiKey?.trim();

  const debugInfo: AiDebugInfo = {
    hasGatewayKey: !!apiKey,
    hasGatewayModel: !!process.env.TIMEWEB_AI_MODEL,
    gatewayModel: MODEL,
    runtime: "server",
  };

  if (!apiKey) {
    devWarn("TIMEWEB_AI_GATEWAY_KEY не задан — fallback (missing_api_key)");
    aiLog("final source", { source: "fallback", reason: "missing_api_key" });
    return NextResponse.json({ ok: true, ...buildFallback(data, "missing_api_key", debugInfo) });
  }

  // ── 4b. Явно битый формат ключа — НЕ дёргаем Gateway впустую ─────────────
  if (/[=\s]/.test(apiKey)) {
    devWarn("неверный формат ключа — fallback (invalid_key_format)");
    aiLog("final source", { source: "fallback", reason: "invalid_key_format" });
    return NextResponse.json({
      ok: true,
      ...buildFallback(data, "invalid_key_format", {
        ...debugInfo,
        gatewayErrorMessage:
          "TIMEWEB_AI_GATEWAY_KEY в env должен содержать только сам ключ, без TIMEWEB_AI_GATEWAY_KEY=, кавычек и пробелов.",
      }),
    });
  }

  // ── 5. Вызываем Timeweb AI Gateway (OpenAI-совместимый /chat/completions) ──
  const prompt = buildPrompt(data);
  const { system, user } = prompt;
  // Безопасная диагностика конфигурации Gateway (без значения ключа/URL):
  // видно, заданы ли env, какая модель и есть ли ключ — частые причины fallback.
  aiLog("gateway config", {
    gatewayUrlEnvSet: !!process.env.TIMEWEB_AI_GATEWAY_URL,
    modelEnvSet: !!process.env.TIMEWEB_AI_MODEL,
    model: MODEL,
    hasKey: !!apiKey,
    maxTokens: MAX_TOKENS,
  });

  const admission = await claimAiRequest(auth, "analyze", MODEL, data);
  if (!admission.ok) return admission.response;

  let upstream: Response;
  let rawText: string;
  const controller = new AbortController();
  // reasoning-моделям нужно время на «рассуждение» — даём запас по таймауту.
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    upstream = await fetch(GATEWAY_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        // gpt-5-* — reasoning-модели: temperature только дефолтная (не задаём),
        // лимит вывода — через max_completion_tokens (max_tokens они отвергают).
        max_completion_tokens: MAX_TOKENS,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    rawText = await upstream.text();
  } catch (e) {
    const isTimeout = e instanceof Error && e.name === "AbortError";
    aiLog("gateway unreachable", { timeout: isTimeout });
    aiLog("final source", {
      source: "fallback",
      reason: isTimeout ? "timeout" : "network_error",
    });
    return NextResponse.json({
      ok: true,
      ...buildFallback(data, isTimeout ? "timeout" : "openai_error", debugInfo),
    });
  } finally {
    clearTimeout(timeout);
  }

  // ── 6. Разбираем ответ Gateway ───────────────────────────────────────────
  // Безопасная диагностика без секретов (видна и в production): факт ответа
  // Gateway, его HTTP-статус и ok. ВАЖНО: это НЕ финальный source — реальным
  // источником "timeweb_gateway" считаем только распознанный контент ниже
  // (см. aiLog "final source"). Ключ/тело/текст ответа не пишем.
  aiLog("gateway response", {
    status: upstream.status,
    ok: upstream.ok,
    model: MODEL,
    bodyLength: rawText.length,
  });

  // Всегда логируем статус ответа Gateway (без секретов) — чтобы причина ухода
  // в fallback была видна в server logs Timeweb при ЛЮБОМ исходе:
  //   401/403 → ключ · 404 → endpoint/model · 429/402 → баланс/лимиты Timeweb.
  devLog("ответ Gateway", {
    model: MODEL,
    status: upstream.status,
    ok: upstream.ok,
    bodyLength: rawText.length,
  });

  if (!upstream.ok) {
    aiLog("gateway error", { status: upstream.status });
    const errDebug: AiDebugInfo = { ...debugInfo, gatewayStatus: upstream.status };
    aiLog("final source", {
      source: "fallback",
      reason: "gateway_http_" + upstream.status,
    });
    return NextResponse.json({ ok: true, ...buildFallback(data, "openai_error", errDebug) });
  }

  // Достаём текст ответа и служебные поля из OpenAI-совместимого конверта.
  let content = "";
  let finishReason: string | null = null;
  try {
    const envelope = JSON.parse(rawText) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
    };
    content = (envelope?.choices?.[0]?.message?.content ?? "").trim();
    finishReason = envelope?.choices?.[0]?.finish_reason ?? null;
  } catch {
    content = "";
  }
  devLog("response received", {
    status: upstream.status,
    contentLength: content.length,
    lengthLimitReached: finishReason === "length",
  });
  // Production-safe: длина контента и признак достижения лимита. finishReason="length" +
  // contentLength=0 ⇒ reasoning-модель исчерпала лимит токенов (поднять
  // TIMEWEB_AI_MAX_TOKENS). Сам текст ответа НЕ пишем.
  aiLog("gateway content", {
    contentLength: content.length,
    lengthLimitReached: finishReason === "length",
  });

  // 1) Строгий JSON (в т.ч. в markdown-обёртке) → структурированная аналитика.
  let parsed: unknown = null;
  if (content) {
    try {
      parsed = JSON.parse(stripCodeFences(content));
    } catch {
      parsed = null;
    }
  }
  const aiDoc = groundedAnalysis(parsed, data, prompt);
  if (aiDoc) {
    const base = buildFallback(data);
    aiLog("final source", { source: "timeweb_gateway", reason: "grounded_aiDoc" });
    await finishAiRequest(auth, admission.token);
    return NextResponse.json({
      ok: true,
      ...base,
      source: "timeweb_gateway" as const,
      fallbackReason: undefined,
      debug: undefined,
      summary: aiDoc.diagnosis.mainConclusion,
      recommendedActions: aiDoc.finalActions.map(({ action, expectedEffect, title }, index) => ({
        action, expectedEffect, why: title, priority: index + 1,
      })),
      mainProblem: aiDoc.diagnosis.mainRisk,
      aiDoc,
    });
  }

  devError("невалидный ответ модели", {
    model: MODEL,
    maxTokens: MAX_TOKENS,
    lengthLimitReached: finishReason === "length",
    contentLength: content.length,
    hint:
      finishReason === "length"
        ? "Увеличьте TIMEWEB_AI_MAX_TOKENS — лимит токенов исчерпан на reasoning."
        : "Модель вернула пустой/нечитаемый content.",
  });
  devLog("fallback used: invalid_json");
  aiLog("final source", {
    source: "fallback",
    reason: "invalid_json",
    lengthLimitReached: finishReason === "length",
  });
  return NextResponse.json({ ok: true, ...buildFallback(data, "invalid_json", debugInfo) });
}
