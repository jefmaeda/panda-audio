// Popup da extensão: mostra o audio.m3u8 capturado na aba ativa e manda
// o pedido para o app local (http://127.0.0.1:8765).

const HELPER_PORTS = [8765, 8766, 8767, 8768, 8769];
let helperPort = null;
let activeTabId = null;
let checking = false;

const $ = (id) => document.getElementById(id);

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

async function pingPort(port) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 700);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ping`, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && data.app === "panda-audio" ? port : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function checkHelper() {
  if (checking) return;
  checking = true;
  try {
    const results = await Promise.all(HELPER_PORTS.map(pingPort));
    helperPort = results.find((p) => p !== null) ?? null;
  } finally {
    checking = false;
  }

  const el = $("helperStatus");
  if (helperPort) {
    el.textContent = "App conectado";
    el.className = "status on";
  } else {
    el.textContent = "App fechado";
    el.className = "status off";
  }
}

function prettyUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    const tail = parts.slice(-2).join("/");
    return `${u.host}/${tail}`;
  } catch (e) {
    return url;
  }
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch (e) {
    return "";
  }
}

function render(captures) {
  const list = $("list");
  const empty = $("empty");
  list.textContent = "";

  const items = captures
    .filter((c) => c && (c.kind === "audio" || c.kind === "master"))
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 6);

  if (items.length === 0) {
    empty.style.display = "block";
    return;
  }
  empty.style.display = "none";

  for (const c of items) {
    const card = document.createElement("div");
    card.className = "card " + (c.kind === "audio" ? "audio" : "master");

    const topline = document.createElement("div");
    topline.className = "topline";

    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = c.kind === "audio" ? "ÁUDIO ENCONTRADO" : "PLAYLIST MESTRE";

    const time = document.createElement("span");
    time.className = "time";
    time.textContent = formatTime(c.ts);

    topline.append(badge, time);

    const url = document.createElement("div");
    url.className = "url";
    url.textContent = prettyUrl(c.url);
    url.title = c.url;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = c.kind === "audio" ? "Baixar este áudio" : "Baixar áudio desta playlist";
    btn.addEventListener("click", () => sendDownload(c.url, btn));

    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy";
    copy.textContent = "Copiar URL";
    copy.addEventListener("click", () => copyUrl(c.url));

    const row = document.createElement("div");
    row.className = "card-actions";
    row.append(btn, copy);

    card.append(topline, url, row);
    list.append(card);
  }
}

async function loadCaptures() {
  const tab = await getActiveTab();
  activeTabId = tab ? tab.id : null;
  if (activeTabId === null || activeTabId === undefined) {
    render([]);
    return;
  }

  const key = "tab_" + activeTabId;
  try {
    const data = await chrome.storage.session.get(key);
    const captures = (data[key] && data[key].captures) || [];
    render(captures);
  } catch (e) {
    render([]);
  }
}

async function copyUrl(url) {
  const toast = $("toast");
  toast.textContent = "";
  toast.className = "toast";
  try {
    await navigator.clipboard.writeText(url);
    toast.textContent = "URL copiada.";
  } catch (e) {
    toast.textContent = "Não consegui copiar. Selecione a URL na tela.";
    toast.className = "toast err";
  }
}

async function sendDownload(url, button) {
  const toast = $("toast");
  toast.textContent = "";
  toast.className = "toast";

  if (!helperPort) {
    await checkHelper();
  }
  if (!helperPort) {
    toast.textContent = "Abra o app primeiro.";
    toast.className = "toast err";
    return;
  }

  const name = $("name").value.trim();
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Enviando...";

  try {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${helperPort}/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, name }),
      });
    } catch (netErr) {
      throw new Error("App não respondeu. Ele está aberto?");
    }

    let data = {};
    try {
      data = await res.json();
    } catch (e) {
      data = {};
    }

    if (!res.ok || !data.ok) {
      throw new Error(data.error || `O app recusou o pedido (HTTP ${res.status}).`);
    }

    toast.textContent = "Enviado! Baixando no app...";
    button.textContent = "Enviado ✓";
    setTimeout(() => window.close(), 1400);
  } catch (e) {
    button.disabled = false;
    button.textContent = original;
    toast.textContent = e && e.message ? e.message : "Não consegui falar com o app.";
    toast.className = "toast err";
    checkHelper();
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  await checkHelper();
  await loadCaptures();

  $("refresh").addEventListener("click", async () => {
    await loadCaptures();
    await checkHelper();
  });

  setInterval(loadCaptures, 1200);
  setInterval(checkHelper, 4000);
});
