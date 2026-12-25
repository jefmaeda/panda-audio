// Popup: mostra o áudio capturado na aba, escolhe nome/destino, enfileira o
// download e acompanha a fila. O trabalho pesado fica no service worker/offscreen.

import {
  formatBytes,
  formatDate,
  cleanTitle,
  audioQuality,
  formatMinutes,
  isHttpUrl,
  sanitizeName,
  titleToName,
  errorMessage,
} from "./lib/util.js";
import { searchLessons } from "./lib/captures.js";
import { saveLocalDir, queryLocalDirPermission } from "./lib/idb.js";

// ---------------------------------------------------------------------------
// DOM helpers (sem innerHTML com dados da página: tudo vira nó de texto)
// ---------------------------------------------------------------------------

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const $ = (id) => document.getElementById(id);

const els = {
  versionLine: $("versionLine"),
  tabHost: $("tabHost"),
  tabAudio: $("tabAudio"),
  tabMaster: $("tabMaster"),
  countAudio: $("countAudio"),
  countMaster: $("countMaster"),
  masterInfo: $("masterInfo"),
  search: $("search"),
  clearSearch: $("clearSearch"),
  searchMeta: $("searchMeta"),
  searchCount: $("searchCount"),
  empty: $("empty"),
  emptyTitle: $("emptyTitle"),
  emptyText: $("emptyText"),
  captures: $("captures"),
  name: $("name"),
  destLocal: $("destLocal"),
  destDrive: $("destDrive"),
  destInfo: $("destInfo"),
  jobs: $("jobs"),
  clearFinished: $("clearFinished"),
  refreshBtn: $("refreshBtn"),
  optionsBtn: $("optionsBtn"),
  toast: $("toast"),
};

// ---------------------------------------------------------------------------
// Estado local
// ---------------------------------------------------------------------------

let state = null;
let localDir = { handle: null, state: "missing" };
let nameEdited = false;
let captureTab = "audio";
let searchQuery = "";
let picking = false;
let refreshing = false;
let manualBusy = false;
let captureSig = "";
let jobsSig = "";
let toastTimer = null;
const chosenQuality = new Map();
const recentlyIdentified = new Set();

