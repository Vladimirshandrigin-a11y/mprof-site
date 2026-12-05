export const priorityResponse = [
  "Ответ должен быть одним объектом JSON: {\"expensePriorities\":[\"категория\"],\"productPriorities\":[\"ref товара\"]}.",
  "expensePriorities: максимум 5 элементов по убыванию приоритета. productPriorities: максимум 15 элементов.",
  "Укажи категории расходов и временные метки из входа в порядке важности. Не добавляй текст, суммы, проценты или прогнозы. Если подходящих элементов нет, верни пустой массив.",
].join(" ");

function shareBand(value: number) {
  if (value === 0) return "zero";
  if (value < 0) return "negative";
  if (value < 5) return "under_5";
  if (value < 15) return "5_to_15";
  if (value < 30) return "15_to_30";
  return "30_or_more";
}

export function financialBands(profit: number | null, margin: number | null, revenue: number) {
  return {
    result: profit === null ? "unknown" : profit < 0 ? "loss" : profit > 0 ? "profit" : "break_even",
    margin: revenue > 0 && margin !== null ? shareBand(margin) : "unavailable",
  };
}

export function expenseBands(expenses: Record<string, number>, revenue: number) {
  return Object.fromEntries(Object.entries(expenses)
    .filter(([, amount]) => amount !== 0)
    .map(([category, amount]) => [
      category,
      amount < 0 ? "credit" : revenue > 0 ? shareBand(amount / revenue * 100) : "unavailable",
    ]));
}

export function readPriorities(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { expensePriorities, productPriorities } = raw as Record<string, unknown>;
  if (!Array.isArray(expensePriorities) || !Array.isArray(productPriorities)) return null;
  return { expensePriorities, productPriorities };
}

export function selectKnown<T>(priorities: unknown[], facts: Map<string, T>, limit: number): T[] {
  const selected: T[] = [];
  for (const id of new Set(priorities)) {
    if (typeof id !== "string") continue;
    const fact = facts.get(id);
    if (fact !== undefined) selected.push(fact);
    if (selected.length === limit) break;
  }
  return selected.length > 0 ? selected : [...facts.values()].slice(0, limit);
}

export const expenseGuidance = {
  себестоимость: ["Себестоимость", "Сверьте закупочные цены в каталоге со счетами поставщиков по товарам с наибольшими продажами."],
  комиссииМаркетплейса: ["Комиссии маркетплейса", "Сравните удержания по заказам с тарифами товарных категорий."],
  логистика: ["Логистика", "Сверьте начисления за доставку и возвраты по заказам."],
  расходыOzonПоУПД: ["Расходы Ozon по УПД", "Сверьте статью с УПД. Используйте расшифровку услуг, если она доступна."],
  агентскоеВознаграждениеПоУПД: ["Агентское вознаграждение по УПД", "Сверьте начисление с агентским отчётом и отдельной строкой УПД."],
  реклама: ["Реклама", "Сопоставьте расходы кампаний с продажами и маржой тех же товаров."],
  хранение: ["Хранение", "Проверьте начисления за хранение и список залежавшихся товаров."],
  налог: ["Налог", "Сверьте налоговую базу и учтённые начисления с расчётными документами."],
  упаковка: ["Упаковка", "Сверьте стоимость упаковки с закупками и расходом по заказам."],
  доставкаДоСклада: ["Доставка до склада", "Сверьте затраты на поставки с документами перевозчиков."],
  прочее: ["Прочие расходы", "Разнесите прочие расходы по операциям и проверьте повторы."],
} as const;

export const productGuidance = {
  loss: ["Товар убыточный по текущему расчёту.", "Сверьте его цену, себестоимость, комиссии и логистику по заказам."],
  low_margin: ["У товара низкая маржа по текущему расчёту.", "Проверьте цену, себестоимость и расходы по заказам."],
  unknown: ["Прибыльность товара не определена.", "Добавьте недостающую себестоимость и сверенные расходы по товару."],
  other: ["Отдельный признак убыточности или низкой маржи не установлен.", "Сверьте товарные расходы и цену перед изменением условий продаж."],
} as const;
