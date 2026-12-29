// LinkedIn Focus content script.
// Applies lf-* classes on <html> from storage and flags ads/news via JS where
// no stable CSS anchor exists.
//
// LinkedIn is mid-migration between two shells (verified 2026-07):
//   - New React shell (#root, data-testid anchors): feed, profiles
//   - Classic Ember shell (#global-nav, semantic classes): messaging
// Both selector sets are kept; whichever shell is served, one of them matches.

const api = globalThis.browser ?? globalThis.chrome;

// TOGGLE_DEFAULTS comes from shared.js (loaded first via the manifest js array).

const CLASS_MAP = {
  hideFeed: "lf-hide-feed",
  hideAds: "lf-hide-ads",
  hideNews: "lf-hide-news",
  hideBadges: "lf-hide-badges",
};

// Debug: localStorage.setItem('lfDebug','1') in any console, OR window.__lfDebug = true
// — the latter only from the extension's content-script context (console context
// dropdown in Web Inspector); the page world's window is a different object.
function debugEnabled() {
  try {
    return window.__lfDebug === true || localStorage.getItem("lfDebug") === "1";
  } catch (_) {
    return window.__lfDebug === true;
  }
}
function log(...args) {
  if (debugEnabled()) console.log("[LinkedIn Focus]", ...args);
}

const currentState = { ...TOGGLE_DEFAULTS };
const accountLists = Object.fromEntries(ACCOUNT_LIST_KEYS.map((list) => [list, new Set()]));
const SETTING_KEYS = Object.keys(SETTINGS_DEFAULTS);

// Classic shell reuses .scaffold-layout__main on profile/messaging pages, so the
// feed rule there must be scoped to the feed route. The new shell needs no
// scoping: [data-testid="mainFeed"] only exists on the feed.
const FEED_PATHS = new Set(["/", "/feed", "/feed/"]);

function isFeedPage() {
  return FEED_PATHS.has(location.pathname);
}

function applyState() {
  const root = document.documentElement;
  for (const [key, cls] of Object.entries(CLASS_MAP)) {
    root.classList.toggle(cls, currentState[key]);
  }
  root.classList.toggle("lf-feed-page", isFeedPage());
  updateFeed();
  syncLinkPrivacy();
}

// ---- Promoted-post detection ----------------------------------------------

// React uses standalone labels. Classic headers can also contain metadata.
const LABELS = new Set(["Anzeige", "Promoted", "Gesponsert", "Sponsored"]);
const PROMOTED_RE = /\b(promoted|gesponsert|sponsored|anzeige)\b/i;
const NEW_FEED_ITEMS = '[data-testid="mainFeed"] > *';

// The observer watches these classes so it can recheck posts that hydrate in place.
const CLASSIC_MARKUP = {
  feedClass: "scaffold-layout__main",
  postClass: "feed-shared-update-v2",
  actorClass: "update-components-actor",
  metaClass: "update-components-actor__meta",
  subDescriptionClass: "update-components-actor__sub-description",
  descriptionClass: "update-components-actor__description",
  actorLinkClasses: [
    "update-components-actor__meta-link",
    "feed-shared-actor__container-link",
  ],
  quoteClasses: [
    "update-components-mini-update-v2",
    "feed-shared-update-v2__reshared-content",
  ],
};
const CLASSIC_MARKUP_CLASSES = Object.values(CLASSIC_MARKUP).flat();

const CLASSIC_POST_SELECTOR = [
  '[data-id^="urn:li:activity:"]',
  '[data-urn^="urn:li:activity:"]',
  `div.${CLASSIC_MARKUP.postClass}`,
].join(",");

const CLASSIC_HEADER_SELECTOR = [
  CLASSIC_MARKUP.metaClass, CLASSIC_MARKUP.subDescriptionClass, CLASSIC_MARKUP.descriptionClass,
].map((name) => `.${name}`).join(",");
const QUOTED_POST = ["blockquote", ...CLASSIC_MARKUP.quoteClasses.map((name) => `.${name}`)].join(", ");

// A reshared card can itself be scanned as a post. Only exclude quotes inside it.
function insideQuote(post, element) {
  const quote = element.closest(QUOTED_POST);
  return quote && quote !== post && post.contains(quote);
}

