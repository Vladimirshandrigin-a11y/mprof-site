// Local ingress and the temporary QA VM are DIFFERENT services with different credentials.
import { readFileSync, statSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTLS } from "node:https";
import { dispatcher, register } from "./dispatch.mjs";
import { endpoint, pinClient, production, qaTransport } from "./transport.mjs";

async function start() {
  process.umask(0o077);
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir?.startsWith("/") || (statSync(dir).mode & 0o077)) throw Error();
  const file = name => {
    const path = dir + "/" + name;
    const stat = statSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 65536) throw Error();
    return readFileSync(path);
  };
  const value = name => file(name).toString("utf8").replace(/\r?\n$/, "");
  const settings = JSON.parse(value("window.json"));
  const invoices = register(settings);
  const credentials = () => ({ ca: file("ca.pem"), cert: file("cert.pem"), key: file("key.pem") });
  if (typeof settings.live !== "boolean" || typeof settings.retired !== "boolean") throw Error();
  if (settings.algorithm !== "SHA256" || settings.testAlgorithm !== "SHA256"
      || settings.resultMethod !== "POST") throw Error();
  const validPort = p => Number.isInteger(p) && p > 0 && p < 65536;
  const retired = settings.retired;
  const testKey = retired ? undefined : value("test2");
  if (process.argv[2] === "edge") {
    if (!validPort(settings.edgePort)) throw Error();
    const liveKey = settings.live ? value("live2") : undefined;
    const qa = retired ? undefined : qaTransport({ ...credentials(), hostname: settings.qaHost, port: settings.qaPort });
    const live = settings.live ? production(settings.livePort) : undefined;
    if (settings.live && settings.livePort === settings.edgePort) throw Error();
    const handler = dispatcher({ invoices, testKey, liveKey, retired }, { qa, live });
    createServer({ requestTimeout: 8000, headersTimeout: 5000 }, endpoint(handler))
      .listen(settings.edgePort, "127.0.0.1");
    return;
  }
  if (process.argv[2] !== "qa" || settings.live !== false || retired
      || !validPort(settings.qaPort) || !settings.bindAddress
      || Object.keys(process.env).some(k => /SUPABASE|^PG|DATABASE_URL|ROBOKASSA_|PROXY/i.test(k))) {
    throw Error();
  }
  const { receiver, syntheticStore } = await import("./receiver.mjs");
  const { bind } = await import("./candidate/bind.cjs");
  const merchant = value("merchant");
  const post = bind({ merchant, password1: value("test1"), password2: testKey, mode: "test" },
    syntheticStore(invoices, merchant));
  const qa = receiver({ invoices, testKey, file: "./receipts.sqlite", post });
  process.once("SIGTERM", () => server.close(() => { qa.close(); process.exit(0); }));
  const peer = new X509Certificate(file("edge.pem")).raw;
  const server = createTLS({
    ...credentials(), requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
    requestTimeout: 6000, headersTimeout: 4000,
  }, pinClient(peer, endpoint(qa.receive)));
  server.listen(settings.qaPort, settings.bindAddress);
}

// No process arguments other than the role. Never log exception objects or request content.
function stop() {
  process.stderr.write("Result service unavailable\n");
  process.exit(1);
}
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
start().catch(stop);