async function bg(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function showToast(message, isError = false, ms = 3000) {
  if (!message) return;
  els.toast.textContent = message;
  // Reinicia a animação de entrada mesmo quando o texto se repete.
  els.toast.className = "toast";
  void els.toast.offsetWidth;
  els.toast.className = `toast show ${isError ? "err" : "ok"}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.className = "toast";
  }, ms);
}

function openOptions() {
  chrome.runtime.openOptionsPage();
  window.close();
}

// ---------------------------------------------------------------------------
// Pasta local (File System Access API)
// ---------------------------------------------------------------------------

async function chooseFolder() {
  if (picking) return null;
  if (typeof window.showDirectoryPicker !== "function") {
    showToast("Este navegador não permite escolher uma pasta. Use o Chrome ou o Edge atualizados.", true, 5000);
    return null;
  }
  picking = true;
  try {
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: "panda-audio-pasta", mode: "readwrite" });
    } catch (error) {
      if (error && error.name === "AbortError") return null;
      if (error && (error.name === "SecurityError" || error.name === "NotAllowedError")) {
        showToast(
          "O Chrome não deixa escolher Downloads, Documentos ou Área de Trabalho diretamente. Escolha ou crie uma subpasta, como \"Panda Audio\".",
          true,
          6500
        );
      } else {
        showToast(`Não consegui abrir o seletor de pasta: ${errorMessage(error)}`, true, 5000);
      }
      return null;
    }

    try {
      await saveLocalDir(handle);
    } catch (error) {
      showToast(`Não consegui guardar a pasta escolhida: ${errorMessage(error)}`, true, 5000);
      return null;
    }

    const res = await bg({ type: "save-settings", patch: { localFolderName: handle.name } });
    if (state) state.settings.localFolderName = handle.name;
    localDir = { handle, state: "granted" };
    if (res && !res.ok) showToast(res.error || "Não consegui salvar a configuração da pasta.", true, 5000);
    else showToast(`Pasta escolhida: ${handle.name}`, false, 2500);
    renderDestination();
    return handle;
  } finally {
    picking = false;
  }
}

async function reauthorizeFolder() {
  const handle = localDir.handle;
  if (!handle) return false;
  try {
    const permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission === "granted") {
      localDir = { handle, state: "granted" };
      renderDestination();
      return true;
    }
  } catch (error) {
    // cai no aviso abaixo
  }
  showToast("O Chrome não autorizou a pasta. Tente de novo ou escolha outra pasta.", true, 4500);
  return false;
}

async function ensureLocalReady() {
  const label = (state && state.settings.localFolderName) || (localDir.handle && localDir.handle.name) || "";
  if (!localDir.handle || !label) {
    const handle = await chooseFolder();
    return !!handle;
  }
  if (localDir.state !== "granted") {
    return reauthorizeFolder();
  }
  return true;
}

// ---------------------------------------------------------------------------
// Ações de download
// ---------------------------------------------------------------------------

function selectedQuality(lesson) {
  const qualities = (lesson && lesson.qualities) || [];
  if (!qualities.length) return "";
  const saved = chosenQuality.get(lesson.key);
  if (saved !== undefined && qualities.some((item) => item.quality === saved)) return saved;
  return lesson.bestQuality || qualities[0].quality || "";
}

function lessonSourceUrl(lesson, source, quality) {
  if (!lesson) return "";
  if (source === "master") return lesson.masterUrl || "";
  const qualities = lesson.qualities || [];
  const wanted = qualities.find((item) => item.quality === quality);
  if (wanted && wanted.url) return wanted.url;
  const best = qualities.find((item) => item.quality === lesson.bestQuality) || qualities[0];
  return (best && best.url) || "";
}

async function startDownload(lesson, source) {
  if (!state || !lesson) return;
  const quality = selectedQuality(lesson);
  const url = lessonSourceUrl(lesson, source, quality);
  if (!url) {
    showToast("Essa aula ainda não tem um áudio capturado. Dê play nela e tente de novo.", true, 4500);
    return;
  }
  const settings = state.settings;
  const destination = settings.defaultDestination === "drive" ? "drive" : "local";

  if (destination === "local") {
    const ready = await ensureLocalReady();
    if (!ready) return;
  } else {
    const drive = state.drive || {};
    if (!drive.configured) {
      showToast("Configure o Google Drive nas configurações antes de salvar lá.", true, 4500);
      return;
    }
    if (!drive.connected) {
      showToast("Conecte sua conta do Google Drive nas configurações antes de salvar lá.", true, 4500);
      return;
    }
  }

  const lessonTitle = cleanTitle(lesson.title || "");
  const suggested = settings.autoName && lessonTitle ? titleToName(lessonTitle) : "";
  const typed = els.name.value.trim();
  if (!nameEdited && suggested) els.name.value = suggested;
  const fallback = suggested || "Aula";
  const name = sanitizeName((nameEdited ? typed : "") || suggested || typed || fallback);

  const res = await bg({
    type: "start-job",
    url,
    name,
    destination,
    tabId: state.tab ? state.tab.id : null,
    pageUrl: state.tab ? state.tab.url : "",
    sourceTitle: lessonTitle,
    quality: quality || audioQuality(url),
  });

  if (!res || !res.ok) {
    showToast((res && res.error) || "Não consegui iniciar o download.", true, 6500);
    return;
  }
  if (res.duplicate) {
    showToast("Esse áudio já está na fila ou sendo baixado.");
  } else {
    showToast(destination === "drive" ? "Enviando para a fila do Google Drive..." : "Baixando para a pasta escolhida...");
  }
  await refresh();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch (err) {
      return false;
    }
  }
}

async function onJobAction(action, id) {
  const job = state && state.jobs ? state.jobs.find((item) => item.id === id) : null;
  if (action === "cancel") {
    await bg({ type: "cancel-job", id });
    showToast("Cancelando o download...", false, 2000);
    await refresh();
    return;
  }
  if (action === "retry") {
    if (job && job.code === "URL_EXPIRED") {
      showToast("A URL expirou. Dê play na aula de novo e capture o áudio outra vez.", true, 5500);
      return;
    }
    const res = await bg({ type: "retry-job", id });
    if (!res || !res.ok) showToast((res && res.error) || "Não consegui reiniciar esse download.", true, 5000);
    else showToast("Tentando de novo...", false, 2000);
    await refresh();
    return;
  }
  if (action === "remove") {
    await bg({ type: "remove-job", id });
    await refresh();
    return;
  }
  if (action === "open-drive") {
    const link = job && job.result && job.result.webViewLink;
    if (link) chrome.tabs.create({ url: link });
    return;
  }
}

// ---------------------------------------------------------------------------
// Renderização
// ---------------------------------------------------------------------------

function renderHeader() {
  if (!state) return;
  els.versionLine.textContent = `v${state.version} • suas aulas ficam salvas aqui`;
  const tab = state.tab;
  els.tabHost.textContent = tab ? (cleanTitle(tab.title) || titleToName(tab.title) || "aba atual") : "sem aba ativa";
  els.tabHost.title = tab ? cleanTitle(tab.title) : "";
}

function renderName() {
  if (!state) return;
  const first = (state.lessons || []).find((lesson) => lesson.title) || null;
  const auto = state.settings.autoName && first ? titleToName(first.title) : "";
  if (!nameEdited) {
    els.name.value = auto;
    els.name.placeholder = state.settings.autoName ? "Aula" : "Digite um nome ou deixe em branco";
  }
}

function formatLessonDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  try {
    const options = { day: "2-digit", month: "short" };
    if (!sameYear) options.year = "numeric";
    return new Intl.DateTimeFormat("pt-BR", options).format(date).replace(/\./g, "");
  } catch (e) {
    return "";
  }
}

const NOTE_SVG =
  '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l11-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>';
const LIST_SVG =
  '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>';

function thumbNode(lesson, isMaster) {
  const wrap = h("div", { class: "capture-thumb", "aria-hidden": "true" });
  const fallback = () => {
    const glyph = h("span", { class: "thumb-fallback" });
    glyph.innerHTML = isMaster ? LIST_SVG : NOTE_SVG; // SVG estático, sem dados da página
    return glyph;
  };
  const thumbnail = isHttpUrl(lesson.thumbnail || "") ? lesson.thumbnail : "";
  if (!thumbnail) {
    wrap.append(fallback());
    return wrap;
  }
  const img = h("img", {
    src: thumbnail,
    alt: "",
    decoding: "async",
    referrerpolicy: "no-referrer",
  });
  img.addEventListener(
    "error",
    () => {
      img.remove();
      wrap.append(fallback());
    },
    { once: true }
  );
  wrap.append(img);
  return wrap;
}

function captureSubText(lesson, isMaster) {
  const details = [];
  const author = cleanTitle(lesson.author || "");
  if (author) details.push(author);
  const duration = Number(lesson.duration) > 0 ? formatMinutes(lesson.duration) : "";
  if (duration) details.push(duration);
  // A data já aparece no canto do cartão; aqui ficam autor, duração e faixas.
  const count = (lesson.qualities || []).length;
  if (count) details.push(`${count} ${count === 1 ? "qualidade" : "qualidades"}`);
  if (!details.length) details.push(isMaster ? "Índice do player" : "Áudio capturado");
  return details.join(" • ");
}

function looksLikeNumberQuery(value) {
  return /^\s*(?:(?:call|aula|lesson|ep|epis[oó]dio)\s*)?#?\s*\d{1,4}\s*$/i.test(String(value || ""));
}

function renderCaptures() {
  const lessons = (state && state.lessons) || [];
  const audioAll = lessons.filter((lesson) => (lesson.qualities || []).length > 0);
  const masterAll = lessons.filter((lesson) => Boolean(lesson.masterUrl));
  const query = searchQuery.trim();
  const filteredAudio = query ? searchLessons(audioAll, query) : audioAll.slice();
  const filteredMaster = query ? searchLessons(masterAll, query) : masterAll.slice();

  // A aba Áudios é a padrão. Se não existir nenhuma playlist mestre salva e
  // houver áudios, volta para Áudios em vez de deixar o usuário num vazio.
  if (captureTab === "master" && masterAll.length === 0 && audioAll.length > 0) captureTab = "audio";

  const onAudio = captureTab === "audio";
  const visible = onAudio ? filteredAudio : filteredMaster;
  const tabTotal = onAudio ? audioAll.length : masterAll.length;
  const otherCount = onAudio ? filteredMaster.length : filteredAudio.length;

  els.tabAudio.classList.toggle("active", onAudio);
  els.tabMaster.classList.toggle("active", !onAudio);
  els.tabAudio.setAttribute("aria-selected", String(onAudio));
  els.tabMaster.setAttribute("aria-selected", String(!onAudio));
  els.countAudio.textContent = String(filteredAudio.length);
  els.countMaster.textContent = String(filteredMaster.length);
  if (query) {
    els.tabAudio.setAttribute("aria-label", `Áudios: ${filteredAudio.length} de ${audioAll.length} aulas`);
    els.tabMaster.setAttribute("aria-label", `Playlist mestre: ${filteredMaster.length} de ${masterAll.length} aulas`);
  } else {
    els.tabAudio.removeAttribute("aria-label");
    els.tabMaster.removeAttribute("aria-label");
  }
  els.captures.setAttribute("aria-labelledby", onAudio ? "tabAudio" : "tabMaster");
  els.masterInfo.hidden = !(!onAudio && filteredMaster.length > 0);

  els.clearSearch.hidden = !els.search.value;
  els.searchMeta.hidden = !query;
  if (query) {
    els.searchCount.textContent = `Mostrando ${visible.length} de ${tabTotal} ${tabTotal === 1 ? "aula" : "aulas"}`;
  }

  const sig = JSON.stringify([
    captureTab,
    query,
    visible.length,
    filteredAudio.length,
    filteredMaster.length,
    audioAll.length,
    masterAll.length,
    visible.map((lesson) => [
      lesson.key,
      lesson.title,
      lesson.thumbnail,
      lesson.duration,
      lesson.author,
      lesson.uploadDate,
      lesson.metaSource,
      lesson.metaPending,
      lesson.bestQuality,
      lesson.qualities.map((item) => [item.quality, item.url]),
      lesson.masterUrl,
      selectedQuality(lesson),
    ]),
  ]);
  if (sig === captureSig) return;
  captureSig = sig;

  els.captures.replaceChildren();
  els.empty.hidden = visible.length > 0;
  if (!visible.length) {
    if (query) {
      const anyMatch = filteredAudio.length + filteredMaster.length > 0;
      if (!anyMatch) {
        if (looksLikeNumberQuery(query)) {
          els.emptyTitle.textContent = "Nenhuma aula salva com esse número.";
          els.emptyText.textContent =
            "O catálogo local só guarda aulas já carregadas e capturadas neste navegador. Abra a aula e dê play nela para adicioná-la.";
        } else {
          els.emptyTitle.textContent = `Nenhuma aula encontrada para “${query}”.`;
          els.emptyText.textContent =
            "A busca consulta só as aulas já carregadas e capturadas neste navegador. Abra a aula e dê play nela para adicioná-la.";
        }
      } else {
        const otherTab = onAudio ? "Playlist mestre" : "Áudios";
        els.emptyTitle.textContent = "Nada nesta aba com esse filtro.";
        els.emptyText.textContent = `Há ${otherCount} ${otherCount === 1 ? "aula" : "aulas"} na aba ${otherTab}.`;
      }
    } else if (!onAudio) {
      els.emptyTitle.textContent = "Nenhuma playlist mestre salva.";
      els.emptyText.textContent = "Ela aparece junto com o player e não é necessária para baixar o áudio.";
    } else if (masterAll.length > 0) {
      els.emptyTitle.textContent = "Nenhum áudio direto capturado ainda.";
      els.emptyText.textContent = "Há playlist mestre salva. Abra a aba “Playlist mestre” ou dê play na aula de novo.";
    } else {
      els.emptyTitle.textContent = "Nenhuma aula capturada ainda.";
      els.emptyText.textContent =
        "Abra uma aula da Panda e dê play: ela aparece aqui com título, miniatura e as qualidades de áudio. A lista fica salva neste navegador.";
    }
  } else {
    els.emptyTitle.textContent = "Nenhuma aula capturada ainda.";
    els.emptyText.textContent =
      "Abra uma aula da Panda e dê play: ela aparece aqui com título, miniatura e as qualidades de áudio. A lista fica salva neste navegador.";
  }

  visible.forEach((lesson) => {
    const isMaster = !onAudio;
    const pending = !lesson.title && lesson.metaPending;
    const title = lesson.title || (pending ? "Identificando a aula…" : "Aula sem título");
    const quality = selectedQuality(lesson);
    const qualities = lesson.qualities || [];
    const dateLabel = formatLessonDate(lesson.uploadDate || "");
    const number = Number.isFinite(lesson.number) ? lesson.number : null;
    const isNewly = recentlyIdentified.has(lesson.key);
    const sub = captureSubText(lesson, isMaster);

    const chips = qualities.length
      ? h(
          "div",
          { class: "qualities", role: "group", "aria-label": "Qualidade do áudio" },
          qualities.map((item) =>
            h("button", {
              type: "button",
              class: `quality-chip${item.quality === quality ? " active" : ""}`,
              "aria-pressed": String(item.quality === quality),
              "aria-label": `Usar qualidade ${item.quality || "padrão"}`,
              dataset: { action: "quality", quality: item.quality },
              text: item.quality || "padrão",
            })
          )
        )
      : null;

    const card = h(
      "article",
      {
        class: `capture ${isMaster ? "master" : "audio"}${isNewly ? " fresh" : ""}`,
        role: "group",
        "aria-label": `${isMaster ? "Playlist mestre" : "Aula"}: ${title}`,
        dataset: { key: lesson.key, source: isMaster ? "master" : "audio" },
      },
      thumbNode(lesson, isMaster),
      h(
        "div",
        { class: "capture-body" },
        h(
          "div",
          { class: "capture-top" },
          h("span", {
            class: `lesson-number${number === null ? " generic" : ""}`,
            text: number !== null ? `#${number}` : isMaster ? "Mestre" : "Áudio",
          }),
          dateLabel ? h("span", { class: "time", text: dateLabel }) : null
        ),
        h("h3", { class: `capture-title${pending ? " pending" : ""}`, title: lesson.title || "", text: title }),
        h("div", { class: "capture-sub", text: sub })
      ),
      chips,
      h(
        "div",
        { class: "capture-actions" },
        h("button", { class: "primary", type: "button", dataset: { action: "download" }, text: "Baixar áudio" }),
        h("button", { class: "ghost", type: "button", dataset: { action: "copy" }, text: "Copiar URL" })
      )
    );
    els.captures.append(card);
  });
  recentlyIdentified.clear();
}

