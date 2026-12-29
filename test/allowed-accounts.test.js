import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadExtension, newShellFeed } from "./harness.js";

const stylesheet = readFileSync(new URL("../extension/styles.css", import.meta.url), "utf8");

function reactPost(id, { actor, content = "", label = "" } = {}) {
  const header = actor ? `<a data-view-name="feed-actor-name" href="${actor}">Author</a>` : "";
  return `<div id="${id}" data-lazy-mount-id="${id}">
    <div>${header}${label ? `<p>${label}</p>` : ""}</div>${content}
  </div>`;
}

function emberPost(id, actor, content = "") {
  return `<article id="${id}" data-urn="urn:li:activity:${id}">
    <div class="feed-shared-update-v2">
      <div class="update-components-actor__meta">
        <a class="update-components-actor__meta-link" href="${actor}">Author</a>
      </div>
      ${content}
    </div>
  </article>`;
}

async function openFeed(t, options) {
  const h = await loadExtension(options);
  t.after(h.close);
  const style = h.document.createElement("style");
  style.textContent = stylesheet;
  h.document.head.append(style);
  return h;
}

function visible(h, id) {
  let element = h.document.getElementById(id);
  assert.ok(element, `Missing fixture #${id}`);
  for (; element; element = element.parentElement) {
    if (h.window.getComputedStyle(element).display === "none") return false;
  }
  return true;
}

test("account paths normalize LinkedIn URLs and deduplicate tracking variants", async (t) => {
  const h = await loadExtension();
  t.after(h.close);
  const { accountPath, normalizeAccounts } = h.lf;
  assert.equal(accountPath("  https://de.linkedin.com/in/Jane-Doe/?trk=profile#top  "), "/in/jane-doe");
  assert.equal(accountPath("linkedin.com/company/Example-Inc/"), "/company/example-inc");
  assert.equal(accountPath("/IN/Jos%C3%A9"), "/in/jos%C3%A9");
  assert.deepEqual(Array.from(normalizeAccounts([
    "/in/jane",
    "https://www.linkedin.com/in/JANE/",
    "/company/jane",
    7,
    "https://example.com/in/jane",
  ])), ["/in/jane", "/company/jane"]);
  assert.deepEqual(Array.from(normalizeAccounts("/in/jane")), []);
});

test("account paths reject non-account URLs, invalid slugs and unrelated hosts", async (t) => {
  const h = await loadExtension();
  t.after(h.close);
  for (const value of [
    null, "", "Jane Doe", "in/jane", "https://linkedin.com.evil.test/in/jane",
    "https://notlinkedin.com/company/jane", "https://user@linkedin.com/in/jane",
    "https://linkedin.com:8080/in/jane", "javascript:alert(1)", "/feed/update/1",
    "/in/jane/details/skills", "/company/", "/in/jane%2Fjohn", "/in/%",
  ]) {
    assert.equal(h.lf.accountPath(value), null, String(value));
  }
});

test("React feed reveals only posts by the exact allowed person or company", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane", "/company/space"] },
    body: newShellFeed([
      reactPost("person", { actor: "https://de.linkedin.com/in/Jane/?trk=feed" }),
      reactPost("company", { actor: "/company/space/" }),
      reactPost("similar", { actor: "/in/jane-doe" }),
      reactPost("wrongType", { actor: "/in/space" }),
      reactPost("mention", { actor: "/in/other", content: '<p><a href="/in/jane">Jane</a></p>' }),
      reactPost("repost", {
        actor: "/in/other",
        content: '<blockquote><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></blockquote>',
      }),
      reactPost("quoteOnly", {
        content: '<blockquote><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></blockquote>',
      }),
      reactPost("empty"),
    ]),
  });

  for (const id of ["person", "company"]) assert.equal(visible(h, id), true, id);
  for (const id of ["similar", "wrongType", "mention", "repost", "quoteOnly", "empty"]) {
    assert.equal(visible(h, id), false, id);
  }
});