// The checked-memo lives in the isolated world, not in the DOM: an attribute on
// the post would be readable AND writable by the page, which could pin it to
// skip the scan (ad survives) or freeze an lf-ad flag onto an organic post.
// Store the last checked identity (activity urn / mount id) so a recycled
// container cannot keep its old ad marker. The observer dirties the entry
// when the contents change and keeps the identity for the next scan.
const checked = new WeakMap();

function markAd(post, id, shell) {
  const previous = checked.get(post);
  if (previous?.id === id && previous.shell === shell && !previous.dirty) return;
  const classic = shell === "new shell" ? null : classicAdLabel(post);
  const react = shell === "classic" || classic ? null : newShellAdLabel(post);
  const label = classic || react;
  // Body text in a mixed card does not mean its classic header has loaded.
  const awaitingHeader = shell === "mixed" && previous?.classicAd && classic === null;
  if ((classic === null && react === null) || (awaitingHeader && !react)) {
    // Keep a known ad hidden while the page rebuilds its header and classes.
    const samePost = previous?.id === id;
    post.classList.toggle("lf-ad", samePost && previous.isAd);
    if (!samePost) checked.delete(post);
    return;
  }
  const isAd = Boolean(label);
  checked.set(post, { id, shell, isAd, classicAd: Boolean(classic), dirty: false });
  post.classList.toggle("lf-ad", isAd);
  if (label) log(`ad (${shell}):`, label);
}

// Preserve words split across inline elements, but evaluate nested headers separately.
function classicHeaderText(header) {
  if (!header.querySelector(CLASSIC_HEADER_SELECTOR)) return header.textContent.trim();
  const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
  let text = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    text += node.parentElement.closest(CLASSIC_HEADER_SELECTOR) === header ? node.data : " ";
  }
  return text.trim();
}

// Label finders return null before hydration and undefined for organic posts.
function classicAdLabel(post) {
  const headers = [...post.querySelectorAll(CLASSIC_HEADER_SELECTOR)]
    .filter((header) => header.closest(CLASSIC_POST_SELECTOR) === post && !insideQuote(post, header));
  if (!headers.length) return null;
  for (const header of headers) {
    const text = classicHeaderText(header);
    if (!PROMOTED_RE.test(text)) continue;
    // The description can be a job title such as "Sponsored Content Manager".
    if (header.classList.contains(CLASSIC_MARKUP.descriptionClass)) {
      const fields = text.split(/[·•]/).map((field) => field.trim());
      if (!fields.some((field) => PROMOTED_RE.exec(field)?.[0] === field)) continue;
    }
    return text.slice(0, 60);
  }
}

function newShellAdLabel(post) {
  const leaves = post.querySelectorAll("p, span");
  if (!leaves.length) return null;
  for (const el of leaves) {
    if (el.childElementCount !== 0) continue;
    const text = el.textContent.trim();
    if (!LABELS.has(text) || insideQuote(post, el)) continue;
    // Classic cards can share a React wrapper. Their headers belong to the
    // individual cards and are already checked by classicAdLabel.
    const header = el.closest(CLASSIC_HEADER_SELECTOR);
    if (header && post.contains(header.closest(CLASSIC_POST_SELECTOR))) continue;
    const paragraph = el.closest("p");
    if (!paragraph || paragraph.textContent.trim() === text) return text;
  }
  return undefined;
}

function activityId(post) {
  return post.getAttribute("data-id") || post.getAttribute("data-urn");
}

function markAdsClassic() {
  for (const post of document.querySelectorAll(CLASSIC_POST_SELECTOR)) {
    // The React scan owns direct feed children, even if they have an activity ID.
    if (post.matches(NEW_FEED_ITEMS)) continue;
    markAd(post, activityId(post) || "1", "classic");
  }
}

function markAdsNewShell() {
  // Post wrapper = direct child of the feed container. Not filtered on
  // [data-lazy-mount-id] so the marker survives if that internal attribute
  // is renamed; non-post children simply never grow text and are skipped.
  for (const post of document.querySelectorAll(NEW_FEED_ITEMS)) {
    const mount = post.getAttribute("data-lazy-mount-id");
    if (post.matches(CLASSIC_POST_SELECTOR)) {
      const activity = activityId(post);
      const id = activity && mount ? `${activity}/${mount}` : activity || mount || "1";
      markAd(post, id, "mixed");
    } else {
      markAd(post, mount || "1", "new shell");
    }
  }
}

