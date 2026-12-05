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

  return {
    externalRows,
    get: (ref: string) => products.get(ref),
  };
}