function setCaptureTab(nextTab) {
  const next = nextTab === "master" ? "master" : "audio";
  if (next === captureTab) return;
  captureTab = next;
  captureSig = "";
  if (state) renderCaptures();
}

function renderDestination() {
  if (!state) return;
  const settings = state.settings;
  const destination = settings.defaultDestination === "drive" ? "drive" : "local";
  els.destLocal.classList.toggle("active", destination === "local");
  els.destDrive.classList.toggle("active", destination === "drive");
  els.destLocal.setAttribute("aria-pressed", String(destination === "local"));
  els.destDrive.setAttribute("aria-pressed", String(destination === "drive"));

  const nodes = [];
  if (destination === "local") {
    const label = settings.localFolderName || (localDir.handle && localDir.handle.name) || "";
    if (!localDir.handle || !label) {
      nodes.push(
        h(
          "div",
          { class: "dest-line warn" },
          h("span", { text: "Nenhuma pasta escolhida no computador." }),
          h("button", { class: "mini accent", type: "button", dataset: { action: "choose-folder" }, text: "Escolher pasta" })
        )
      );
    } else if (localDir.state === "granted") {
      nodes.push(
        h(
          "div",
          { class: "dest-line" },
          h("span", {}, "Pasta: ", h("strong", { text: label })),
          h("button", { class: "mini", type: "button", dataset: { action: "choose-folder" }, text: "Trocar" })
        )
      );
    } else {
      nodes.push(
        h(
          "div",
          { class: "dest-line warn" },
          h("span", {}, "A pasta ", h("strong", { text: label }), " precisa ser autorizada de novo."),
          h("button", { class: "mini accent", type: "button", dataset: { action: "reauth-folder" }, text: "Reautorizar" })
        )
      );
    }
    if (settings.organizeByMonth) {
      nodes.push(h("div", { class: "dest-line", text: "Organização por mês ativada (subpasta AAAA-MM)." }));
    }
  } else {
    const drive = state.drive || {};
    if (!drive.configured) {
      nodes.push(
        h(
          "div",
          { class: "dest-line warn" },
          h("span", { text: "Google Drive ainda não configurado (Client ID e Client Secret)." }),
          h("button", { class: "mini accent", type: "button", dataset: { action: "open-options" }, text: "Configurar" })
        )
      );
    } else if (!drive.connected) {
      nodes.push(
        h(
          "div",
          { class: "dest-line warn" },
          h("span", { text: "Google Drive desconectado." }),
          h("button", { class: "mini accent", type: "button", dataset: { action: "open-options" }, text: "Conectar" })
        )
      );
    } else {
      nodes.push(
        h(
          "div",
          { class: "dest-line" },
          h("span", {}, "Pasta no Drive: ", h("strong", { text: drive.folderName || "Panda Audio" })),
          h("button", { class: "mini", type: "button", dataset: { action: "open-options" }, text: "Trocar" })
        )
      );
      if (drive.email) nodes.push(h("div", { class: "dest-line", text: `Conta: ${drive.email}` }));
    }
    if (settings.organizeByMonth) {
      nodes.push(h("div", { class: "dest-line", text: "Organização por mês ativada (subpasta AAAA-MM)." }));
    }
  }
  els.destInfo.replaceChildren(...nodes);
}

