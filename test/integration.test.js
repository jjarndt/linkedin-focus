// Integration tests: how the pieces play together — storage changes reaching the
// DOM without a reload, the scan loop reacting to SPA navigation and mutations,
// and content.js / styles.css / manifest.json staying in agreement.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadExtension, classicPost } from "./harness.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION = join(ROOT, "extension");

// One macrotask turn: lets jsdom deliver MutationObserver callbacks without
// draining the rAF queue (h.flush() would drain it and hide the batching).
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const promotedPost = (id) =>
  classicPost({ id, header: "ACME Corp · Promoted" });

const newsAside = `<aside>
  <div componentkey="news-module">
    <h2>LinkedIn News</h2>
    <ul><li>Some headline</li></ul>
  </div>
</aside>`;

// ---------------------------------------------------------------------------
// A) Live toggle flow
// ---------------------------------------------------------------------------

test("turning hideFeed off removes the class without a reload", async () => {
  const h = await loadExtension();
  assert.ok(h.htmlClasses().has("lf-hide-feed"), "precondition: feed hidden by default");

  await h.storage.local.set({ hideFeed: false });

  assert.equal(
    h.htmlClasses().has("lf-hide-feed"),
    false,
    "lf-hide-feed still on <html> after storage said hideFeed:false",
  );
  h.close();
});

test("replacing the page theme preserves the active filters", async (t) => {
  const h = await loadExtension({ storage: { hideNews: false } });
  t.after(h.close);
  const expected = h.htmlClasses().add("dark");
  h.document.documentElement.className = "dark";
  await h.flush();
  assert.deepEqual(h.htmlClasses(), expected);
  assert.equal(h.pendingFrames(), 0);
});

test("toggles are independent of each other", async () => {
  const h = await loadExtension();

  await h.storage.local.set({ hideFeed: false });

  const classes = h.htmlClasses();
  for (const cls of ["lf-hide-ads", "lf-hide-news", "lf-hide-badges"]) {
    assert.ok(classes.has(cls), `${cls} was dropped by an unrelated hideFeed change`);
  }
  h.close();
});

test("hiding a sidebar ad keeps neighboring modules and text visible", async (t) => {
  const h = await loadExtension({
    storage: { hideAds: true, hideNews: false },
    body: `<aside>
      <div id="card">
        <div componentkey="news"><p>LinkedIn News</p></div>
        <iframe title="Advertisement"></iframe>
        <div componentkey="games"><p>Today's games</p></div>
      </div>
      <div id="footer"><iframe title="Advertisement"></iframe>LinkedIn Corporation</div>
    </aside>`,
  });
  t.after(h.close);
  const style = h.document.createElement("style");
  style.textContent = CSS;
  h.document.head.append(style);
  const display = (el) => h.window.getComputedStyle(el).display;
  for (const wrapper of h.document.querySelectorAll("#card, #footer")) {
    assert.notEqual(display(wrapper), "none", wrapper.id);
    assert.equal(display(wrapper.querySelector("iframe")), "none");
  }
  await h.storage.local.set({ hideAds: false });
  await h.flush();
  for (const frame of h.document.querySelectorAll("iframe")) {
    assert.notEqual(display(frame), "none");
  }
});

test("turning a toggle back on re-applies its class", async () => {
  const h = await loadExtension();
  await h.storage.local.set({ hideBadges: false });
  assert.equal(h.htmlClasses().has("lf-hide-badges"), false, "class not removed");

  await h.storage.local.set({ hideBadges: true });

  assert.ok(h.htmlClasses().has("lf-hide-badges"), "class not restored after re-enabling");
  h.close();
});

test("returning to a tab applies storage changes missed in the background", async (t) => {
  const h = await loadExtension({ storage: { hideFeed: false } });
  t.after(h.close);
  let visibility = "hidden";
  Object.defineProperty(h.document, "visibilityState", { get: () => visibility });

  h.document.dispatchEvent(new h.window.Event("visibilitychange"));
  h.storageData.hideFeed = true; // Saved in another tab without a delivered storage event.
  assert.equal(h.htmlClasses().has("lf-hide-feed"), false);

  visibility = "visible";
  h.document.dispatchEvent(new h.window.Event("visibilitychange"));
  await h.flush();

  assert.ok(h.htmlClasses().has("lf-hide-feed"), "the visible tab kept the old feed setting");
});