// Match the outer post's actor header. Links in the post text, comments or
// quoted content are not evidence of authorship.
const REACT_POST_CARD = '[role="listitem"][componentkey^="update-card-focus"]';
const REACT_ACTOR_AVATAR = 'a[href][aria-haspopup="dialog"]:has(figure)';
const NEW_ACTOR_LINK = 'a[data-view-name="feed-actor-name"][href]';
const CLASSIC_ACTOR_LINK = CLASSIC_MARKUP.actorLinkClasses.map((name) => `a.${name}[href]`).join(", ");
const HEADER_ACTOR_LINK = `${NEW_ACTOR_LINK}, ${CLASSIC_ACTOR_LINK}`;
const CLASSIC_FEED_ITEMS = `:is(.${CLASSIC_MARKUP.feedClass}, [data-testid="mainFeed"]) :is(${CLASSIC_POST_SELECTOR})`;
const postAccounts = new WeakMap();
const postActions = new WeakMap();
let activePosts = new Set();

function findReactCard(post) {
  return post.matches(REACT_POST_CARD) ? post : findUnquoted(post, REACT_POST_CARD);
}

function findReactActor(post) {
  const card = findReactCard(post);
  if (!card) {
    const link = findUnquoted(post, NEW_ACTOR_LINK);
    if (!link && post.matches(CLASSIC_POST_SELECTOR)) return findClassicActor(post);
    return accountForLink(link);
  }

  // A social activity banner can precede the author, separated by a rule.
  // Inspect the author header only, before the post body and comments.
  const header = findUnquoted(card, "h2")?.nextElementSibling;
  let separator = header?.nextElementSibling;
  // The banner may have received buttons before the author header loaded.
  if (separator && separator === postActions.get(post)?.container) separator = separator.nextElementSibling;
  if (separator?.matches('hr[role="presentation"]')) return accountInHeader(separator.nextElementSibling);
  if (separator?.matches("hr")) {
    // A plain rule can also start the body. Only a named author can move
    // the controls past it, never a commenter's avatar.
    const named = accountInHeader(header, [HEADER_ACTOR_LINK]) ??
      accountInHeader(separator.nextElementSibling, [HEADER_ACTOR_LINK]);
    if (named) return named;
  }
  return accountInHeader(header);
}

function accountInHeader(header, selectors = [REACT_ACTOR_AVATAR, HEADER_ACTOR_LINK]) {
  if (!header || header.closest(QUOTED_POST)) return null;
  // Avatar links can start as placeholders. Only use a fallback in this header.
  for (const selector of selectors) {
    if (header.matches(selector)) return accountForLink(header);
    for (const link of header.querySelectorAll(selector)) {
      if (link.closest(QUOTED_POST)) continue;
      const account = accountForLink(link, header);
      if (account) return account;
    }
  }
  return null;
}

function findClassicActor(post) {
  const link = findUnquoted(post, CLASSIC_ACTOR_LINK);
  return accountForLink(link, link?.closest(`.${CLASSIC_MARKUP.actorClass}`) ?? link);
}

function findUnquoted(root, selector) {
  return [...root.querySelectorAll(selector)].find((element) => !element.closest(QUOTED_POST));
}

function accountForLink(link, anchor = link) {
  const path = accountPath(link?.getAttribute("href"), { allowSubpages: true });
  return path ? { path, anchor } : null;
}

function renderPostActions(actions) {
  for (const [list, button] of Object.entries(actions.buttons)) {
    const included = accountLists[list].has(actions.path);
    button.disabled = actions.pending || included;
    const label = !included && actions.failedList === list
      ? ACCOUNT_LISTS[list].retryLabel
      : accountActionLabel(list, included);
    if (button.textContent !== label) {
      button.textContent = label;
      button.setAttribute("aria-label", `${label}: ${decodeURIComponent(actions.path)}`);
    }
  }
}