test("classic feed keeps allowed posts and their nested content while hiding other authors", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/company/space"] },
    body: `<main class="scaffold-layout__main">
      ${emberPost("allowed", "/company/space", '<div id="quote" class="feed-shared-update-v2">Quoted content</div>')}
      ${emberPost("blocked", "/company/space-x", '<div class="post-body"><a href="/company/space">Mention</a></div>')}
    </main>`,
  });

  assert.equal(visible(h, "allowed"), true);
  assert.equal(visible(h, "quote"), true);
  assert.equal(visible(h, "blocked"), false);
});

test("a classic post keeps its account filters when the React feed mounts around it", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/company/space"] },
    body: `<main class="scaffold-layout__main">
      ${emberPost("post", "/company/space", "<p>Loading</p>")}
    </main>`,
  });
  assert.equal(visible(h, "post"), false);

  h.document.querySelector("main").setAttribute("data-testid", "mainFeed");
  h.document.querySelector("#post p").textContent = "Post body";
  await h.flush();
  const visibleWhenBlocked = visible(h, "post");

  await h.storage.local.remove("blockedAccounts");
  await h.flush();
  const buttons = h.document.querySelectorAll('#post [aria-label="Block this account: /company/space"]');
  await h.storage.local.set({ hideFeed: true, allowedAccounts: ["/company/space"] });
  await h.flush();
  assert.deepEqual({
    visibleWhenBlocked,
    blockButtons: buttons.length,
    visibleWhenAllowed: visible(h, "post"),
  }, { visibleWhenBlocked: false, blockButtons: 1, visibleWhenAllowed: true });
});

test("classic posts sharing a React wrapper keep independent filters and controls", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/other"] },
    body: `<main class="scaffold-layout__main" data-testid="mainFeed">
      <div id="wrapper">${emberPost("post", "/company/space")}${emberPost("other", "/in/other")}</div>
      <div id="quote"><blockquote>${emberPost("quoted", "/company/space")}</blockquote></div>
    </main>`,
  });
  assert.equal(visible(h, "other"), false);
  assert.equal(h.document.querySelectorAll(".lf-post-account-actions").length, 2);
  await h.storage.local.set({ hideFeed: true, allowedAccounts: ["/company/space"], blockedAccounts: [] });
  await h.flush();
  assert.equal(visible(h, "post"), true);
  assert.equal(visible(h, "other"), false);
  assert.equal(visible(h, "quote"), false);
  assert.equal(h.pendingFrames(), 0);
});

test("a late React card key preserves the classic author in the primary header", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/ann"] },
    body: newShellFeed([`<article id="post" role="listitem" data-urn="urn:li:activity:18">
      <h2>Feed post</h2>
      <div class="update-components-actor">
        <a class="update-components-actor__meta-link" href="/in/ann">Ann</a>
      </div>
      <p>Post</p>
    </article>`]),
  });
  assert.equal(visible(h, "post"), false);
  h.document.getElementById("post").setAttribute("componentkey", "update-card-focus-test");
  await h.flush();
  assert.equal(visible(h, "post"), false);
  assert.ok(h.document.querySelector('[aria-label="Account blocked: /in/ann"]'));
});

test("React update cards match the avatar in the primary author header", async (t) => {
  const avatar = (path) => `<a href="${path}" aria-haspopup="dialog"><figure></figure></a>`;
  const post = (id, author, { activity = "", comment = "" } = {}) => reactPost(id, {
    content: `<div role="listitem" componentkey="update-card-focus-${id}">
      <div>
        <h2>Feed post</h2>
        ${activity ? `<div>${avatar(activity)} liked this</div><hr role="presentation">` : ""}
        <div>${avatar(author)}</div>
        <p>Post body</p>
      </div>
      <div>${comment ? avatar(comment) : ""}</div>
    </div>`,
  });
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane", "/company/space"] },
    body: newShellFeed([
      post("person", "/in/jane"),
      post("company", "/company/space", { activity: "/in/other" }),
      post("like", "/in/other", { activity: "/company/space" }),
      post("comment", "/in/other", { comment: "/in/jane" }),
    ]),
  });
  assert.equal(visible(h, "person"), true);
  assert.equal(visible(h, "company"), true);
  assert.equal(visible(h, "like"), false);
  assert.equal(visible(h, "comment"), false);
});

