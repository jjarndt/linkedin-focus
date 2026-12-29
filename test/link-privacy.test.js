import test from "node:test";
import assert from "node:assert/strict";
import { loadExtension } from "./harness.js";

const both = { cleanLinks: true, hideReferrer: true };
const original = "https://example.org/article?utm_source=feed&id=42#details";
const cleaned = "https://example.org/article?id=42#details";

async function setup(t, storage = both) {
  const h = await loadExtension({ storage, body: `<a href="${original}">Read</a>` });
  t.after(h.close);
  return { ...h, link: h.document.querySelector("a") };
}

test("external link protection is opt-in, independent and reversible", async (t) => {
  const h = await setup(t, { cleanLinks: "true", hideReferrer: 1 });
  const { link, storage } = h;
  assert.equal(link.href, original);
  assert.equal(link.hasAttribute("referrerpolicy"), false);
  await storage.local.set({ hideReferrer: true });
  assert.equal(link.href, original);
  assert.equal(link.getAttribute("referrerpolicy"), "no-referrer");
  await storage.local.set({ cleanLinks: true });
  assert.equal(link.href, cleaned);
  await storage.local.remove("hideReferrer");
  assert.equal(link.hasAttribute("referrerpolicy"), false);
  assert.equal(link.href, cleaned);
  await storage.local.clear();
  assert.equal(link.href, original);
  assert.equal(h.logs.length, 0);
});

test("only known campaign keys change and the rest of the original href stays byte-for-byte intact", async (t) => {
  const h = await setup(t);
  const rest = "flag&dest=a%2fb%20c+e&key=1&key=2&ref=keep&utm_custom=ok&%ZZ=bad";
  const hash = "#section?utm_campaign=keep";
  const tags = "utm_source=x&UTM_Source=y&utm%5Fmedium=z&gclid&fbclid=1&msclkid=2";
  h.link.setAttribute("href", `//example.com/path?${tags}&${rest}&utm_campaign=c${hash}`);
  await h.flush();
  assert.equal(h.link.getAttribute("href"), `//example.com/path?${rest}${hash}`);
  h.link.href = "https://example.org/?utm_medium=ad&gclid=1#top";
  await h.flush();
  assert.equal(h.link.href, "https://example.org/#top");
  assert.equal(h.pendingFrames(), 0);
});

test("campaign keys split by line wrapping are removed without rewriting other query fields", async (t) => {
  const h = await setup(t, { cleanLinks: false });
  const href = "https://example.org/article?id=42&\nutm_source=feed&dest=a%2fb%20c#details";
  h.link.setAttribute("href", href);
  assert.equal(new URL(h.link.href).searchParams.get("utm_source"), "feed");

  await h.storage.local.set({ cleanLinks: true });
  assert.equal(new URL(h.link.href).searchParams.has("utm_source"), false);
  assert.equal(h.link.getAttribute("href"), "https://example.org/article?id=42&dest=a%2fb%20c#details");
  await h.storage.local.remove("cleanLinks");
  assert.equal(h.link.getAttribute("href"), href);

  h.link.setAttribute("href", "https://example.org/?utm_\rsource=ad&gc\tlid=1&utm_%0Asource=keep");
  await h.storage.local.set({ cleanLinks: true });
  assert.equal(h.link.getAttribute("href"), "https://example.org/?utm_%0Asource=keep");
});

test("internal navigation, redirects on LinkedIn, non-web links and malformed targets are untouched", async (t) => {
  const h = await setup(t);
  for (const href of [
    "/jobs/view/42?utm_source=jobs", "#?utm_source=x", "https://linkedin.com/feed/?gclid=a",
    "https://de.linkedin.com/in/name?utm_source=x", "https://www.linkedin.com./redir/?url=x&fbclid=a",
    "mailto:name@example.org?utm_campaign=test", "tel:1234", "https://[bad/?gclid=1",
  ]) {
    h.link.setAttribute("href", href);
    await h.flush();
    assert.equal(h.link.getAttribute("href"), href);
    assert.equal(h.link.hasAttribute("referrerpolicy"), false);
  }
  h.link.href = "https://linkedin.com.example.org/page?gclid=123";
  await h.flush();
  assert.equal(h.link.href, "https://linkedin.com.example.org/page");
  assert.equal(h.link.getAttribute("referrerpolicy"), "no-referrer");
});

test("signed, login and tokenized URLs retain their full query", async (t) => {
  const h = await setup(t);
  for (const key of ["sig", "X-Amz-Signature", "X-Goog-Signature", "access_token", "state", "client_id", "%73ignature"]) {
    const href = `https://example.org/apply?utm_campaign=x&${key}=value&id=123`;
    h.link.setAttribute("href", href);
    await h.flush();
    assert.equal(h.link.getAttribute("href"), href);
    assert.equal(h.link.getAttribute("referrerpolicy"), "no-referrer");
  }
});