async function addPostAccount(event, list, actions, post, findActor) {
  // The page can dispatch clicks on injected buttons. Save only on a real user
  // action and recheck the author in case LinkedIn has recycled the card.
  const button = actions.buttons[list];
  if (!event.isTrusted || button.disabled || currentState.hideFeed || !isFeedPage()) return;
  const account = findActor(post);
  if (account?.path !== actions.path || account.anchor.nextElementSibling !== actions.container) return;
  if (button.parentElement !== actions.container) return;
  event.stopPropagation();
  actions.pending = true;
  actions.failedList = null;
  renderPostActions(actions);
  try {
    await changeAccountList(api, list, actions.path, true);
    await refreshState();
  } catch (e) {
    actions.failedList = list;
    log("account update failed", e);
  } finally {
    actions.pending = false;
    renderPostActions(actions);
  }
}

function updatePostActions(post, account, findActor) {
  let actions = postActions.get(post);
  if (actions && (actions.path !== account?.path || actions.anchor !== account.anchor ||
      actions.findActor !== findActor)) {
    actions.container.remove();
    postActions.delete(post);
    actions = null;
  }
  if (!account) return;
  if (!actions) {
    const container = document.createElement("div");
    container.className = "lf-post-account-actions";
    const newActions = { ...account, findActor, container, buttons: {}, pending: false, failedList: null };
    for (const list of ACCOUNT_LIST_KEYS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "lf-post-account";
      button.addEventListener("click", (event) => addPostAccount(event, list, newActions, post, findActor));
      newActions.buttons[list] = button;
      container.append(button);
    }
    postActions.set(post, newActions);
    actions = newActions;
  }
  renderPostActions(actions);
  if (actions.anchor.nextElementSibling !== actions.container) actions.anchor.after(actions.container);
}

function updatePost(post, findActor, filtering) {
  if (postAccounts.get(post)?.findActor !== findActor) {
    postAccounts.set(post, { findActor, account: findActor(post) });
  }
  const { account } = postAccounts.get(post);
  if (filtering) post.classList.toggle("lf-allowed-post", accountLists.allowedAccounts.has(account?.path));
  post.classList.toggle("lf-blocked-post", accountLists.blockedAccounts.has(account?.path));
  if (!currentState.hideFeed) updatePostActions(post, account, findActor);
}

function updateFeed() {
  const feedPage = isFeedPage();
  const filtering = feedPage && currentState.hideFeed && accountLists.allowedAccounts.size > 0;
  const posts = new Set();
  if (filtering || (feedPage && !currentState.hideFeed)) {
    for (const post of document.querySelectorAll(NEW_FEED_ITEMS)) {
      posts.add(post);
      updatePost(post, findReactActor, filtering);
    }
    for (const post of document.querySelectorAll(CLASSIC_FEED_ITEMS)) {
      if (posts.has(post) || post.parentElement.closest(CLASSIC_FEED_ITEMS)) continue;
      // A plain layout wrapper can hold several independent classic posts.
      // A React card already owns its nested content and account actions.
      const item = post.closest(NEW_FEED_ITEMS);
      if (item && (postAccounts.get(item)?.account || findReactCard(item))) continue;
      posts.add(post);
      updatePost(post, findClassicActor, filtering);
    }
  }
  // Hydration can move the post identity between an outer and inner wrapper.
  for (const post of activePosts) {
    if (posts.has(post)) continue;
    post.classList.remove("lf-allowed-post", "lf-blocked-post");
    updatePostActions(post, null);
    postAccounts.delete(post);
  }
  activePosts = posts;
  document.documentElement.classList.toggle("lf-filter-feed", filtering);
}

// ---- News-module detection (new shell) ------------------------------------

// The right-rail modules (news box, daily games) have no stable attribute of
// their own; find their header text and mark the enclosing component. Classic
// shell is handled purely in CSS. Scans are cheap (asides are small) and
// classList.add is idempotent, so no checked-flag is needed.
const GAME_HEADINGS = ["Spiel des Tages", "Today's games"];
const NEWS_MARKERS = ["LinkedIn News", ...GAME_HEADINGS];
// Outside the home feed this heading can refer to the messaging panel.
const FEED_NEWS_MARKERS = [...NEWS_MARKERS, "LinkedIn Nachrichten"];
let markedNews = new Map();

