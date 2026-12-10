// Both the server routes and their UI opt in at build time.
export const AI_ANALYTICS_ENABLED = process.env.NEXT_PUBLIC_MPROF_AI_ENABLED === "true";

export const AI_COMING_SOON = "AI-аналитика — скоро. Пока она недоступна на всех тарифах.";
export const AI_PAID_NOTICE = "AI-аналитика временно недоступна. Ваши расчёты, история и оплаченный доступ сохранены.";