test("a native separator keeps account filters on the author instead of the person who liked the post", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`<div id="post" role="listitem" componentkey="update-card-focus-post">
      <h2>Feed post</h2>
      <div><a href="/in/other" aria-haspopup="dialog"><figure></figure></a> liked this</div>
      <hr role="presentation">
      <div><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></div>
      <p>Post body</p>
    </div>`]),
  });
  assert.equal(visible(h, "post"), false);
  h.document.querySelector("#post hr").removeAttribute("role");
  await h.flush();
  const visibleWhenBlocked = visible(h, "post");
  const action = h.document.querySelector("#post .lf-post-account")?.getAttribute("aria-label");
  await h.storage.local.set({ hideFeed: true, blockedAccounts: [], allowedAccounts: ["/in/other"] });
  await h.flush();
  assert.deepEqual({
    visibleWhenBlocked,
    action,
    visibleWhenLikerAllowed: visible(h, "post"),
  }, { visibleWhenBlocked: false, action: "Allow this account: /in/jane", visibleWhenLikerAllowed: false });
});

test("a rule before the post body keeps the named author ahead of quotes and other avatars", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`<div id="post" role="listitem" componentkey="update-card-focus-post">
      <h2>Feed post</h2>
      <div><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></div>
      <hr>
      <div>
        <blockquote><a data-view-name="feed-actor-name" href="/in/other">Other</a></blockquote>
        <a href="/in/commenter" aria-haspopup="dialog"><figure></figure></a>
      </div>
    </div>`]),
  });
  assert.equal(visible(h, "post"), false);
  assert.ok(h.document.querySelector('[aria-label="Account blocked: /in/jane"]'));
});

test("a quoted React card cannot replace the outer post's author", async (t) => {
  const quote = `<blockquote>
    <div role="listitem" componentkey="update-card-focus-quoted">
      <h2>Feed post</h2>
      <div><a href="/in/jane" aria-haspopup="dialog"><figure></figure></a></div>
      <p>Quoted post</p>
    </div>
  </blockquote>`;
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane"] },
    body: newShellFeed([reactPost("repost", { actor: "/in/other", content: quote })]),
  });
  assert.equal(visible(h, "repost"), false);

  await h.storage.local.set({ hideFeed: false, blockedAccounts: ["/in/jane"] });
  await h.flush();
  assert.equal(visible(h, "repost"), true);
  assert.ok(h.document.querySelector('[aria-label="Block this account: /in/other"]'));
  assert.equal(h.document.querySelector("blockquote .lf-post-account-actions"), null);
});

test("an unhydrated React card ignores the header of a quoted post", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`<div id="outer" role="listitem" componentkey="update-card-focus-outer">
      <div role="status">Loading</div>
      <blockquote>
        <h2>Feed post</h2>
        <div><a href="/in/jane" aria-haspopup="dialog"><figure></figure></a></div>
      </blockquote>
    </div>`]),
  });
  assert.equal(visible(h, "outer"), true);
  assert.equal(h.document.querySelector(".lf-post-account-actions"), null);

  h.document.querySelector('[role="status"]').outerHTML = "<h2>Feed post</h2>";
  await h.flush();
  assert.equal(visible(h, "outer"), true);
  assert.equal(h.document.querySelector(".lf-post-account-actions"), null);
});

test("React cards mounted directly in the feed use their primary author header", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`
      <div id="jane" role="listitem" componentkey="update-card-focus-jane">
        <h2>Feed post</h2>
        <div><a href="/in/jane" aria-haspopup="dialog"><figure></figure></a></div>
        <p>Post body</p>
      </div>
    `]),
  });

  assert.equal(visible(h, "jane"), false);
});

