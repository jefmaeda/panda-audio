// Popup: mostra o áudio capturado na aba, escolhe nome/destino, enfileira o
// download e acompanha a fila. O trabalho pesado fica no service worker/offscreen.

import {
  formatBytes,
  formatDate,
  cleanTitle,
  audioQuality,
  formatMinutes,
  labelCaptures,
  isHttpUrl,
  sanitizeName,
  titleToName,
  errorMessage,
} from "./lib/util.js";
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
let picking = false;
let refreshing = false;
let captureSig = "";
let jobsSig = "";
let toastTimer = null;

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

async function startDownload(capture) {
  if (!state || !capture) return;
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

  const labels = labeledCaptures();
  const captureIndex = (state.captures || []).indexOf(capture);
  const label = captureIndex >= 0 ? labels[captureIndex] : null;
  const suggested = settings.autoName && label ? suggestedCaptureName(label) : "";
  const typed = els.name.value.trim();
  if (!nameEdited && suggested) els.name.value = suggested;
  const fallback = suggested || "Aula";
  const name = sanitizeName((nameEdited ? typed : "") || suggested || typed || fallback);
  const sourceTitle = (label && label.title) || "";

  const res = await bg({
    type: "start-job",
    url: capture.url,
    name,
    destination,
    tabId: state.tab ? state.tab.id : null,
    pageUrl: state.tab ? state.tab.url : "",
    sourceTitle,
    quality: capture.quality || audioQuality(capture.url),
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
  els.versionLine.textContent = `v${state.version} • só o áudio, sem app local`;
  const tab = state.tab;
  els.tabHost.textContent = tab ? (cleanTitle(tab.title) || titleToName(tab.title) || "aba atual") : "sem aba ativa";
  els.tabHost.title = tab ? cleanTitle(tab.title) : "";
}

function labeledCaptures() {
  return labelCaptures((state && state.captures) || [], (state && state.tab && state.tab.title) || "");
}

function suggestedCaptureName(label) {
  return label && label.title ? titleToName(label.title) : "";
}

function renderName() {
  if (!state) return;
  const first = labeledCaptures().find((item) => item.title) || null;
  const auto = state.settings.autoName && first ? titleToName(first.title) : "";
  if (!nameEdited) {
    els.name.value = auto;
    els.name.placeholder = state.settings.autoName ? "Aula" : "Digite um nome ou deixe em branco";
  }
}

function thumbNode(capture, isMaster) {
  const wrap = h("div", { class: "capture-thumb", "aria-hidden": "true" });
  const fallback = () => h("span", { class: "thumb-fallback", text: isMaster ? "≡" : "♪" });
  const thumbnail = isHttpUrl(capture.thumbnail || "") ? capture.thumbnail : "";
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

function captureSubText(capture, isMaster) {
  const details = [];
  const author = cleanTitle(capture.author || "");
  if (author) details.push(author);
  const duration = Number(capture.duration) > 0 ? formatMinutes(capture.duration) : "";
  if (duration) details.push(duration);
  details.push(isMaster ? "Índice do player: não tem som." : "Pronto para baixar.");
  return details.join(" • ");
}

function renderCaptures() {
  const captures = (state && state.captures) || [];
  const tabId = state && state.tab ? state.tab.id : null;
  const tabTitle = state && state.tab ? cleanTitle(state.tab.title) : "";
  const labels = labelCaptures(captures, tabTitle);
  const audios = [];
  const masters = [];
  labels.forEach((item, index) => {
    if (item.capture.kind === "audio") audios.push({ item, index });
    else masters.push({ item, index });
  });

  // A aba Áudios é a padrão. Se a aba Playlist mestre ficar vazia e houver
  // áudios, volta para Áudios em vez de deixar o usuário num vazio.
  if (captureTab === "master" && masters.length === 0 && audios.length > 0) captureTab = "audio";

  const onAudio = captureTab === "audio";
  const visible = onAudio ? audios : masters;
  els.tabAudio.classList.toggle("active", onAudio);
  els.tabMaster.classList.toggle("active", !onAudio);
  els.tabAudio.setAttribute("aria-selected", String(onAudio));
  els.tabMaster.setAttribute("aria-selected", String(!onAudio));
  els.countAudio.textContent = String(audios.length);
  els.countMaster.textContent = String(masters.length);
  els.captures.setAttribute("aria-labelledby", onAudio ? "tabAudio" : "tabMaster");
  els.masterInfo.hidden = !(!onAudio && masters.length > 0);

  const sig = JSON.stringify([
    captureTab,
    tabId,
    tabTitle,
    audios.length,
    masters.length,
    labels.map((item) => [
      item.capture.url, item.capture.kind, item.capture.ts,
      item.capture.title, item.capture.pageTitle, item.capture.metaSource,
      item.capture.thumbnail, item.capture.quality, item.capture.duration,
      item.capture.author, item.capture.metaPending,
      item.title, item.metaPending,
    ]),
  ]);
  if (sig === captureSig) return;
  captureSig = sig;

  els.captures.replaceChildren();
  els.empty.hidden = visible.length > 0;
  if (!visible.length) {
    if (!onAudio) {
      els.emptyTitle.textContent = "Nenhuma playlist mestre capturada nesta aba.";
      els.emptyText.textContent = "Ela aparece junto com o player e não é necessária para baixar o áudio.";
    } else if (masters.length > 0) {
      els.emptyTitle.textContent = "Nenhum áudio direto capturado ainda.";
      els.emptyText.textContent = "Há playlist mestre nesta aba. Abra a aba “Playlist mestre” ou dê play de novo na aula.";
    } else {
      els.emptyTitle.textContent = "Nada capturado nesta aba ainda.";
      els.emptyText.textContent = "Dê play na aula e espere o vídeo carregar. Se o áudio já estava tocando, recarregue a página.";
    }
  } else {
    els.emptyTitle.textContent = "Nada capturado nesta aba ainda.";
    els.emptyText.textContent = "Dê play na aula e espere o vídeo carregar. Se o áudio já estava tocando, recarregue a página.";
  }

  visible.forEach(({ item, index }) => {
    const capture = item.capture;
    const isMaster = capture.kind !== "audio";
    const when = capture.ts ? new Date(capture.ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "";
    const quality = String(capture.quality || audioQuality(capture.url) || "").trim();
    const pill = isMaster ? "PLAYLIST MESTRE" : quality ? `ÁUDIO • ${quality}` : "ÁUDIO";
    const pending = !item.title && item.metaPending;
    const title = item.title || (pending ? "Identificando a gravação…" : "Aula sem título");
    const sub = captureSubText(capture, isMaster);
    const typeLabel = isMaster ? "Playlist mestre" : "Áudio";
    const card = h(
      "div",
      {
        class: `capture ${isMaster ? "master" : "audio"}`,
        role: "group",
        "aria-label": `${typeLabel}: ${title}`,
      },
      thumbNode(capture, isMaster),
      h(
        "div",
        { class: "capture-body" },
        h(
          "div",
          { class: "capture-top" },
          h("span", { class: "pill", text: pill }),
          h("span", { class: "time", text: when ? `capturado às ${when}` : "" })
        ),
        h("div", { class: `capture-title${pending ? " pending" : ""}`, title: item.title || "", text: title }),
        h("div", { class: "capture-sub", text: sub }),
        h(
          "div",
          { class: "capture-actions" },
          h("button", { class: "primary", type: "button", dataset: { action: "download", index }, text: isMaster ? "Baixar áudio" : "Baixar este áudio" }),
          h("button", { class: "ghost", type: "button", dataset: { action: "copy", index }, text: "Copiar URL" })
        )
      )
    );
    els.captures.append(card);
  });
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

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const next = await bg({ type: "get-state" });
    if (!next || !next.ok) {
      if (next && next.error) showToast(next.error, true, 4000);
      return;
    }
    state = next;
    try {
      localDir = await queryLocalDirPermission();
    } catch (error) {
      localDir = { handle: null, state: "unknown" };
    }
    render();
  } finally {
    refreshing = false;
  }
}

// ---------------------------------------------------------------------------
// Eventos
// ---------------------------------------------------------------------------

els.name.addEventListener("input", () => {
  nameEdited = true;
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

els.captures.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button || !state) return;
  const capture = state.captures[Number(button.dataset.index)];
  if (!capture) return;
  if (button.dataset.action === "download") {
    button.disabled = true;
    try {
      await startDownload(capture);
    } finally {
      button.disabled = false;
    }
  } else if (button.dataset.action === "copy") {
    const ok = await copyText(capture.url);
    showToast(ok ? "URL copiada para a área de transferência." : "Não consegui copiar a URL.", !ok, 2500);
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

els.refreshBtn.addEventListener("click", async () => {
  els.refreshBtn.disabled = true;
  captureSig = ""; // força redesenhar as capturas
  await refresh();
  els.refreshBtn.disabled = false;
});

els.optionsBtn.addEventListener("click", openOptions);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

refresh();
setInterval(() => {
  if (!document.hidden) refresh().catch(() => {});
}, 700);
