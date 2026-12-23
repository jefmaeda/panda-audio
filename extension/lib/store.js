// Armazenamento da extensão: configurações, fila, histórico, token do Drive e
// capturas por aba. Usa chrome.storage.local (persistente) e session (por sessão).

import { deepMerge, randomId, sanitizeName, formatBytes } from "./util.js";

export const DEFAULT_SETTINGS = {
  version: 2,
  defaultDestination: "local",
  autoName: true,
  organizeByMonth: false,
  notifications: true,
  localFolderName: "",
  drive: {
    clientId: "",
    clientSecret: "",
    scope: "drive.file", // "drive.file" (pasta Panda Audio) ou "drive" (qualquer pasta)
    folderId: "",
    folderName: "Panda Audio",
    email: "",
  },
  // Usados apenas em testes automatizados; ficam vazios no uso normal.
  debugDriveBase: "",
  debugTokenUrl: "",
  debugOembedBase: "",
};

export async function getSettings() {
  const data = await chrome.storage.local.get("settings");
  const stored = data.settings || {};
  const merged = deepMerge(DEFAULT_SETTINGS, stored);
  merged.drive = deepMerge(DEFAULT_SETTINGS.drive, stored.drive || {});
  return merged;
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = deepMerge(current, patch || {});
  next.drive = deepMerge(current.drive, (patch && patch.drive) || {});
  await chrome.storage.local.set({ settings: next });
  return next;
}

// ---------------------------------------------------------------------------
// Autenticação do Google Drive (token fica só neste computador)
// ---------------------------------------------------------------------------

export async function getDriveAuth() {
  const data = await chrome.storage.local.get("driveAuth");
  return data.driveAuth || null;
}

export async function saveDriveAuth(auth) {
  await chrome.storage.local.set({ driveAuth: auth || null });
}

export async function clearDriveAuth() {
  await chrome.storage.local.remove("driveAuth");
}

// ---------------------------------------------------------------------------
// Fila de downloads
// ---------------------------------------------------------------------------

export async function getJobs() {
  const data = await chrome.storage.local.get("jobs");
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function saveJobs(jobs) {
  let list = Array.isArray(jobs) ? jobs.slice() : [];
  if (list.length > 60) {
    // Mantém os ativos e os mais recentes.
    const active = list.filter((j) => j.status === "running" || j.status === "queued");
    const finished = list.filter((j) => !(j.status === "running" || j.status === "queued"));
    list = [...active, ...finished].slice(0, 60);
  }
  await chrome.storage.local.set({ jobs: list });
  return list;
}

export async function addJob(job) {
  const jobs = await getJobs();
  const entry = {
    id: randomId(),
    status: "queued",
    progress: { phase: "queued", percent: 0 },
    resume: {},
    log: [],
    createdAt: Date.now(),
    ...job,
  };
  jobs.unshift(entry);
  await saveJobs(jobs);
  return entry;
}

export async function updateJob(id, patch) {
  const jobs = await getJobs();
  const index = jobs.findIndex((j) => j.id === id);
  if (index < 0) return null;
  jobs[index] = { ...jobs[index], ...patch };
  await saveJobs(jobs);
  return jobs[index];
}

export async function removeJob(id) {
  const jobs = await getJobs();
  await saveJobs(jobs.filter((j) => j.id !== id));
}

export async function getJob(id) {
  const jobs = await getJobs();
  return jobs.find((j) => j.id === id) || null;
}

// ---------------------------------------------------------------------------
// Histórico (para mostrar, evitar duplicados e abrir no Drive)
// ---------------------------------------------------------------------------

export async function getHistory() {
  const data = await chrome.storage.local.get("history");
  return Array.isArray(data.history) ? data.history : [];
}

export async function addHistory(entry) {
  const history = await getHistory();
  const item = {
    id: randomId(),
    date: Date.now(),
    ...entry,
  };
  history.unshift(item);
  await chrome.storage.local.set({ history: history.slice(0, 100) });
  return item;
}

export async function clearHistory() {
  await chrome.storage.local.remove("history");
}

export function historySummary(entry) {
  const bits = [];
  if (entry.size) bits.push(formatBytes(entry.size));
  if (entry.destination === "drive") bits.push("Google Drive");
  else bits.push("Computador");
  return bits.join(" • ");
}

// ---------------------------------------------------------------------------
// Capturas de áudio por aba (chrome.storage.session)
// ---------------------------------------------------------------------------

export function captureKey(tabId) {
  return `tab_${tabId}`;
}

export async function getCaptures(tabId) {
  if (tabId === undefined || tabId === null) return [];
  const key = captureKey(tabId);
  try {
    const data = await chrome.storage.session.get(key);
    return (data[key] && data[key].captures) || [];
  } catch (e) {
    return [];
  }
}

export async function clearCaptures(tabId) {
  if (tabId === undefined || tabId === null) return;
  try {
    await chrome.storage.session.remove(captureKey(tabId));
  } catch (e) {
    // A aba pode já ter fechado; ignora.
  }
}

export { sanitizeName };