test("mounting a React update card keeps its named author blocked before the avatar loads", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`<div id="post" role="listitem">
      <h2>Feed post</h2>
      <div id="author"><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></div>
      <p>Post body</p>
    </div>`]),
  });
  assert.equal(visible(h, "post"), false);

  h.document.getElementById("post").setAttribute("componentkey", "update-card-focus-post");
  await h.flush();
  assert.equal(visible(h, "post"), false);
  assert.ok(h.document.querySelector('[aria-label="Account blocked: /in/jane"]'));

  const author = h.document.getElementById("author");
  author.replaceWith(author.querySelector("a"));
  await h.flush();
  assert.equal(visible(h, "post"), false);
  assert.ok(h.document.querySelector('[aria-label="Account blocked: /in/jane"]'));
});

test("a placeholder avatar cannot displace a valid author name in the React header", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([`<div id="post" role="listitem" componentkey="update-card-focus-post">
      <h2>Feed post</h2>
      <div id="author"><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></div>
      <p>Post body</p>
    </div>`]),
  });
  assert.equal(visible(h, "post"), false);

  h.document.getElementById("author").insertAdjacentHTML("afterbegin",
    '<a href="#" aria-haspopup="dialog"><figure></figure></a>');
  await h.flush();
  assert.equal(visible(h, "post"), false);
  assert.ok(h.document.querySelector('[aria-label="Account blocked: /in/jane"]'));

  await h.storage.local.set({ hideFeed: true, blockedAccounts: [], allowedAccounts: ["/in/jane"] });
  await h.flush();
  assert.equal(visible(h, "post"), true);
});

test("ads from allowed accounts still follow the independent Ads setting", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/company/space"] },
    body: newShellFeed([reactPost("ad", { actor: "/company/space", label: "Promoted" })]),
  });

  assert.equal(visible(h, "ad"), false);
  await h.storage.local.set({ hideAds: false });
  await h.flush();
  assert.equal(visible(h, "ad"), true);
  await h.storage.local.set({ hideAds: true });
  await h.flush();
  assert.equal(visible(h, "ad"), false);
});

test("company posts links identify the same author in the popup and both feed modes", async (t) => {
  const company = "/company/Example/posts/?feedView=all";
  const h = await openFeed(t, {
    url: `https://www.linkedin.com${company}`,
    storage: { hideFeed: false },
  });
  const account = h.emitMessage("getPageAccount");
  assert.equal(account, "/company/example");
  await h.storage.local.set({ blockedAccounts: [account] });
  h.window.history.pushState({}, "", "/feed/");
  h.document.body.innerHTML = newShellFeed([
    reactPost("company", { actor: company }),
    reactPost("mention", { actor: "/in/other", content: `<p><a href="${company}">Example</a></p>` }),
  ]);
  await h.flush();
  const visibleWhenBlocked = visible(h, "company");
  assert.equal(visible(h, "mention"), true);

  await h.storage.local.remove("blockedAccounts");
  await h.flush();
  const button = h.document.querySelector('#company [aria-label="Block this account: /company/example"]');
  await h.storage.local.set({ hideFeed: true, allowedAccounts: [account] });
  await h.flush();
  assert.equal(visible(h, "mention"), false);
  assert.deepEqual({
    visibleWhenBlocked,
    hasAccountAction: Boolean(button),
    visibleWhenAllowed: visible(h, "company"),
  }, { visibleWhenBlocked: false, hasAccountAction: true, visibleWhenAllowed: true });
});

test("account edits and feed switches take effect on the open page", async (t) => {
  const h = await openFeed(t, {
    body: newShellFeed([
      reactPost("one", { actor: "/in/jane" }),
      reactPost("two", { actor: "/company/space" }),
    ]),
  });

  assert.equal(visible(h, "one"), false);
  await h.storage.local.set({ allowedAccounts: ["/in/jane"] });
  await h.flush();
  assert.equal(visible(h, "one"), true);
  assert.equal(visible(h, "two"), false);

  await h.storage.local.set({ allowedAccounts: ["/company/space"] });
  await h.flush();
  assert.equal(visible(h, "one"), false);
  assert.equal(visible(h, "two"), true);

  await h.storage.local.set({ hideFeed: false });
  await h.flush();
  assert.equal(visible(h, "one"), true);
  assert.equal(visible(h, "two"), true);

  await h.storage.local.set({ hideFeed: true });
  await h.storage.local.remove("allowedAccounts");
  await h.flush();
  assert.equal(visible(h, "one"), false);
  assert.equal(visible(h, "two"), false);
  assert.equal(h.htmlClasses().has("lf-filter-feed"), false);
});

