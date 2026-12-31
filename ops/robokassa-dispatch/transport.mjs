import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { timingSafeEqual } from "node:crypto";
import { resultPath, formType, maxBytes, unavailable } from "./dispatch.mjs";

export function endpoint(handler) {
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    function finish(status, text) {
      res.writeHead(status);
      res.end(text);
    }
    if (req.method !== "POST" || req.url !== resultPath) return finish(404, "not_found");
    if (req.headersDistinct["content-type"]?.length !== 1
        || req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== formType
        || req.headers["content-encoding"] || Number(req.headers["content-length"]) > maxBytes) {
      return finish(400, "invalid_notification");
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > maxBytes) return finish(413, "too_large");
        chunks.push(chunk);
      }
      const result = await handler(Buffer.concat(chunks));
      finish(result.status, result.body);
    } catch {
      if (!res.headersSent) finish(unavailable.status, unavailable.body);
      else res.destroy();
    }
  };
}

// No incoming headers, host, user-controlled URL, redirects, proxy settings or transparent retries.
function deliver(send, options, timeout) {
  return body => new Promise(resolve => {
    const req = send({
      ...options, method: "POST", path: resultPath, agent: false,
      headers: { "content-type": formType, "content-length": body.length },
      signal: AbortSignal.timeout(timeout),
    }, res => {
      const buffers = [];
      let size = 0;
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 256) {
          resolve(unavailable);
          res.destroy();
        } else buffers.push(chunk);
      });
      res.on("aborted", () => resolve(unavailable));
      res.on("error", () => resolve(unavailable));
      res.on("end", () => resolve(res.complete
        ? { status: res.statusCode, body: Buffer.concat(buffers).toString("utf8") }
        : unavailable));
    });
    req.on("error", () => resolve(unavailable));
    req.end(body);
  });
}

export function production(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid app port");
  return deliver(httpRequest, { hostname: "127.0.0.1", port }, 12000);
}

export function qaTransport({ hostname, port, ca, cert, key }, timeout = 4000) {
  if (!hostname || !ca || !cert || !key || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Incomplete QA transport");
  }
  return deliver(httpsRequest, {
    hostname, port, ca, cert, key, minVersion: "TLSv1.3", rejectUnauthorized: true,
  }, timeout);
}

export function pinClient(clientCertificate, handler) {
  return (req, res) => {
    const peer = req.socket.getPeerCertificate().raw;
    if (!req.socket.authorized || !peer || peer.length !== clientCertificate.length
        || !timingSafeEqual(peer, clientCertificate)) {
      res.writeHead(403);
      res.end();
      return;
    }
    return handler(req, res);
  };
}
