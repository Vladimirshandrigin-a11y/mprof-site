// Offline on the build host only. Extract no database implementation, environment or checkout UI.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const candidates = {
  A: "f2236207dc37beea41dff620beaa91a7041c0a92",
  B: "786291e95a29a4acc72967eec37fbc35d4ed071a",
};

export function build(role, destination, deps) {
  if (!Object.hasOwn(candidates, role)) throw new Error("Unpinned candidate");
  const require = createRequire(join(resolve(deps), "package.json"));
  const ts = require("typescript");
  mkdirSync(destination, { recursive: false, mode: 0o700 });
  const get = path => execFileSync("git", ["show", candidates[role] + ":app/api/payment/" + path + ".ts"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  const sources = ["robokassa/result/route", "_lib/robokassa", "_lib/robokassa-store", "_lib/pricing"];
  for (const name of sources) {
    const target = join(destination, name + ".js");
    mkdirSync(join(target, ".."), { recursive: true });
    const js = ts.transpileModule(get(name), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    writeFileSync(target, js);
  }
  for (const mod of ["saxes", "xmlchars"]) {
    const root = join(destination, "node_modules", mod);
    for (const rel of mod === "saxes" ? ["saxes.js", "package.json"] :
      ["xml/1.0/ed5.js", "xml/1.1/ed2.js", "xmlns/1.0/ed3.js", "package.json"]) {
      const file = join(root, rel);
      mkdirSync(join(file, ".."), { recursive: true });
      copyFileSync(join(deps, "node_modules", mod, rel), file);
    }
  }
  // The actual candidate reads its mode from process.env. Bind only the isolated test pair.
  writeFileSync(join(destination, "_lib/supabase-admin.js"), `
    exports.getSupabaseAdmin = () => { throw Error("No database bound"); };
  `);
  writeFileSync(join(destination, "bind.cjs"), `
    const admin = require("./_lib/supabase-admin.js");
    const { robokassaCheckoutUrl } = require("./_lib/robokassa.js");
    const route = require("./robokassa/result/route.js");
    exports.checkout = (config, invoice) => {
      if (config.mode !== "test") throw Error("Forbidden mode");
      const url = robokassaCheckoutUrl(config, invoice);
      if (url.searchParams.get("IsTest") !== "1" || url.searchParams.get("InvId") !== String(invoice.invId)
          || url.protocol !== "https:" || url.hostname !== "auth.robokassa.ru") throw Error("Test gate");
      return url;
    };
    exports.bind = (config, db) => {
      if (config.mode !== "test" || process.env.ROBOKASSA_MODE ||
          process.env.ROBOKASSA_PASSWORD1 || process.env.ROBOKASSA_PASSWORD2) throw Error("Forbidden mode");
      process.env.ROBOKASSA_MODE = "test";
      process.env.ROBOKASSA_MERCHANT_LOGIN = config.merchant;
      process.env.ROBOKASSA_TEST_PASSWORD1 = config.password1;
      process.env.ROBOKASSA_TEST_PASSWORD2 = config.password2;
      admin.getSupabaseAdmin = () => db;
      return route.POST;
    };
  `);
  return candidates[role];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , role, destination, deps] = process.argv;
  console.log(build(role, destination, deps));
}
