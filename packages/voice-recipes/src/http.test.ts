import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forward, HEADERS_TIMEOUT_MS, MAX_BODY, REQUEST_TIMEOUT_MS, serve } from "./http.js";

/** The shared web pieces: the forwarded answer is read with a cap, and the server bounds a slow request (review of #643, notes 1 and 4). */

let endpoint: Server;
let base = "";
beforeAll(async () => {
  endpoint = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const big = "x".repeat(MAX_BODY + 1);
      if (req.url === "/declared") {
        res.writeHead(200, { "content-type": "application/json", "content-length": String(Buffer.byteLength(big)) });
        res.end(big);
      } else if (req.url === "/streamed") {
        // No length declared: chunks until past the cap.
        res.writeHead(200, { "content-type": "application/json" });
        const chunk = "y".repeat(16 * 1024);
        for (let i = 0; i <= MAX_BODY / chunk.length; i++) res.write(chunk);
        res.end();
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      }
    });
  });
  await new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
});
afterAll(async () => {
  endpoint.closeAllConnections();
  await new Promise<void>((r) => endpoint.close(() => r()));
});

const req = { method: "POST", path: "/", headers: { "content-type": "application/json" }, body: "{}" };

describe("forward: the builder's answer is read with a cap", () => {
  it("a small answer comes back as it is", async () => {
    expect(await forward(`${base}/ok`, req, [], 5_000)).toEqual({ status: 200, body: '{"ok":true}', contentType: "application/json" });
  });

  it("a declared length over the cap is refused before reading", async () => {
    expect(await forward(`${base}/declared`, req, [], 5_000)).toEqual({ status: 502, body: { error: "forward_too_large" } });
  });

  it("an answer that streams past the cap is cut off, never held whole", async () => {
    expect(await forward(`${base}/streamed`, req, [], 5_000)).toEqual({ status: 502, body: { error: "forward_too_large" } });
  });
});

describe("serve: a slow request is bounded", () => {
  it("sets its own header and request timeouts", async () => {
    const s = serve({});
    try {
      expect(s.headersTimeout).toBe(HEADERS_TIMEOUT_MS);
      expect(s.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    } finally {
      await new Promise<void>((r) => s.close(() => r()));
    }
  });
});
