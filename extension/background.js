// Captura as playlists .m3u8 de cada aba e guarda em chrome.storage.session.
// A extensão só observa o tráfego; não altera, não bloqueia e não acessa cookies.

const MAX_CAPTURES = 12;

function isM3u8(url) {
  try {
    const u = new URL(url);
    return /\.m3u8$/i.test(u.pathname);
  } catch (e) {
    return false;
  }
}

function classify(url) {
  const lower = url.toLowerCase();
  if (/(^|\/)audio[^/]*\.m3u8(\?|$)/i.test(lower)) return "audio";
  if (/(^|\/)video[^/]*\.m3u8(\?|$)/i.test(lower)) return "video";
  return "master";
}

function storageKey(tabId) {
  return "tab_" + tabId;
}

async function addCapture(tabId, url, kind) {
  const key = storageKey(tabId);
  try {
    const data = await chrome.storage.session.get(key);
    const list = (data[key] && data[key].captures) || [];
    const filtered = list.filter((item) => item.url !== url);
    filtered.unshift({ url, kind, ts: Date.now() });
    if (filtered.length > MAX_CAPTURES) filtered.length = MAX_CAPTURES;
    await chrome.storage.session.set({ [key]: { captures: filtered } });
  } catch (e) {
    // A aba pode ter fechado no meio; ignora.
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;

    // Navegou para outra página: começa a lista da aba do zero.
    if (details.type === "main_frame") {
      chrome.storage.session.remove(storageKey(details.tabId));
      return;
    }

    if (!isM3u8(details.url)) return;
    const kind = classify(details.url);
    if (kind === "video") return; // só interessa áudio (ou playlist mestre)
    addCapture(details.tabId, details.url, kind);
  },
  { urls: ["<all_urls>"] }
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    chrome.storage.session.remove(storageKey(tabId));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session.remove(storageKey(tabId));
});
