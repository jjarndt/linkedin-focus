// Settings and messages shared by the content script, popup and background page.
const DEFAULTS = { hideFeed: true, hideAds: true, hideNews: true, hideBadges: true };
const TOGGLE_DEFAULTS = { ...DEFAULTS, cleanLinks: false, hideReferrer: false };
const ACCOUNT_LISTS = {
  allowedAccounts: {
    membership: "allowed",
    addLabel: "Allow this account",
    retryLabel: "Retry allowing",
  },
  blockedAccounts: {
    membership: "blocked",
    addLabel: "Block this account",
    retryLabel: "Retry blocking",
  },
};
const ACCOUNT_LIST_KEYS = Object.keys(ACCOUNT_LISTS);
const SETTINGS_DEFAULTS = {
  ...TOGGLE_DEFAULTS,
  ...Object.fromEntries(ACCOUNT_LIST_KEYS.map((list) => [list, []])),
};
const REFRESH_SETTINGS = "refreshSettings";
const GET_PAGE_ACCOUNT = "getPageAccount";
const TRACKING_PROTECTION = "trackingProtection";
const CHANGE_ACCOUNT_LIST = "changeAccountList";

function coerce(key, value) {
  return typeof value === "boolean" ? value : TOGGLE_DEFAULTS[key];
}

// Store just the account path, so tracking parameters, country domains and
// capitalization do not create duplicate entries.
function accountPath(value, { allowSubpages = false } = {}) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  const bareDomain = /^(?:[\w.-]+\.)?linkedin\.com\//i.test(input);
  if (!bareDomain && !input.startsWith("/") && !/^https?:\/\//i.test(input)) return null;
  try {
    const url = new URL(bareDomain ? `https://${input}` : input, "https://www.linkedin.com");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return null;
    if (url.hostname !== "linkedin.com" && !url.hostname.endsWith(".linkedin.com")) return null;
    const match = /^\/(in|company)\/([^/]+)(\/.*)?$/i.exec(url.pathname);
    if (!match || (!allowSubpages && match[3] && match[3] !== "/")) return null;
    const slug = decodeURIComponent(match[2]).normalize("NFC").toLowerCase();
    if (!/^[\p{L}\p{M}\p{N}._-]+$/u.test(slug)) return null;
    return `/${match[1].toLowerCase()}/${encodeURIComponent(slug)}`;
  } catch {
    return null;
  }
}

function normalizeAccounts(value) {
  return Array.isArray(value) ? [...new Set(value.map((entry) => accountPath(entry)).filter(Boolean))] : [];
}

async function changeAccountList(api, list, path, include) {
  const accounts = await api.runtime.sendMessage({ type: CHANGE_ACCOUNT_LIST, list, path, include });
  if (!Array.isArray(accounts)) throw new Error(`Could not update ${list}`);
  return accounts;
}

function accountActionLabel(list, included) {
  const { membership, addLabel } = ACCOUNT_LISTS[list];
  return included ? `Account ${membership}` : addLabel;
}
