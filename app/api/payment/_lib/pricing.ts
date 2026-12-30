export type PaymentPlan = "single" | "unlimited";

// Цены тарифов — ЕДИНСТВЕННЫЙ источник правды на сервере. Сумму с клиента
// никогда не принимаем (иначе можно подделать цену).
export const PLAN_PRICING: Record<
  PaymentPlan,
  { amount: number; description: string }
> = {
  single: { amount: 149, description: "M-Prof — Разовый расчёт" },
  unlimited: { amount: 449, description: "M-Prof — Безлимит (30 дней)" },
};
