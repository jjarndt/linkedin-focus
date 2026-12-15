const api = globalThis.browser ?? globalThis.chrome;

// Popup and feed buttons share a single writer so overlapping edits merge
// against the latest stored list, including edits from different tabs.
let writeQueue = Promise.resolve();

async function updateStoredAccountList(list, path, include) {
  const stored = await api.storage.local.get({ [list]: [] });
  const accounts = normalizeAccounts(stored[list]);
  if (accounts.includes(path) === include) return accounts;

  const next = include ? [...accounts, path] : accounts.filter((entry) => entry !== path);
  await api.storage.local.set({ [list]: next });
  return next;
}

// Keep IDs stable across upgrades. Safari persists dynamic rules, including
// the six filters shipped in 1.4.0, until this extension replaces them.
const TRACKING_RULES = [
  [1, "||px.ads.linkedin.com^"],
  [2, "||snap.licdn.com/li.lms-analytics/"],
  [3, "||linkedin.com/litms/utag/"],
  [4, "||analytics.pointdrive.linkedin.com^"],
  [5, "||google-analytics.com^"],
  [6, "||doubleclick.net^"],
  [7, "||googleadservices.com/pagead/"],
  [8, "||demdex.net^"],
  [9, "||omtrdc.net/b/ss/"],
  [10, "||oribi.io^"],
  [11, "||scorecardresearch.com^"],
  [12, "||id5-sync.com^"],
  [13, "||bat.bing.com^"],
  [14, "||facebook.com/tr^"],
  [15, "||ads.stickyadstv.com^"],
  [16, "||rubiconproject.com^"],
].map(([id, urlFilter]) => ({
  id,
  priority: 1,
  action: { type: "block" },
  condition: {
    // Safari scopes domains to the top-level site and its subdomains.
    domains: ["linkedin.com"],
    urlFilter,
    resourceTypes: ["image", "script", "xmlhttprequest", "ping", "sub_frame"],
  },
}));
const TRACKING_IDS = TRACKING_RULES.map(({ id }) => id);

function matchesFilter(rule, expected) {
  const condition = rule?.condition;
  const types = condition?.resourceTypes;
  return rule?.action?.type === "block" &&
    rule.priority === expected.priority &&
    condition?.urlFilter === expected.condition.urlFilter &&
    Object.keys(condition).length === Object.keys(expected.condition).length &&
    condition.domains?.length === 1 && condition.domains[0] === expected.condition.domains[0] &&
    types?.length === expected.condition.resourceTypes.length &&
    expected.condition.resourceTypes.every((type) => types.includes(type));
}

async function applyTrackingProtection(enabled) {
  const addRules = enabled ? TRACKING_RULES : [];
  await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds: TRACKING_IDS, addRules });
  return { enabled, count: addRules.length };
}

async function refreshTrackingProtection() {
  const dnr = api.declarativeNetRequest;
  if (!dnr?.getDynamicRules || !dnr.updateDynamicRules) return { unavailable: true };
  const installed = await dnr.getDynamicRules();
  const owned = installed.filter(({ id }) => TRACKING_IDS.includes(id));
  // No rules means the user has not opted in. Never enable on update.
  if (!owned.length) return { enabled: false, count: 0 };
  const current = TRACKING_RULES.every((expected) =>
    matchesFilter(owned.find(({ id }) => id === expected.id), expected));
  if (current) return { enabled: true, count: owned.length };
  try {
    return await applyTrackingProtection(true);
  } catch {
    // A failed atomic update leaves the old rules installed and removable.
    return { enabled: true, incomplete: true };
  }
}

// Serialize migration and user changes so an update cannot undo a later opt-out.
let trackingQueue = Promise.resolve();
function queueTrackingChange(enabled) {
  const change = trackingQueue.then(() =>
    enabled === undefined ? refreshTrackingProtection() : applyTrackingProtection(enabled));
  trackingQueue = change.catch(() => {});
  return change;
}

api.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "update") return queueTrackingChange().catch((error) => {
    console.error("[LinkedIn Focus] tracking migration failed", error);
  });
});

function replyWhenDone(result, sendResponse) {
  result.then(sendResponse, () => sendResponse(null)).catch(() => {
    // The tab or popup may have closed before the response arrived.
  });
  return true;
}

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === TRACKING_PROTECTION) {
    if (message.enabled !== undefined && typeof message.enabled !== "boolean") {
      sendResponse(null);
      return;
    }
    return replyWhenDone(queueTrackingChange(message.enabled), sendResponse);
  }
  if (message?.type !== CHANGE_ACCOUNT_LIST) return;
  const { list, include } = message;
  const path = accountPath(message.path);
  if (!path || typeof list !== "string" || !Object.hasOwn(ACCOUNT_LISTS, list) || typeof include !== "boolean") {
    sendResponse(null);
    return;
  }

  const write = writeQueue.then(() => updateStoredAccountList(list, path, include));
  // Keep the queue available after a failed write.
  writeQueue = write.then(() => undefined, () => undefined);
  return replyWhenDone(write, sendResponse);
});