const STATUS_LABEL = {
  queued: "Na fila",
  done: "Pronto",
  error: "Erro",
  canceled: "Cancelado",
};

function phaseLabel(phase) {
  switch (phase) {
    case "download": return "Baixando";
    case "upload": return "Enviando";
    case "verify": return "Conferindo";
    case "save": return "Salvando";
    case "playlist": return "Lendo playlist";
    default: return "Preparando";
  }
}

function jobStatusLabel(job) {
  if (job.status === "running") return phaseLabel(job.progress && job.progress.phase);
  return STATUS_LABEL[job.status] || "Na fila";
}

function jobOriginText(job) {
  const source = cleanTitle(job.sourceTitle || "");
  const quality = String(job.quality || audioQuality(job.url || "") || "").trim();
  if (source && quality) return `Origem: ${source} • ${quality}`;
  if (source) return `Origem: ${source}`;
  if (quality) return `Áudio • ${quality}`;
  return "";
}

function renderJobs() {
  const jobs = (state && state.jobs) || [];
  const rank = { running: 0, queued: 1, error: 2, canceled: 3, done: 4 };
  const sorted = jobs
    .slice()
    .sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || (b.createdAt || 0) - (a.createdAt || 0))
    .slice(0, 8);

  const sig = JSON.stringify(
    sorted.map((j) => [
      j.id, j.status, j.name, j.destination, j.driveFolderName || "",
      j.sourceTitle || "", j.quality || "",
      j.progress && j.progress.phase, j.progress && j.progress.percent, j.progress && j.progress.message,
      j.error || "", j.code || "",
      j.result ? [j.result.name, j.result.size, j.result.folder, j.result.webViewLink] : null,
      j.finishedAt || 0,
    ])
  );

  els.clearFinished.disabled = !jobs.some((j) => j.status !== "queued" && j.status !== "running");
  if (sig === jobsSig) return;
  jobsSig = sig;

  if (!sorted.length) {
    els.jobs.replaceChildren(
      h("div", { class: "jobs-empty", text: "Nenhum download ainda. O progresso aparece aqui e continua mesmo se você fechar o popup." })
    );
    return;
  }

  const cards = sorted.map((job) => {
    const status = job.status || "queued";
    const progress = job.progress || {};
    const isRunning = status === "running";
    const phase = progress.phase || "";
    const pct = Math.max(0, Math.min(100, Number(progress.percent) || 0));
    const indeterminate = isRunning && (phase === "download" || phase === "upload") && pct <= 0;
    const isUpload = phase === "upload";
    const title = status === "done" && job.result && job.result.name ? job.result.name : job.name || "Aula";

    const destinationLabel = job.destination === "drive" ? "Google Drive" : "Computador";
    const metaBits = [destinationLabel];
    if (status === "done" && job.result) {
      if (job.result.folder) metaBits.push(job.result.folder);
      if (job.result.size) metaBits.push(formatBytes(job.result.size));
      if (job.finishedAt) metaBits.push(formatDate(job.finishedAt));
    } else if (job.destination === "drive" && job.driveFolderName) {
      metaBits.push(job.driveFolderName);
    }

    const origin = jobOriginText(job);
    const card = h(
      "div",
      { class: `job ${status} ${isUpload ? "upload" : ""}` },
      h(
        "div",
        { class: "job-top" },
        h("div", { class: "job-name", text: title }),
        h("span", { class: `job-status ${status}`, text: jobStatusLabel(job) })
      ),
      h("div", { class: "job-meta", text: metaBits.join(" • ") }),
      origin ? h("div", { class: "job-origin", title: origin, text: origin }) : null
    );

    if (isRunning) {
      const message = progress.message || "Trabalhando...";
      card.append(
        h(
          "div",
          { class: `progress ${indeterminate ? "indeterminate" : ""}`, role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": indeterminate ? undefined : String(Math.round(pct)) },
          h("div", { class: "progress-fill", style: indeterminate ? undefined : `width:${pct}%` })
        ),
        h("div", { class: "job-message", text: message })
      );
    } else if (status === "error") {
      card.append(h("div", { class: "job-message", text: job.error || "Erro desconhecido." }));
    } else if (status === "canceled") {
      card.append(h("div", { class: "job-message", text: "Cancelado. Nada foi salvo." }));
    } else if (status === "queued") {
      card.append(h("div", { class: "job-message", text: "Aguardando a vez na fila." }));
    } else if (status === "done") {
      const where = job.destination === "drive" ? "Salvo no Google Drive." : "Salvo na pasta escolhida.";
      card.append(h("div", { class: "job-message", text: where }));
    }

    const actions = h("div", { class: "job-actions" });
    if (status === "running" || status === "queued") {
      actions.append(h("span", { class: "spacer" }), h("button", { class: "mini danger", type: "button", dataset: { action: "cancel", id: job.id }, text: "Cancelar" }));
    } else {
      if (status === "done" && job.result && job.result.webViewLink) {
        actions.append(
          h("button", { class: "job-done-link", type: "button", dataset: { action: "open-drive", id: job.id }, text: "Abrir no Drive ↗" })
        );
      }
      if ((status === "error" || status === "canceled") && job.code !== "URL_EXPIRED") {
        actions.append(h("button", { class: "mini accent", type: "button", dataset: { action: "retry", id: job.id }, text: "Tentar de novo" }));
      }
      actions.append(
        h("span", { class: "spacer" }),
        h("button", { class: "mini danger", type: "button", dataset: { action: "remove", id: job.id }, text: "Remover" })
      );
    }
    card.append(actions);
    return card;
  });

  els.jobs.replaceChildren(...cards);
}

