import { randomBytes } from "node:crypto";

type ProductRow = {
  name?: string;
  sku?: string;
  profit?: number;
  margin?: number;
};

export function aiMarketplace(value: unknown): "ozon" | "wb" | "unknown" {
  return value === "ozon" || value === "wb" ? value : "unknown";
}

export function aiProductReferences(rows: ProductRow[]) {
  const nonce = randomBytes(6).toString("base64url");
  const products = new Map(rows.map((row, index) => [`P${nonce}_${index + 1}`, row]));
  const externalRows = Array.from(products, ([ref, { profit, margin }]) => ({
    ref,
    status: profit !== undefined && profit < 0
      ? "loss"
      : margin !== undefined && margin >= 0 && margin < 10
        ? "low_margin"
        : profit === undefined && margin === undefined ? "unknown" : "other",
  }));

  function restoreText(value: string): string {
    return value.replace(/\bP[A-Za-z0-9_-]{8}_[1-9]\d*\b/g, (ref) => {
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