function newsText(node) {
  return node.textContent.replace(/\s+/g, " ").replace(/’/g, "'").trim();
}

// News box: enclosing componentkey ancestor. Games box has none; there the
// header <p> sits directly in the module container. closest() is unbounded, so
// discard matches at/above the aside — otherwise lf-news could land on a
// page-level wrapper and hide far more than the card. Consumes `pending`: each
// marker is matched at most once.
function findMarkedModules(aside, pending) {
  const mods = [];
  const walker = document.createTreeWalker(aside, NodeFilter.SHOW_TEXT);
  while (walker.nextNode() && pending.length) {
    const parent = walker.currentNode.parentElement;
    if (parent.closest("aside") !== aside) continue;
    // Inline links and emphasis can split a single title across text nodes.
    const heading = parent.closest('p, h1, h2, h3, h4, h5, h6, [role="heading"]');
    const marker = newsText(heading ?? walker.currentNode);
    const index = pending.indexOf(marker);
    if (index === -1) continue;
    const el = heading ?? parent;
    let mod = el.closest("[componentkey]");
    // A daily games box can sit inside a keyed layout shared with other
    // widgets. The title and game links together identify its own container.
    const hasGameLinks = GAME_HEADINGS.includes(marker) && el.parentElement.querySelector('a[href*="/games/"]');
    if (!mod || mod === aside || !aside.contains(mod) || (mod !== el && hasGameLinks)) mod = el.parentElement;
    if (mod && mod !== aside && aside.contains(mod)) {
      pending.splice(index, 1);
      mods.push({ mod, marker });
    }
  }
  return mods;
}

function hasText(node) {
  return node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0;
}

// News and games share one visual card; hiding the modules individually leaves
// an empty card shell. Hide their common ancestor only if the modules account
// for the whole card.
function containsOnlyModules(element, modules) {
  if (modules.has(element)) return true;
  return element.children.length > 0 && Array.from(element.childNodes).every((child) => {
    if (child.nodeType === Node.ELEMENT_NODE) return containsOnlyModules(child, modules);
    return !hasText(child);
  });
}

function collapseToSharedCard(mods, aside) {
  if (mods.length <= 1) return mods;
  let lca = mods[0].mod;
  while (lca !== aside && !mods.every(({ mod }) => lca.contains(mod))) {
    lca = lca.parentElement;
  }
  const modules = new Set(mods.map(({ mod }) => mod));
  if (lca === aside || lca.querySelector("iframe") || !containsOnlyModules(lca, modules)) return mods;
  return [{ mod: lca, marker: "news+games card" }];
}

// Climb single-child wrappers so no padded empty shell stays visible.
function outermostSingleChildWrapper(mod, aside) {
  while (
    mod.parentElement &&
    mod.parentElement !== aside &&
    mod.parentElement.children.length === 1 &&
    !Array.from(mod.parentElement.childNodes).some(hasText)
  ) {
    mod = mod.parentElement;
  }
  return mod;
}

function reconcileRailMarkers(previous, targets, className) {
  for (const [target, marker] of targets) {
    if (target.classList.contains(className)) continue;
    target.classList.add(className);
    if (marker) log("right-rail module marked:", marker);
  }
  for (const target of previous.keys()) {
    if (!targets.has(target)) target.classList.remove(className);
  }
  return targets;
}

function markNews() {
  const targets = new Map();
  const markers = isFeedPage() ? FEED_NEWS_MARKERS : NEWS_MARKERS;
  for (const aside of document.querySelectorAll("aside")) {
    const text = newsText(aside);
    const pending = markers.filter((m) => text.includes(m));
    if (!pending.length) continue;
    const mods = collapseToSharedCard(findMarkedModules(aside, pending), aside);
    for (const { mod, marker } of mods) {
      const target = outermostSingleChildWrapper(mod, aside);
      if (!targets.has(target)) targets.set(target, marker);
    }
  }
  markedNews = reconcileRailMarkers(markedNews, targets, "lf-news");
}

// LinkedIn promotes its own puzzle in a separate card, not a sponsored
// feed post. Reuse the rail boundary and wrapper logic, so adjacent cards
// (including News) are not hidden by the Ads toggle.
let markedPuzzles = new Map();