function render() {
  if (!state) return;
  renderHeader();
  renderName();
  renderCaptures();
  renderDestination();
  renderJobs();
}

// ---------------------------------------------------------------------------
// Atualização periódica
// ---------------------------------------------------------------------------

function applyState(next) {
  const hadState = Boolean(state);
  if (hadState && next && Array.isArray(next.lessons)) {
    const previous = new Map((state.lessons || []).map((lesson) => [lesson.key, lesson]));
    for (const lesson of next.lessons) {
      const before = previous.get(lesson.key);
      if (lesson.title && (!before || !before.title)) recentlyIdentified.add(lesson.key);
    }
  }
  state = next;
}

async function loadState(message) {
  const next = await bg(message);
  if (!next || !next.ok) {
    if (next && next.error) showToast(next.error, true, 4000);
    return null;
  }
  applyState(next);
  try {
    localDir = await queryLocalDirPermission();
  } catch (error) {
    localDir = { handle: null, state: "unknown" };
  }
  render();
  return next;
}

async function refresh() {
  if (refreshing || manualBusy) return null;
  refreshing = true;
  try {
    return await loadState({ type: "get-state" });
  } finally {
    refreshing = false;
  }
}

function setRefreshBusy(busy) {
  els.refreshBtn.classList.toggle("is-refreshing", busy);
  if (busy) els.refreshBtn.setAttribute("aria-busy", "true");
  else els.refreshBtn.removeAttribute("aria-busy");
  els.refreshBtn.disabled = busy;
  els.refreshBtn.title = busy ? "Atualizando…" : "Atualizar lista de aulas";
  els.refreshBtn.setAttribute("aria-label", busy ? "Atualizando lista de aulas" : "Atualizar lista de aulas");
}

