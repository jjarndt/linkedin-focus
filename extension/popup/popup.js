const api = globalThis.browser ?? globalThis.chrome;

// Load the bundled English wording. Every write requires a non-empty message:
// getMessage() returns "" for an unknown key, and blanking a <label> would
// leave a checkbox with no clickable text. A missing translation therefore
// degrades to English rather than to an empty popup.
function localize() {
  const i18n = api?.i18n;
  if (!i18n?.getMessage) return;

  for (const el of document.querySelectorAll("[data-i18n]")) {
    const message = i18n.getMessage(el.dataset.i18n);
    if (message) el.textContent = message;
  }
}

async function messageActiveTab(message) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) return api.tabs.sendMessage(tab.id, message);
}

function notifyActiveTab() {
  messageActiveTab(REFRESH_SETTINGS).catch(() => {
    // There may be no receiver if the active tab is outside LinkedIn.
  });
}

// Dynamic rules persist across restarts. Read the browser's rules directly so
// a failed update cannot leave a separate preference claiming protection.
const TRACKING_RULES = [
  [1, "||px.ads.linkedin.com^"],
  [2, "||snap.licdn.com/li.lms-analytics/"],
  [3, "||linkedin.com/litms/utag/"],
  [4, "||analytics.pointdrive.linkedin.com^"],
  [5, "||google-analytics.com^"],
  [6, "||doubleclick.net^"],
].map(([id, urlFilter]) => ({
  id,
  priority: 1,
  action: { type: "block" },
  condition: {
    // Safari supports domains for top-level site scoping, including subdomains.
    domains: ["linkedin.com"],
    urlFilter,
    resourceTypes: ["image", "script", "xmlhttprequest", "ping", "sub_frame"],
  },
}));

async function initTrackingProtection() {
  const toggle = document.getElementById("blockTracking");
  const status = document.getElementById("trackingStatus");
  const dnr = api.declarativeNetRequest;
  if (!dnr?.getDynamicRules || !dnr.updateDynamicRules) {
    status.textContent = "Tracking protection is unavailable in this browser.";
    return;
  }

  const ids = TRACKING_RULES.map((rule) => rule.id);
  const installed = await dnr.getDynamicRules();
  const count = installed.filter((rule) => ids.includes(rule.id)).length;
  let enabled = count > 0;
  toggle.checked = enabled;
  if (enabled && count < ids.length) {
    status.textContent = "Only some filters are active. Turn off and back on to restore them.";
  }
  toggle.addEventListener("change", async () => {
    const requested = toggle.checked;
    toggle.disabled = true;
    try {
      await dnr.updateDynamicRules({
        removeRuleIds: ids,
        addRules: requested ? TRACKING_RULES : [],
      });
      enabled = requested;
      status.textContent = "";
    } catch (e) {
      toggle.checked = enabled;
      status.textContent = "Could not change tracking protection. Try again.";
      console.error("[LinkedIn Focus] tracking update failed", e);
    } finally {
      toggle.disabled = false;
    }
  });
  toggle.disabled = false;
}

function renderAccountRows(list, accounts, focusFallback, onRemove) {
  const active = document.activeElement;
  const focusedPath = focusFallback && list.contains(active) ? active.dataset.accountPath : null;
  let nextFocus = focusFallback;
  list.replaceChildren(...accounts.map((path) => {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = decodeURIComponent(path);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.dataset.accountPath = path;
    remove.setAttribute("aria-label", `Remove ${label.textContent}`);
    remove.addEventListener("click", () => onRemove(path, remove));
    if (path === focusedPath) nextFocus = remove;
    item.append(label, remove);
    return item;
  }));
  if (focusedPath) nextFocus.focus();
}