test("overlapping tab refreshes preserve the latest snapshot and live changes", async (t) => {
  const h = await loadExtension({ storage: { hideFeed: false } });
  t.after(h.close);
  Object.defineProperty(h.document, "visibilityState", { value: "visible" });
  const reads = [];
  h.storage.local.get = (defaults) => {
    const snapshot = { ...defaults, ...h.storageData };
    return new Promise((resolve) => reads.push(() => resolve(snapshot)));
  };

  h.document.dispatchEvent(new h.window.Event("visibilitychange"));
  h.storageData.hideFeed = true;
  h.document.dispatchEvent(new h.window.Event("visibilitychange"));
  await h.storage.local.set({ hideAds: false });

  reads[1]();
  await h.flush();
  reads[0]();
  await h.flush();

  assert.ok(h.htmlClasses().has("lf-hide-feed"));
  assert.equal(h.htmlClasses().has("lf-hide-ads"), false);
});

test("the active tab reconciles storage when the popup requests a refresh", async (t) => {
  const h = await loadExtension();
  t.after(h.close);
  h.storageData.hideFeed = false;

  h.emitMessage("refreshSettings");
  await h.flush();

  assert.equal(h.htmlClasses().has("lf-hide-feed"), false);
});

test("with hideAds off, promoted posts are never marked", async () => {
  const h = await loadExtension({
    body: promotedPost("urn:li:activity:1"),
    storage: { hideAds: false },
  });
  await h.flush();

  const post = h.document.querySelector(".feed-shared-update-v2");
  assert.equal(post.classList.contains("lf-ad"), false, "post marked although hideAds is off");
  h.close();
});

test("switching hideAds on re-scans and marks posts that were already there", async () => {
  const h = await loadExtension({
    body: promotedPost("urn:li:activity:1"),
    storage: { hideAds: false },
  });
  const post = h.document.querySelector(".feed-shared-update-v2");
  assert.equal(post.classList.contains("lf-ad"), false, "precondition: not marked yet");

  await h.storage.local.set({ hideAds: true });
  await h.flush();

  assert.ok(post.classList.contains("lf-ad"), "existing promoted post not marked after enabling hideAds");
  h.close();
});

test("with hideNews off, right-rail modules are never marked", async () => {
  const h = await loadExtension({ body: newsAside, storage: { hideNews: false } });
  await h.flush();

  assert.equal(
    h.document.querySelectorAll(".lf-news").length,
    0,
    "module marked although hideNews is off",
  );
  h.close();
});

test("switching hideNews on re-scans and marks the news module", async () => {
  const h = await loadExtension({ body: newsAside, storage: { hideNews: false } });

  await h.storage.local.set({ hideNews: true });
  await h.flush();

  const marked = h.document.querySelector(".lf-news");
  assert.ok(marked, "news module not marked after enabling hideNews");
  assert.equal(
    marked.getAttribute("componentkey"),
    "news-module",
    "lf-news landed on the wrong element",
  );
  h.close();
});

// ---------------------------------------------------------------------------
// B) SPA navigation and rescan
// ---------------------------------------------------------------------------

test("pushState alone does not schedule a scan (isolated world, unpatched)", async () => {
  const h = await loadExtension({ url: "https://www.linkedin.com/feed/" });
  assert.ok(h.htmlClasses().has("lf-feed-page"), "precondition: on the feed route");

  // pushState touches neither the DOM nor popstate, so nothing can notice it.
  h.window.history.pushState({}, "", "/jobs/");

  assert.equal(h.pendingFrames(), 0, "extension patched pushState after all");
  assert.ok(
    h.htmlClasses().has("lf-feed-page"),
    "lf-feed-page changed without any observable event",
  );
  h.close();
});

test("switching cached panels keeps the classic feed hidden and messaging visible", async (t) => {
  const h = await loadExtension({
    body: `<main class="scaffold-layout__main">
      <section id="feed">Home feed</section>
      <section id="messages" hidden>Messages</section>
    </main>`,
  });
  t.after(h.close);
  const style = h.document.createElement("style");
  style.textContent = CSS;
  h.document.head.append(style);
  await h.flush();
  const main = h.document.querySelector("main");
  const hidden = () => h.window.getComputedStyle(main).display === "none";
  assert.equal(hidden(), true);

  h.window.history.pushState({}, "", "/messaging/");
  h.document.getElementById("feed").hidden = true;
  h.document.getElementById("messages").hidden = false;
  await h.flush();
  assert.equal(hidden(), false, "the feed rule still hides the messaging column");

  h.window.history.pushState({}, "", "/feed/");
  h.document.getElementById("messages").hidden = true;
  h.document.getElementById("feed").hidden = false;
  await h.flush();
  assert.equal(hidden(), true);
  assert.equal(h.pendingFrames(), 0);
});