// O clique em atualizar nunca é engolido pelo refresh automático: busca o
// estado de novo, pede nova tentativa dos metadados pendentes, gira o ícone
// por um tempo mínimo visível e confirma com o toast quantas aulas há.
async function manualRefresh() {
  if (manualBusy) return;
  manualBusy = true;
  setRefreshBusy(true);
  const started = Date.now();
  try {
    const next = await loadState({ type: "get-state", retryPending: true });
    const elapsed = Date.now() - started;
    if (elapsed < 650) await new Promise((resolve) => setTimeout(resolve, 650 - elapsed));
    if (next && next.ok) {
      const count = Array.isArray(next.lessons) ? next.lessons.length : 0;
      showToast(
        count
          ? `Lista atualizada — ${count} ${count === 1 ? "aula" : "aulas"}`
          : "Lista atualizada — nenhuma aula salva ainda",
        false,
        2600
      );
    }
  } finally {
    manualBusy = false;
    setRefreshBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------

els.name.addEventListener("input", () => {
  nameEdited = true;
});

function onSearchInput() {
  searchQuery = els.search.value;
  captureSig = "";
  renderCaptures();
}

els.search.addEventListener("input", onSearchInput);
els.search.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && els.search.value) {
    event.preventDefault();
    els.search.value = "";
    onSearchInput();
  }
});
els.clearSearch.addEventListener("click", () => {
  els.search.value = "";
  onSearchInput();
  els.search.focus();
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target;
  const tag = target && target.tagName ? target.tagName.toLowerCase() : "";
  if (tag === "input" || tag === "textarea" || tag === "select" || (target && target.isContentEditable)) return;
  event.preventDefault();
  els.search.focus();
  els.search.select();
});