function markPuzzlePromos() {
  const targets = new Map();
  if (isFeedPage()) {
    for (const mod of document.querySelectorAll('aside [componentkey="feedRightNavGamesComponentRef"]')) {
      targets.set(outermostSingleChildWrapper(mod, mod.closest("aside")), null);
    }
  }
  markedPuzzles = reconcileRailMarkers(markedPuzzles, targets, "lf-puzzle-promo");
}

// ---- External links --------------------------------------------------------

const CAMPAIGN_KEYS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id",
  "utm_source_platform", "utm_creative_format", "utm_marketing_tactic",
  "gclid", "dclid", "fbclid", "msclkid", "gbraid", "wbraid",
]);
const SIGNED_OR_AUTH_KEYS = new Set([
  "sig", "signature", "x-amz-signature", "x-goog-signature", "policy", "key-pair-id", "hmac",
  "token", "access_token", "id_token", "auth", "code", "state", "client_id", "redirect_uri",
  "oauth_signature", "samlrequest", "samlresponse", "relaystate",
]);

function cleanCampaignQuery(href, url) {
  if (!url.search || url.username || url.password) return href;
  for (const key of url.searchParams.keys()) {
    if (SIGNED_OR_AUTH_KEYS.has(key.toLowerCase())) return href;
  }

  // Serializing URLSearchParams would rewrite unrelated escapes, spaces and
  // flag parameters. Remove only matching pairs from the original text.
  const start = href.indexOf("?");
  const end = href.indexOf("#");
  if (start < 0 || (end !== -1 && end < start)) return href;
  const fragment = end === -1 ? "" : href.slice(end);
  const pairs = href.slice(start + 1, end === -1 ? undefined : end).split("&");
  const kept = pairs.filter((pair) => {
    // Browsers discard literal tabs and line breaks before parsing a URL.
    const key = pair.split("=", 1)[0].replace(/[\t\n\r]/g, "");
    try {
      return !CAMPAIGN_KEYS.has(decodeURIComponent(key).toLowerCase());
    } catch {
      return true;
    }
  });
  if (kept.length === pairs.length) return href;
  return href.slice(0, start) + (kept.length ? "?" + kept.join("&") : "") + fragment;
}

function externalWebURL(href) {
  if (!href) return null;
  try {
    const url = new URL(href, document.baseURI);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.replace(/\.$/, "");
    if (host === location.hostname || host === "linkedin.com" || host.endsWith(".linkedin.com")) return null;
    return url;
  } catch {
    return null;
  }
}

// Keep originals in the isolated world. A recycled link may have a new URL
// or policy from the page, so restore only values we still own.
const linkEdits = new WeakMap();
const linkRoots = new Map();
const linkObservation = {
  subtree: true, childList: true, attributes: true,
  attributeFilter: ["href", "referrerpolicy", "contenteditable"],
};

