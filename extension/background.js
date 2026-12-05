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

api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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
  write.then(sendResponse, () => sendResponse(null)).catch(() => {
    // The tab or popup may have closed before the response arrived.
  });
  return true;
});