els.tabAudio.addEventListener("click", () => setCaptureTab("audio"));
els.tabMaster.addEventListener("click", () => setCaptureTab("master"));
for (const tabButton of [els.tabAudio, els.tabMaster]) {
  tabButton.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = tabButton === els.tabAudio ? els.tabMaster : els.tabAudio;
    next.focus();
    setCaptureTab(next === els.tabMaster ? "master" : "audio");
  });
}

els.destLocal.addEventListener("click", () => setDestination("local"));
els.destDrive.addEventListener("click", () => setDestination("drive"));

async function setDestination(destination) {
  if (!state || state.settings.defaultDestination === destination) return;
  state.settings.defaultDestination = destination;
  renderDestination();
  const res = await bg({ type: "save-settings", patch: { defaultDestination: destination } });
  if (!res || !res.ok) showToast((res && res.error) || "Não consegui salvar o destino padrão.", true);
  else if (destination === "drive" && (!state.drive || !state.drive.connected)) {
    showToast("Para salvar no Google Drive, conecte sua conta nas configurações.", false, 3500);
  }
}

els.destInfo.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (action === "choose-folder") {
    await chooseFolder();
  } else if (action === "reauth-folder") {
    await reauthorizeFolder();
  } else if (action === "open-options") {
    openOptions();
  }
});