test("late author hydration and reused cards are filtered again", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane"] },
    body: newShellFeed([reactPost("reused")]),
  });

  const post = h.document.getElementById("reused");
  assert.equal(visible(h, "reused"), false);
  post.firstElementChild.innerHTML = '<a data-view-name="feed-actor-name" href="/in/jane">Jane</a>';
  await h.flush();
  assert.equal(visible(h, "reused"), true);

  post.querySelector("a").setAttribute("href", "/in/other");
  await h.flush();
  assert.equal(visible(h, "reused"), false);

  post.parentElement.insertAdjacentHTML("beforeend", reactPost("later", { actor: "/in/jane" }));
  await h.flush();
  assert.equal(visible(h, "later"), true);
});

test("a stale initial storage read cannot overwrite a live allow-list update", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane"] },
    autoResolveGet: false,
    body: newShellFeed([
      reactPost("one", { actor: "/in/jane" }),
      reactPost("two", { actor: "/company/space" }),
    ]),
  });

  await h.storage.local.set({ allowedAccounts: ["/company/space"] });
  h.resolveInitialGet();
  await h.flush();

  assert.equal(visible(h, "one"), false);
  assert.equal(visible(h, "two"), true);
});

test("classic profile activity stays visible outside the feed route", async (t) => {
  const h = await openFeed(t, {
    url: "https://www.linkedin.com/in/jane/",
    storage: { allowedAccounts: ["/in/jane"] },
    body: `<main class="scaffold-layout__main">${emberPost("activity", "/in/other")}</main>`,
  });

  assert.equal(visible(h, "activity"), true);
  assert.equal(h.htmlClasses().has("lf-filter-feed"), false);
});

test("the full React feed hides only posts with an exact blocked primary author", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["https://de.linkedin.com/in/Jane/?trk=feed", "/company/example"] },
    body: newShellFeed([
      reactPost("person", { actor: "/in/jane" }),
      reactPost("company", { actor: "/company/example/" }),
      reactPost("similar", { actor: "/in/jane-doe" }),
      reactPost("sameSlug", { actor: "/in/example" }),
      reactPost("mention", { actor: "/in/other", content: '<p><a href="/in/jane">Jane</a></p>' }),
      reactPost("quote", {
        actor: "/in/other",
        content: '<blockquote><a data-view-name="feed-actor-name" href="/in/jane">Jane</a></blockquote>',
      }),
      reactPost("unknown"),
    ]),
  });

  for (const id of ["person", "company"]) assert.equal(visible(h, id), false, id);
  for (const id of ["similar", "sameSlug", "mention", "quote", "unknown"]) {
    assert.equal(visible(h, id), true, id);
  }
});

test("blocking overrides an allowed account until it is removed from the block list", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane"], blockedAccounts: ["/in/jane"] },
    body: newShellFeed([
      reactPost("jane", { actor: "/in/jane" }),
      reactPost("other", { actor: "/in/other" }),
    ]),
  });
  assert.equal(visible(h, "jane"), false);
  assert.equal(visible(h, "other"), false);

  await h.storage.local.set({ hideFeed: false });
  assert.equal(visible(h, "jane"), false);
  assert.equal(visible(h, "other"), true);

  await h.storage.local.set({ hideFeed: true });
  await h.storage.local.remove("blockedAccounts");
  assert.equal(visible(h, "jane"), true);
  assert.equal(visible(h, "other"), false);
});