test("navigation indicators only trigger a scan when the feed route changes", async (t) => {
  const h = await loadExtension({ body: '<nav><a href="/messaging/">Messaging</a></nav>' });
  t.after(h.close);
  const link = h.document.querySelector("nav a");
  link.setAttribute("aria-current", "false");
  link.className = "compact";
  await tick();
  assert.equal(h.pendingFrames(), 0);

  h.window.history.pushState({}, "", "/messaging/");
  link.setAttribute("aria-current", "page");
  await h.flush();
  assert.equal(h.htmlClasses().has("lf-feed-page"), false);

  h.window.history.pushState({}, "", "/feed/");
  link.className = "inactive";
  await h.flush();
  assert.equal(h.htmlClasses().has("lf-feed-page"), true);
});

test("popstate triggers a scan that re-evaluates the route", async () => {
  const h = await loadExtension({ url: "https://www.linkedin.com/feed/" });
  h.window.history.pushState({}, "", "/jobs/");

  h.window.dispatchEvent(new h.window.PopStateEvent("popstate"));
  assert.equal(h.pendingFrames(), 1, "popstate did not schedule a scan");
  await h.flush();

  assert.equal(
    h.htmlClasses().has("lf-feed-page"),
    false,
    "lf-feed-page survived navigation away from the feed",
  );
  h.close();
});

test("popstate back onto the feed restores lf-feed-page", async () => {
  const h = await loadExtension({ url: "https://www.linkedin.com/jobs/" });
  assert.equal(h.htmlClasses().has("lf-feed-page"), false, "precondition: not on the feed");

  h.window.history.pushState({}, "", "/feed/");
  h.window.dispatchEvent(new h.window.PopStateEvent("popstate"));
  await h.flush();

  assert.ok(h.htmlClasses().has("lf-feed-page"), "lf-feed-page not re-applied on the feed route");
  h.close();
});

test("a feed wrapper reused for a profile loses its old ad marker", async (t) => {
  const h = await loadExtension({
    body: `<main data-testid="mainFeed"><div data-lazy-mount-id="ad-1"><span>Promoted</span></div></main>`,
    storage: { hideFeed: false },
  });
  t.after(h.close);
  const style = h.document.createElement("style");
  style.textContent = CSS;
  h.document.head.append(style);
  const main = h.document.querySelector("main");
  const card = main.firstElementChild;
  assert.equal(h.window.getComputedStyle(card).display, "none");

  h.window.history.pushState({}, "", "/in/jane/");
  main.removeAttribute("data-testid");
  card.removeAttribute("data-lazy-mount-id");
  card.innerHTML = "<h1>Jane Doe</h1>";
  await h.flush();

  assert.equal(h.htmlClasses().has("lf-feed-page"), false);
  assert.notEqual(h.window.getComputedStyle(card).display, "none");
  assert.equal(card.classList.contains("lf-ad"), false);
});

test("a post injected into the DOM is picked up by the observer and marked", async () => {
  const h = await loadExtension({ body: '<div id="feed"></div>' });
  assert.equal(h.document.querySelectorAll(".lf-ad").length, 0, "precondition: nothing marked");

  h.document
    .getElementById("feed")
    .insertAdjacentHTML("beforeend", promotedPost("urn:li:activity:99"));
  await h.flush();

  const post = h.document.querySelector('[data-id="urn:li:activity:99"]');
  assert.ok(post.classList.contains("lf-ad"), "post added after load was never scanned");
  h.close();
});

test("a news heading updated in place is picked up by the observer", async (t) => {
  const h = await loadExtension({
    body: `<aside><div componentkey="news-module"><h2>Loading…</h2></div></aside>`,
  });
  t.after(() => h.close());
  const module = h.document.querySelector("[componentkey]");
  assert.equal(module.classList.contains("lf-news"), false);

  module.querySelector("h2").firstChild.data = "LinkedIn News";
  await h.flush();

  assert.ok(module.classList.contains("lf-news"), "hydrated news module stayed visible");
});

test("an existing feed recognized by a late data-testid is scanned", async (t) => {
  const h = await loadExtension({
    body: `<div id="feed"><div data-lazy-mount-id="ad-1"><span>Promoted</span></div></div>`,
  });
  t.after(() => h.close());
  const feed = h.document.getElementById("feed");
  const post = feed.firstElementChild;
  assert.equal(post.classList.contains("lf-ad"), false);

  feed.setAttribute("data-testid", "mainFeed");
  await h.flush();

  assert.ok(post.classList.contains("lf-ad"), "the existing promoted post was never scanned");
});

test("an organic post injected later stays unmarked", async () => {
  const h = await loadExtension({ body: '<div id="feed"></div>' });

  h.document
    .getElementById("feed")
    .insertAdjacentHTML(
      "beforeend",
      classicPost({ id: "urn:li:activity:100", header: "Jane Doe · 2. Grad" }),
    );
  await h.flush();

  const post = h.document.querySelector('[data-id="urn:li:activity:100"]');
  assert.equal(post.classList.contains("lf-ad"), false, "organic post falsely flagged as an ad");
  h.close();
});

