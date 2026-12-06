import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * The plain web pieces the recipes share: a request as it arrived (the raw body, which a signature
 * is computed over), a reply, a small server, and forwarding to the builder's own endpoint once the
 * check lets a call run. Nothing here decides anything.
 */

export interface RawRequest {
  method: string;
  path: string;
  /** Header names in lower case. */
  headers: Record<string, string | undefined>;
  /** The body exactly as received: a signature is checked against it, never against parsed JSON. */
  body: string;
}

export interface Reply {
  status: number;
  /** A JSON value, or a string sent as is with its own content type. */
  body: unknown;
  contentType?: string;
}

/** The most a request or a forwarded answer may weigh. A tool call is a few kilobytes; more is not one. */
export const MAX_BODY = 256 * 1024;

export const json = (status: number, body: unknown): Reply => ({ status, body });

export type Handler = (req: RawRequest) => Promise<Reply>;

/**
 * How long a request may take to arrive: its headers, then the whole request. A platform sends a few
 * kilobytes at once; a client that trickles is cut off (review of #643, note 4). Behind the
 * builder's HTTPS proxy, which keeps its own limits.
 */
export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 15_000;

/** A server for a few POST routes. Anything else is a 404; a body over MAX_BODY a 413. Never logs a body. */
export function serve(routes: Record<string, Handler>, log: (line: string) => void = () => {}): Server {
  const server = createServer({ headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS }, (req: IncomingMessage, res: ServerResponse) => {
    const send = (r: Reply): void => {
      const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
      res.writeHead(r.status, { "content-type": r.contentType ?? "application/json", "cache-control": "no-store" });
      res.end(text);
    };
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const handler = req.method === "POST" && Object.hasOwn(routes, path) ? routes[path] : undefined;
    if (!handler) {
      req.resume();
      send(json(404, { error: "not_found" }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.byteLength;
      if (size > MAX_BODY) over = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (over) return send(json(413, { error: "too_large" }));
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
      handler({ method: "POST", path, headers, body: Buffer.concat(chunks).toString("utf8") })
        .then(send)
        .catch(() => {
          log(`${path}: the handler failed; answered 500`);
          send(json(500, { error: "failed" }));
        });
    });
  });
  return server;
}

/**
 * The answer's body, read as it streams and dropped past MAX_BODY: a declared length over the cap is
 * refused before reading, and a stream that grows past it is aborted, so a large answer is never held
 * whole in memory (review of #643, note 1). Null: too large.
 */
async function readCapped(res: Response, ctrl: AbortController): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY) {
    ctrl.abort();
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      ctrl.abort();
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The builder's endpoint: HTTPS, or http on this machine only. */
export function forwardUrl(raw: string): string {
  const u = new URL(raw);
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) throw new Error("The forward address must start with https://");
  if (u.username || u.password) throw new Error("The forward address must not hold a user name or password");
  return u.toString();
}

/**
 * Sends the request on, unchanged (the same raw body and the platform's signature headers, so the
 * builder's own endpoint verifies it as before), and gives its answer back. One attempt, no redirect
 * followed. A failure is a 502: the platform tells the agent the tool failed, and nothing ran twice.
 */
export async function forward(url: string, req: RawRequest, keep: readonly string[], timeoutMs: number): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": req.headers["content-type"] ?? "application/json" };
  for (const h of keep) {
    const v = req.headers[h];
    if (v !== undefined) headers[h] = v;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers, body: req.body, redirect: "manual", signal: ctrl.signal });
    const text = await readCapped(res, ctrl);
    if (text === null) return json(502, { error: "forward_too_large" });
    return { status: res.status, body: text, contentType: res.headers.get("content-type") ?? "application/json" };
  } catch {
    return json(502, { error: "forward_failed" });
  } finally {
    clearTimeout(timer);
  }
}