test("classic blocking hides the outer post and stops applying when navigating to a profile", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/company/example"] },
    body: `<main class="scaffold-layout__main">
      ${emberPost("blocked", "/company/example", '<div id="nested" class="feed-shared-update-v2">Nested content</div>')}
      ${emberPost("visible", "/company/example-partner")}
    </main>`,
  });
  assert.equal(visible(h, "blocked"), false);
  assert.equal(visible(h, "nested"), false);
  assert.equal(visible(h, "visible"), true);

  h.window.history.pushState({}, "", "/company/example/");
  h.window.dispatchEvent(new h.window.PopStateEvent("popstate"));
  await h.flush();
  assert.equal(visible(h, "blocked"), true);
});

test("blocked posts are reevaluated when an author appears or a card is reused", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([reactPost("reused")]),
  });
  const post = h.document.getElementById("reused");
  assert.equal(visible(h, "reused"), true);

  post.firstElementChild.innerHTML = '<a data-view-name="feed-actor-name" href="/in/jane">Jane</a>';
  await h.flush();
  assert.equal(visible(h, "reused"), false);

  post.querySelector("a").setAttribute("href", "/in/other");
  post.parentElement.insertAdjacentHTML("beforeend", reactPost("later", { actor: "/in/jane" }));
  await h.flush();
  assert.equal(visible(h, "reused"), true);
  assert.equal(visible(h, "later"), false);
});

test("a post reused after detachment is filtered by its new author", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: newShellFeed([reactPost("reused", { actor: "/in/other" })]),
  });
  const post = h.document.getElementById("reused");
  const feed = post.parentElement;
  assert.equal(visible(h, "reused"), true);

  feed.remove();
  await h.flush();
  post.querySelector("a").setAttribute("href", "/in/jane");
  post.setAttribute("data-lazy-mount-id", "next");
  h.document.body.append(feed);
  await h.flush();

  assert.equal(visible(h, "reused"), false);
  assert.ok(post.querySelector('[aria-label="Account blocked: /in/jane"]'));
});

test("replacing a card's layout classes preserves account filtering", async (t) => {
  const h = await openFeed(t, {
    storage: { allowedAccounts: ["/in/jane", "/in/john"], blockedAccounts: ["/in/john"] },
    body: newShellFeed([reactPost("allowed", { actor: "/in/jane" }), reactPost("blocked", { actor: "/in/john" })]),
  });
  await h.flush();
  h.document.getElementById("allowed").className = "expanded";
  h.document.getElementById("blocked").classList.remove("lf-blocked-post");
  await h.flush();
  assert.equal(visible(h, "allowed"), true);
  assert.equal(visible(h, "blocked"), false);
  assert.equal(h.pendingFrames(), 0);
});

test("unblocking restores a classic post whose outer wrapper gained an activity ID", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: `<main class="scaffold-layout__main"><article>
      <div id="post" class="feed-shared-update-v2">
        <a class="update-components-actor__meta-link" href="/in/jane">Jane</a>
      </div>
    </article></main>`,
  });
  assert.equal(visible(h, "post"), false);
  h.document.querySelector("article").setAttribute("data-id", "urn:li:activity:1");
  await h.flush();
  await h.storage.local.remove("blockedAccounts");
  await h.flush();
  assert.equal(visible(h, "post"), true);
});

test("a classic post is filtered when hydration marks its existing author link", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    body: `<main class="scaffold-layout__main">
      <article id="post" data-urn="urn:li:activity:1">
        <div class="update-components-actor"><a href="/in/jane">Jane</a></div>
      </article>
    </main>`,
  });
  assert.equal(visible(h, "post"), true);

  h.document.querySelector("#post a").classList.add("update-components-actor__meta-link");
  await h.flush();

  assert.equal(visible(h, "post"), false);
});

test("a stale initial read cannot overwrite a live block-list update", async (t) => {
  const h = await openFeed(t, {
    storage: { hideFeed: false, blockedAccounts: ["/in/jane"] },
    autoResolveGet: false,
    body: newShellFeed([
      reactPost("jane", { actor: "/in/jane" }),
      reactPost("other", { actor: "/in/other" }),
    ]),
  });
  await h.storage.local.set({ blockedAccounts: ["/in/other"] });
  h.resolveInitialGet();
  await h.flush();
  assert.equal(visible(h, "jane"), true);
  assert.equal(visible(h, "other"), false);
});