test("mutations in separate turns collapse into a single scheduled frame", async () => {
  const h = await loadExtension({ body: '<div id="feed"></div>' });
  const feed = h.document.getElementById("feed");

  // Each `await tick` lets the observer callback run, so scheduleScan() is
  // entered three separate times — the `scheduled` flag has to absorb two.
  for (const n of [1, 2, 3]) {
    feed.insertAdjacentHTML("beforeend", `<div class="post-${n}">x</div>`);
    await tick();
  }

  assert.equal(h.pendingFrames(), 1, "one rAF per mutation — scans are not being batched");
  await h.flush();
  assert.equal(h.pendingFrames(), 0, "scanner did not settle after the batched scan");
  h.close();
});

test("scan re-arms after the frame runs", async () => {
  const h = await loadExtension({ body: '<div id="feed"></div>' });
  const feed = h.document.getElementById("feed");

  feed.insertAdjacentHTML("beforeend", "<div>a</div>");
  await h.flush();
  assert.equal(h.pendingFrames(), 0, "queue not drained by flush");

  feed.insertAdjacentHTML("beforeend", "<div>b</div>");
  await tick();

  assert.equal(h.pendingFrames(), 1, "scheduled flag stayed set — later mutations are ignored");
  h.close();
});

// ---------------------------------------------------------------------------
// C) Cross-file consistency (static, no jsdom)
// ---------------------------------------------------------------------------

const CSS = readFileSync(join(EXTENSION, "styles.css"), "utf8");
const MANIFEST = JSON.parse(readFileSync(join(EXTENSION, "manifest.json"), "utf8"));

test("every class content.js sets on <html> is styled in styles.css", async () => {
  const h = await loadExtension();
  const classes = Object.values(h.lf.CLASS_MAP);
  assert.ok(classes.length > 0, "CLASS_MAP is empty");

  for (const cls of classes) {
    assert.ok(CSS.includes(`.${cls}`), `${cls} is set by content.js but has no rule in styles.css`);
  }
  h.close();
});

test("CLASS_MAP covers exactly the DEFAULTS keys", async () => {
  const h = await loadExtension();
  assert.deepEqual(
    Object.keys(h.lf.CLASS_MAP).sort(),
    Object.keys(h.lf.DEFAULTS).sort(),
    "CLASS_MAP and shared.js DEFAULTS have drifted apart",
  );
  h.close();
});

test("JS-applied element markers are styled too", () => {
  for (const cls of ["lf-ad", "lf-news", "lf-feed-page"]) {
    assert.ok(CSS.includes(`.${cls}`), `${cls} is applied by content.js but never styled`);
  }
});

test("manifest loads shared.js before the content and background scripts that need it", () => {
  for (const [scripts, consumer] of [
    [MANIFEST.content_scripts[0].js, "content.js"],
    [MANIFEST.background.scripts, "background.js"],
  ]) {
    assert.ok(scripts.includes("shared.js"), `shared.js missing for ${consumer}`);
    assert.ok(scripts.indexOf("shared.js") < scripts.indexOf(consumer), `shared.js must load before ${consumer}`);
  }
});

test("content script runs at document_start", () => {
  assert.equal(
    MANIFEST.content_scripts[0].run_at,
    "document_start",
    "later injection lets the unfiltered feed flash up before the classes land",
  );
});

test("permissions are limited to storage and declarative request filtering", () => {
  assert.deepEqual(MANIFEST.permissions, ["storage", "declarativeNetRequest"]);
  assert.equal(MANIFEST.host_permissions, undefined, "unexpected host_permissions");
  assert.equal(MANIFEST.optional_permissions, undefined, "unexpected optional_permissions");
});

test("content script matches linkedin.com only", () => {
  const matches = MANIFEST.content_scripts[0].matches;
  assert.ok(matches.length > 0, "no match patterns");
  for (const pattern of matches) {
    assert.match(pattern, /:\/\/(\*\.)?linkedin\.com\//, `${pattern} is not scoped to linkedin.com`);
  }
});

test("every file referenced by the manifest exists", () => {
  const referenced = [
    ...MANIFEST.content_scripts.flatMap(({ js = [], css = [] }) => [...js, ...css]),
    ...MANIFEST.background.scripts,
    MANIFEST.action.default_popup,
    ...Object.values(MANIFEST.icons),
  ];

  for (const rel of referenced) {
    assert.ok(existsSync(join(EXTENSION, rel)), `manifest references ${rel}, which is not on disk`);
  }
});