// closest() and document observers stop at shadow boundaries. Remember the
// editor state of each activated component so moving a host can undo edits.
function observeEditorContext(element) {
  if (element.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  const root = element.getRootNode();
  if (!(root instanceof ShadowRoot)) return false;
  const editing = observeEditorContext(root.host);
  if (!linkRoots.has(root)) {
    linkRoots.set(root, editing);
    linkObserver.observe(root, linkObservation);
  }
  return editing;
}

function updateLink(link) {
  const saved = linkEdits.get(link);
  if (!saved && (!link.isConnected || !link.hasAttribute("href"))) return;
  const current = link.getAttribute("href");
  const policy = link.getAttribute("referrerpolicy");
  const href = saved && current === saved.cleaned ? saved.href : current;
  const originalPolicy = saved?.hidden && policy === "no-referrer" ? saved.policy : policy;
  // Never rewrite links inside a draft post or a message being composed.
  const url = link.isConnected && (currentState.cleanLinks || currentState.hideReferrer) &&
    !observeEditorContext(link) && externalWebURL(href);
  const cleaned = url && currentState.cleanLinks ? cleanCampaignQuery(href, url) : href;
  const hidden = Boolean(url && currentState.hideReferrer);
  const nextPolicy = hidden ? "no-referrer" : originalPolicy;

  if (cleaned !== href || hidden) {
    linkEdits.set(link, { href, cleaned, hidden, policy: originalPolicy });
  } else {
    linkEdits.delete(link);
  }
  if (current !== cleaned) link.setAttribute("href", cleaned);
  if (policy !== nextPolicy) {
    if (nextPolicy === null) link.removeAttribute("referrerpolicy");
    else link.setAttribute("referrerpolicy", nextPolicy);
  }
}

function updateLinkTree(node) {
  if (node.nodeType !== Node.ELEMENT_NODE && !(node instanceof ShadowRoot)) return;
  if (node.matches?.("a, area")) updateLink(node);
  for (const link of node.querySelectorAll("a, area")) updateLink(link);
}

function applyLinkChanges(changes, activatedLink) {
  // A page write supersedes our edit even if the value is identical. Release
  // ownership before a subtree scan can rewrite the same link again.
  for (const { target, attributeName } of changes) {
    const saved = linkEdits.get(target);
    if (!saved) continue;
    if (attributeName === "href") saved.cleaned = undefined;
    if (attributeName === "referrerpolicy") saved.hidden = false;
  }
  for (const change of changes) {
    if (change.type === "attributes") {
      if (change.attributeName === "contenteditable") updateLinkTree(change.target);
      else if (change.target.matches("a, area")) updateLink(change.target);
      continue;
    }
    for (const node of change.addedNodes) updateLinkTree(node);
    for (const node of change.removedNodes) updateLinkTree(node);
  }
  if (activatedLink) updateLink(activatedLink);
  let detached = false;
  for (const [root, wasEditing] of linkRoots) {
    if (!root.host.isConnected) {
      updateLinkTree(root);
      linkRoots.delete(root);
      detached = true;
      continue;
    }
    const editing = observeEditorContext(root.host);
    if (editing === wasEditing) continue;
    linkRoots.set(root, editing);
    updateLinkTree(root);
  }
  // Only our own synchronous writes have been queued during this pass.
  linkObserver.takeRecords();
  if (detached) {
    linkObserver.disconnect();
    observeLinkTrees();
  }
}

const linkObserver = new MutationObserver((changes) => applyLinkChanges(changes));

function observeLinkTrees() {
  linkObserver.observe(document.documentElement, linkObservation);
  for (const root of linkRoots.keys()) linkObserver.observe(root, linkObservation);
}

// Handle links inserted and activated in the same task, before the observer runs.
function protectActivatedLink(event) {
  const link = event.composedPath().find((node) => node.matches?.("a, area"));
  if (link) applyLinkChanges(linkObserver.takeRecords(), link);
}

let linkOptions = { cleanLinks: false, hideReferrer: false };
function syncLinkPrivacy() {
  const { cleanLinks, hideReferrer } = currentState;
  if (linkOptions.cleanLinks === cleanLinks && linkOptions.hideReferrer === hideReferrer) return;
  linkOptions = { cleanLinks, hideReferrer };
  const enabled = cleanLinks || hideReferrer;
  applyLinkChanges(linkObserver.takeRecords());
  linkObserver.disconnect();
  updateLinkTree(document.documentElement);
  for (const root of linkRoots.keys()) updateLinkTree(root);
  if (enabled) observeLinkTrees();
  else linkRoots.clear();
  for (const type of ["click", "auxclick", "contextmenu"]) {
    if (enabled) document.addEventListener(type, protectActivatedLink, true);
    else document.removeEventListener(type, protectActivatedLink, true);
  }
}

// ---- Scan scheduling -------------------------------------------------------

let scheduled = false;
function scheduleScan() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    if (currentState.hideAds) {
      // A route change may reuse a card for content outside either feed.
      for (const post of document.querySelectorAll(".lf-ad")) {
        if (!checked.has(post) || post.matches(CLASSIC_POST_SELECTOR) || post.matches(NEW_FEED_ITEMS)) continue;
        post.classList.remove("lf-ad");
        checked.delete(post);
      }
      markAdsClassic();
      markAdsNewShell();
    }
    applyState(); // path may have changed via SPA nav
    if (currentState.hideNews) markNews();
    if (currentState.hideAds || currentState.hideNews || markedPuzzles.size) markPuzzlePromos();
  });
}

