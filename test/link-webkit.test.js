import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("WebKit sends independent query and Referer choices to the destination", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const sources = ["shared.js", "content.js"].map((file) =>
    readFileSync(new URL(`../extension/${file}`, import.meta.url), "utf8")).join("\n");
  const cases = [
    { cleanLinks: false, hideReferrer: false },
    { cleanLinks: true, hideReferrer: false },
    { cleanLinks: false, hideReferrer: true },
    { cleanLinks: true, hideReferrer: true },
    { cleanLinks: true, hideReferrer: false, shadow: true },
    { cleanLinks: false, hideReferrer: true, shadow: true },
    { cleanLinks: true, hideReferrer: true, shadow: true },
    { cleanLinks: true, hideReferrer: false, wrapped: true },
  ];
  const received = [];
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/extension.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end(sources);
    }
    if (req.url.startsWith("/target?")) {
      received.push({ url: req.url, referer: req.headers.referer });
      return res.end("OK");
    }
    const settings = cases.find((_, index) => req.url === `/case/${index}`);
    if (!settings) return res.writeHead(404).end();
    res.setHeader("Referrer-Policy", "origin");
    res.end(`<!doctype html>
      <a href="http://127.0.0.1:${port}/target?id=42&amp;${settings.wrapped ? "&#10;" : ""}utm_source=test">Visit</a>
      <script>
        const destination = document.querySelector("a");
        if (${Boolean(settings.shadow)}) {
          const host = document.createElement("article");
          document.body.append(host);
          host.attachShadow({ mode: "open" }).append(destination);
        }
        const listeners = { addListener() {} };
        window.browser = {
          storage: {
            local: { get: async defaults => ({ ...defaults, ...${JSON.stringify(settings)} }) },
            onChanged: listeners,
          },
          runtime: { onMessage: listeners },
        };
      </script>
      <script src="/extension.js"></script>`);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const { port } = server.address();
  // Both hosts resolve to the loopback interface, but their origins differ.
  const origin = `http://localhost:${port}/`;
  const runner = fileURLToPath(new URL("./link-webkit.swift", import.meta.url));
  await promisify(execFile)("swift", [runner, ...cases.map((_, i) => `${origin}case/${i}`)], { timeout: 60000 });

  assert.deepEqual(received, cases.map(({ cleanLinks, hideReferrer }) => ({
    url: cleanLinks ? "/target?id=42" : "/target?id=42&utm_source=test",
    referer: hideReferrer ? undefined : origin,
  })));
});