test("new and recycled links keep the page's latest URL and referrer policy when disabled", async (t) => {
  const h = await setup(t);
  h.document.body.insertAdjacentHTML("beforeend",
    `<div><a href="${original}" rel="nofollow noopener" referrerpolicy="origin">Job</a></div>`);
  const link = h.document.querySelector("div a");
  await h.flush();
  assert.equal(link.href, cleaned);
  assert.equal(link.getAttribute("referrerpolicy"), "no-referrer");
  assert.equal(link.rel, "nofollow noopener");
  const next = "https://example.org/apply?jobId=987&fbclid=tracking";
  link.href = next;
  link.setAttribute("referrerpolicy", "strict-origin");
  await h.flush();
  assert.equal(link.href, "https://example.org/apply?jobId=987");
  assert.equal(link.getAttribute("referrerpolicy"), "no-referrer");
  await h.storage.local.clear();
  assert.equal(link.href, next);
  assert.equal(link.getAttribute("referrerpolicy"), "strict-origin");
});

test("disabling link cleaning keeps a clean URL explicitly supplied by the page", async (t) => {
  const h = await setup(t);
  assert.equal(h.link.href, cleaned);
  h.link.href = cleaned;
  await h.flush();
  await h.storage.local.remove("cleanLinks");
  assert.equal(h.link.href, cleaned);
  await h.storage.local.remove("hideReferrer");
  assert.equal(h.link.hasAttribute("referrerpolicy"), false);
});

test("disabling referrer protection preserves a policy explicitly set by the page", async (t) => {
  const h = await setup(t);
  h.link.setAttribute("referrerpolicy", "no-referrer");
  await h.flush();
  await h.storage.local.remove("hideReferrer");
  assert.equal(h.link.getAttribute("referrerpolicy"), "no-referrer");
  await h.storage.local.remove("cleanLinks");
  assert.equal(h.link.href, original);
});

test("an immediate click preserves the latest campaign when the cleaned URL is unchanged", async (t) => {
  const h = await setup(t);
  const next = original.replace("utm_source=feed", "utm_source=jobs");
  h.link.addEventListener("click", (event) => event.preventDefault());
  h.link.href = next;
  h.link.click();
  assert.equal(h.link.href, cleaned);
  await h.flush();
  await h.storage.local.clear();
  assert.equal(h.link.href, next);
  assert.equal(h.link.hasAttribute("referrerpolicy"), false);
});

test("removing href or moving a link into an editor restores page attributes", async (t) => {
  const h = await setup(t);
  h.link.removeAttribute("href");
  await h.flush();
  assert.equal(h.link.hasAttribute("href"), false);
  assert.equal(h.link.hasAttribute("referrerpolicy"), false);
  h.link.href = original;
  await h.flush();
  assert.equal(h.link.href, cleaned);
  h.document.body.setAttribute("contenteditable", "true");
  await h.flush();
  assert.equal(h.link.href, original);
  assert.equal(h.link.hasAttribute("referrerpolicy"), false);
  h.document.body.removeAttribute("contenteditable");
  await h.flush();
  assert.equal(h.link.href, cleaned);
  h.link.remove();
  await h.flush();
  assert.equal(h.link.href, original);
  assert.equal(h.link.hasAttribute("referrerpolicy"), false);
});

test("an immediate click on a newly inserted link sees the protected values", async (t) => {
  const h = await setup(t);
  const anchor = h.document.createElement("a");
  anchor.href = original;
  anchor.innerHTML = "<span>Read</span>";
  h.document.body.append(anchor);
  anchor.addEventListener("click", (event) => event.preventDefault());
  anchor.firstChild.click();
  assert.equal(anchor.href, cleaned);
  assert.equal(anchor.getAttribute("referrerpolicy"), "no-referrer");
});

test("activating a link in an open shadow root protects the outgoing URL and referrer", async (t) => {
  const h = await setup(t);
  const host = h.document.createElement("article");
  h.document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<a href="${original}"><span>Read</span></a>`;
  const link = root.querySelector("a");
  link.addEventListener("click", (event) => event.preventDefault());
  link.firstChild.click();
  assert.deepEqual([link.href, link.getAttribute("referrerpolicy")], [cleaned, "no-referrer"]);
  await h.storage.local.remove("cleanLinks");
  assert.deepEqual([link.href, link.getAttribute("referrerpolicy")], [original, "no-referrer"]);
  await h.storage.local.set({ cleanLinks: true });
  assert.equal(link.href, cleaned);
  link.href = cleaned;
  await h.flush();
  await h.storage.local.clear();
  assert.equal(link.href, cleaned);
  assert.equal(link.hasAttribute("referrerpolicy"), false);
});

test("shadow links return to their original state in a draft or a detached component", async (t) => {
  const h = await setup(t);
  const host = h.document.createElement("article");
  h.document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<a href="${original}" referrerpolicy="origin">Read</a>`;
  const link = root.querySelector("a");
  link.addEventListener("click", (event) => event.preventDefault());
  link.click();
  assert.equal(link.href, cleaned);

  host.setAttribute("contenteditable", "true");
  await h.flush();
  link.click();
  assert.equal(link.href, original);
  assert.equal(link.getAttribute("referrerpolicy"), "origin");
  host.removeAttribute("contenteditable");
  await h.flush();
  assert.equal(link.href, cleaned);

  host.remove();
  await h.flush();
  assert.equal(link.href, original);
  assert.equal(link.getAttribute("referrerpolicy"), "origin");
});
