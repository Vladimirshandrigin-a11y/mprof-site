import { DatabaseSync } from "node:sqlite";
import { classify, formType, resultPath, unavailable } from "./dispatch.mjs";

// A fixed, read-only substitute for the two lookups used by both candidate stores.
// There is deliberately no RPC, grant method, URL, service credential or database client.
export function syntheticStore(invoices, merchant) {
  return Object.freeze({
    from(table) {
      const terms = new Map();
      return {
        select() { return this; },
        eq(key, value) { terms.set(key, value); return this; },
        maybeSingle() {
          if (table === "robokassa_invoices" && terms.get("mode") === "test"
              && terms.get("merchant") === merchant) {
            const row = invoices(terms.get("inv_id"));
            return { data: row?.payable ? { subscription_id: row.id } : null };
          }
          if (table === "payment_intents") {
            const row = invoices(terms.get("subscription_id"));
            if (row?.payable) return { data: { plan: row.amount === 149 ? "single" : "unlimited" } };
          }
          throw new Error("QA scope violation");
        },
      };
    },
  });
}

// Persist only synthetic receipts. A timeout after commit must still be safe on another image.
export function receiver({ invoices, testKey, file, post }) {
  const match = classify({ invoices, testKey });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS qa_receipts (
      invoice INTEGER PRIMARY KEY,
      rubles INTEGER NOT NULL CHECK (rubles IN (149,449)),
      accepted INTEGER NOT NULL DEFAULT (unixepoch())
    ) STRICT;`);
  const insert = db.prepare("INSERT INTO qa_receipts(invoice,rubles) VALUES(?,?) ON CONFLICT(invoice) DO NOTHING");
  const read = db.prepare("SELECT rubles FROM qa_receipts WHERE invoice=?");
  return {
    close: () => db.close(),
    count: () => db.prepare("SELECT count(*) AS n FROM qa_receipts").get().n,
    async receive(bytes) {
      try {
        const qa = match(bytes);
        if (!qa || qa.target !== "test") return { status: 400, body: "rejected" };
        const { id, amount } = qa.invoice;
        const response = await post(new Request("https://qa.invalid" + resultPath, {
          method: "POST", headers: { "content-type": formType }, body: qa.body,
        }));
        if (response.status !== 200 || await response.text() !== "OK" + id) return unavailable;
        insert.run(id, amount);
        if (read.get(id)?.rubles !== amount) return unavailable;
        return { status: 200, body: "OK" + id };
      } catch {
        return unavailable;
      }
    },
  };
}