// Only successful reads supersede earlier ones. Live changes take precedence
// over every pending snapshot, but only for the settings they actually change.
let settingsRevision = 0;
const appliedRevision = new Map();

function updateSetting(key, value, revision) {
  if (revision < (appliedRevision.get(key) ?? 0)) return;
  appliedRevision.set(key, revision);
  if (Object.hasOwn(TOGGLE_DEFAULTS, key)) {
    currentState[key] = coerce(key, value);
  } else {
    accountLists[key] = new Set(normalizeAccounts(value));
  }
}

async function refreshState() {
  const revision = ++settingsRevision;
  try {
    const stored = await api.storage.local.get(SETTINGS_DEFAULTS);
    for (const key of SETTING_KEYS) updateSetting(key, stored[key], revision);
    applyState();
    scheduleScan();
  } catch (e) {
    log("storage read failed", e);
  }
}

// Live toggle: popup writes storage.local, every tab reacts here.
api.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  const revision = ++settingsRevision;
  let touched = false;
  for (const key of SETTING_KEYS) {
    const change = changes[key];
    if (!change) continue;
    updateSetting(key, change.newValue, revision);
    touched = true;
  }
  if (touched) {
    applyState(); // immediately, no one-frame FOUC on toggle
    scheduleScan(); // markers may need to (re)run, e.g. hideAds just turned on
  }
});

// SPA navigation: LinkedIn swaps content without full reload. Patching
// history.pushState would be useless here — content scripts run in an isolated
// world, so the page's own pushState calls never hit a patched copy. Route
// changes are picked up by the MutationObserver below, including when a
// cached panel is shown without replacing its nodes. popstate covers history.
window.addEventListener("popstate", scheduleScan);
const NAVIGATION_ATTRIBUTES = ["hidden", "aria-hidden", "aria-current"];

// Apply defaults synchronously at document_start (no FOUC), then reconcile with storage.
applyState();

const FILTER_CLASSES = [
  ...Object.values(CLASS_MAP), "lf-feed-page", "lf-filter-feed", "lf-allowed-post",
  "lf-blocked-post", "lf-ad", "lf-news", "lf-puzzle-promo",
];

function invalidatePost(element) {
  const adCheck = checked.get(element);
  if (adCheck) adCheck.dirty = true;
  postAccounts.delete(element);
}

const observer = new MutationObserver((mutations) => {
  let needsScan = document.documentElement.classList.contains("lf-feed-page") !== isFeedPage();
  for (const { target, attributeName, oldValue, removedNodes } of mutations) {
    if (NAVIGATION_ATTRIBUTES.includes(attributeName)) continue;
    if (attributeName === "class") {
      // Replacing className can drop a filter even when the content is unchanged.
      const previous = new Set((oldValue ?? "").split(/\s+/));
      const markupChanged = CLASSIC_MARKUP_CLASSES.some((name) =>
        previous.has(name) !== target.classList.contains(name));
      const filterLost = FILTER_CLASSES.some((name) => previous.has(name) && !target.classList.contains(name));
      if (!markupChanged && !filterLost) continue;
    }
    // Changes made while a card is detached are invisible to this observer.
    for (const node of removedNodes) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
      do {
        invalidatePost(walker.currentNode);
      } while (walker.nextNode());
    }
    needsScan = true;
    let element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
    for (; element; element = element.parentElement) {
      invalidatePost(element);
    }
  }
  if (needsScan) scheduleScan();
});
observer.observe(document.documentElement, {
  childList: true,
  characterData: true,
  attributes: true,
  attributeOldValue: true,
  attributeFilter: [
    "data-testid", "data-id", "data-urn", "data-lazy-mount-id", "componentkey", "data-view-name",
    "href", "role", "aria-haspopup", "class", ...NAVIGATION_ATTRIBUTES,
  ],
  subtree: true,
});

// Catch up with changes a background tab may have missed.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshState();
});
api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message === REFRESH_SETTINGS) refreshState();
  if (message === GET_PAGE_ACCOUNT) {
    sendResponse(accountPath(location.href, { allowSubpages: true }));
  }
});
refreshState();