function lessonFromCard(node) {
  if (!state || !node) return null;
  const key = node.dataset.key || "";
  return (state.lessons || []).find((lesson) => lesson.key === key) || null;
}

els.captures.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button || !state) return;
  const card = button.closest(".capture");
  const lesson = lessonFromCard(card);
  if (!lesson) return;
  const source = card.dataset.source === "master" ? "master" : "audio";
  const action = button.dataset.action;

  if (action === "quality") {
    if (!button.hasAttribute("data-quality")) return;
    const quality = button.dataset.quality || "";
    chosenQuality.set(lesson.key, quality);
    captureSig = "";
    renderCaptures();
    const againCard = Array.from(els.captures.querySelectorAll(".capture")).find(
      (node) => node.dataset.key === lesson.key
    );
    const again = againCard
      ? Array.from(againCard.querySelectorAll('[data-action="quality"]')).find(
          (node) => node.dataset.quality === quality
        )
      : null;
    if (again) again.focus();
    return;
  }

  if (action === "download") {
    button.disabled = true;
    try {
      await startDownload(lesson, source);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
    return;
  }

  if (action === "copy") {
    const url = lessonSourceUrl(lesson, source, selectedQuality(lesson));
    if (!url) {
      showToast("Essa aula ainda não tem uma URL de áudio.", true, 3000);
      return;
    }
    const ok = await copyText(url);
    if (ok) {
      button.classList.add("copied");
      button.textContent = "✓ URL copiada";
      setTimeout(() => {
        if (!button.isConnected) return;
        button.classList.remove("copied");
        button.textContent = "Copiar URL";
      }, 1600);
    }
    showToast(ok ? "URL copiada para a área de transferência." : "Não consegui copiar a URL.", !ok, 2200);
  }
});

els.jobs.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  onJobAction(button.dataset.action, button.dataset.id).catch((error) => {
    showToast(errorMessage(error), true, 4000);
  });
});

els.clearFinished.addEventListener("click", async () => {
  const res = await bg({ type: "clear-finished" });
  if (!res || !res.ok) showToast((res && res.error) || "Não consegui limpar a lista.", true);
  else showToast("Downloads concluídos removidos da lista.", false, 2000);
  await refresh();
});

els.refreshBtn.addEventListener("click", () => {
  manualRefresh().catch((error) => showToast(errorMessage(error), true, 4000));
});

els.optionsBtn.addEventListener("click", openOptions);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh().catch(() => {});
});

refresh().catch(() => {});
setInterval(() => {
  if (!document.hidden) refresh().catch(() => {});
}, 700);
