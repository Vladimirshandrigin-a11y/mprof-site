type ProductRow = {
  name?: string;
  sku?: string;
  profit?: number;
  margin?: number;
};

export function aiMarketplace(value: unknown): "ozon" | "wb" | "unknown" {
  return value === "ozon" || value === "wb" ? value : "unknown";
}

export function aiReportMonth(value: unknown): string {
  if (typeof value !== "string") return "";
  return /^(\d{4}-(?:0[1-9]|1[0-2]))(?:-(?:0[1-9]|[12]\d|3[01]))?$/.exec(value.trim())?.[1] ?? "";
}

export function aiProductReferences(rows: ProductRow[]) {
  const products = new Map(rows.map((row, index) => [`MPROF_REF_${index + 1}`, row]));
  const externalRows = Array.from(products, ([ref, { profit, margin }]) => ({ ref, profit, margin }));

  function restoreText(value: string): string {
    return value.replace(/\bMPROF_REF_[1-9]\d*\b/g, (ref) => {
      const product = products.get(ref);
      return product?.name || product?.sku || "товар";
    });
  }

  // Only model output enters this function. Financial values pass through unchanged.
  function restoreTextFields<T extends object>(value: T): T {
    return JSON.parse(JSON.stringify(value, (_key, field: unknown) =>
      typeof field === "string" ? restoreText(field) : field
    )) as T;
  }

  function get(ref: string | undefined, secondRef?: string) {
    const first = ref ? products.get(ref) : undefined;
    const second = secondRef ? products.get(secondRef) : undefined;
    if (first && second && first !== second) return undefined;
    return first ?? second;
  }

  return {
    externalRows,
    get,
    restoreText,
    restoreTextFields,
  };
}