async function initAccountList(key, settings, activeAccount) {
  const section = document.querySelector(`[data-account-list="${key}"]`);
  const form = section.querySelector("form");
  const controls = form.querySelector("fieldset");
  const input = form.querySelector("input");
  const list = form.querySelector(".account-list");
  const status = section.querySelector('[role="status"]');
  const pageButton = section.querySelector(".page-account");
  const { membership } = ACCOUNT_LISTS[key];
  let accounts = [];
  let revision = 0;
  let pageAccount = null;

  function renderPageButton() {
    const included = accounts.includes(pageAccount);
    pageButton.hidden = !pageAccount;
    pageButton.disabled = controls.disabled || included;
    pageButton.textContent = accountActionLabel(key, included);
    if (pageAccount) pageButton.setAttribute("aria-label", `${pageButton.textContent}: ${decodeURIComponent(pageAccount)}`);
  }

  function setAccounts(value) {
    const next = normalizeAccounts(value);
    if (next.length !== accounts.length || next.some((path, index) => path !== accounts[index])) {
      accounts = next;
      // The save handler restores focus while the controls are disabled.
      const focusFallback = controls.disabled ? null : input;
      renderAccountRows(list, accounts, focusFallback, (path, button) => save(path, false, button));
    }
    renderPageButton();
  }

  async function save(path, include, retryControl) {
    if (controls.disabled) return;
    const revisionAtStart = revision;
    const focusedBefore = document.activeElement;
    controls.disabled = true;
    renderPageButton();
    try {
      const saved = await changeAccountList(api, key, path, include);
      if (revision === revisionAtStart) setAccounts(saved);
      status.textContent = include ? "Account added." : "Account removed.";
      notifyActiveTab();
    } catch (e) {
      status.textContent = `Could not save your ${membership} accounts. Try again.`;
      console.error(`[LinkedIn Focus] ${membership} accounts update failed`, e);
      return false;
    } finally {
      controls.disabled = false;
      renderPageButton();
      if (document.activeElement === focusedBefore || document.activeElement === document.body) {
        (retryControl.isConnected && !retryControl.disabled ? retryControl : input).focus();
      }
    }
    return true;
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (controls.disabled) return;
    const path = accountPath(input.value);
    if (!path) {
      status.textContent = "Enter a LinkedIn profile or company URL.";
      input.focus();
      return;
    }
    if (accounts.includes(path)) {
      status.textContent = `This account is already ${membership}.`;
      input.focus();
      return;
    }
    if (await save(path, true, input)) input.value = "";
  });
  pageButton.addEventListener("click", () => {
    if (pageAccount) save(pageAccount, true, pageButton);
  });
  input.addEventListener("input", () => { status.textContent = ""; });
  api.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[key]) return;
    revision++;
    setAccounts(changes[key].newValue);
  });

  const state = await settings;
  controls.disabled = false;
  if (revision === 0) setAccounts(state[key]);
  activeAccount.then((path) => {
    pageAccount = path;
    renderPageButton();
  });
}

async function init() {
  const settings = api.storage.local.get(SETTINGS_DEFAULTS);
  // The active tab may be outside LinkedIn or awaiting site access.
  const activeAccount = messageActiveTab(GET_PAGE_ACCOUNT).then((path) => accountPath(path), () => null);
  const lists = ACCOUNT_LIST_KEYS.map((key) => initAccountList(key, settings, activeAccount));
  const [state] = await Promise.all([settings, ...lists]);
  for (const key of Object.keys(DEFAULTS)) {
    const el = document.getElementById(key);
    let savedValue = coerce(key, state[key]);
    el.checked = savedValue;
    el.addEventListener("change", async () => {
      const value = el.checked;
      el.disabled = true;
      try {
        await api.storage.local.set({ [key]: value });
        savedValue = value;
      } catch (e) {
        el.checked = savedValue;
        console.error("[LinkedIn Focus] popup update failed", e);
        return;
      } finally {
        el.disabled = false;
      }
      notifyActiveTab();
    });
    el.disabled = false;
  }
}

// Localization is cosmetic, wiring the toggles is not: a broken i18n API must
// not stop init() from running.
try {
  localize();
} catch (e) {
  console.error("[LinkedIn Focus] popup localization failed", e);
}

init().catch((e) => console.error("[LinkedIn Focus] popup init failed", e));
initTrackingProtection().catch((e) => {
  document.getElementById("trackingStatus").textContent = "Could not check tracking protection. Reopen the popup.";
  console.error("[LinkedIn Focus] tracking init failed", e);
});
