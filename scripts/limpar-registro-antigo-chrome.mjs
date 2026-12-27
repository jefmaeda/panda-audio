#!/usr/bin/env node
// Remove do perfil do Chrome um registro antigo de extensão descompactada do
// Panda Audio que ficou apontando para a mesma pasta com outro ID.
//
// Isso acontece quando a extensão muda de ID (por exemplo, ao passar a declarar
// "key" no manifest): o Chrome fica com duas entradas descompactadas para a
// mesma pasta; a antiga falha ao carregar e impede a atual de carregar ao abrir
// o navegador.
//
// O script mexe só no necessário e de forma compatível com a integridade do
// "Secure Preferences":
//   - tira a entrada antiga de extensions.settings, o MAC legado e o hash
//     criptografado dela;
//   - recalcula o super_mac (HMAC legado) depois da remoção;
//   - apaga o super_encrypted_hash antigo (o Chrome recalcula ao abrir);
//   - tira o ID antigo das listas de extensões fixadas no Preferences
//     (extensions.pinned_extensions e account_values.extensions.pinned_extensions).
//
// Uso (Windows, com o Chrome totalmente fechado):
//   node scripts/limpar-registro-antigo-chrome.mjs --dry-run
//   node scripts/limpar-registro-antigo-chrome.mjs
//
// Opções:
//   --dry-run                 só mostra o que seria feito
//   --profile <nome>          perfil do Chrome (padrão: último usado no Local State)
//   --user-data-dir <pasta>   pasta "User Data" do Chrome (padrão: instalação local)
//   --extension <pasta>       pasta da extensão (padrão: ../extension ao lado do script)
//   --backup-dir <pasta>      onde guardar o backup (padrão: PandaAudio/backups)
//   -h, --help                mostra esta ajuda

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXTENSION_DIR = path.resolve(SCRIPT_DIR, "..", "extension");
const OPTION_KEYS = new Map([
  ["--profile", "profile"],
  ["--user-data-dir", "userDataDir"],
  ["--extension", "extensionDir"],
  ["--backup-dir", "backupDir"],
]);

// Seed HMAC gravada em resources.pak (IDR_PREF_HASH_SEED_BIN) do Google Chrome.
// O script confere o super_mac existente antes de gravar; se o Chrome mudar
// essa seed, ele para com erro em vez de gravar um MAC inválido.
const PREF_HASH_SEED = Buffer.from(
  "e748f336d85ea5f9dcdf25d8f347a65b4cdf667600f02df6724a2af18a212d26" +
    "b788a25086910cf3a90313696871f3dc05823730c91df8ba5c4fd9c884b505a8",
  "hex"
);

const DEVICE_SID_PS = `
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class PandaSid {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool GetComputerNameW(StringBuilder lpBuffer, ref uint nSize);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool LookupAccountNameW(string lpSystemName, string lpAccountName, byte[] Sid, ref uint cbSid, StringBuilder ReferencedDomainName, ref uint cchReferencedDomainName, out uint peUse);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool ConvertSidToStringSidW(byte[] Sid, out IntPtr ptrSid);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr LocalFree(IntPtr hMem);
  public static string Get() {
    var sb = new StringBuilder(256); uint size = 256;
    if (!GetComputerNameW(sb, ref size)) throw new Exception("GetComputerNameW: " + Marshal.GetLastWin32Error());
    string name = sb.ToString();
    uint sidSize = 68; var sid = new byte[68];
    var domain = new StringBuilder(128); uint domainSize = 128; uint use;
    if (!LookupAccountNameW(null, name, sid, ref sidSize, domain, ref domainSize, out use)) {
      sid = new byte[sidSize]; domain = new StringBuilder((int)domainSize);
      if (!LookupAccountNameW(null, name, sid, ref sidSize, domain, ref domainSize, out use)) throw new Exception("LookupAccountNameW: " + Marshal.GetLastWin32Error());
    }
    IntPtr p;
    if (!ConvertSidToStringSidW(sid, out p)) throw new Exception("ConvertSidToStringSidW: " + Marshal.GetLastWin32Error());
    try { return Marshal.PtrToStringUni(p); } finally { LocalFree(p); }
  }
}
`;

class UserError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseArgs(argv) {
  const options = { dryRun: false, help: false, profile: "", userDataDir: "", extensionDir: "", backupDir: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run" || arg === "-n") {
      options.dryRun = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const key = OPTION_KEYS.get(flag);
    if (!key) throw new UserError(`Opção desconhecida: ${arg}`);
    const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!value) throw new UserError(`Faltou o valor de ${flag}.`);
    options[key] = value;
  }
  return options;
}

function helpText() {
  return [
    "Limpa o registro antigo de uma extensão descompactada do Panda Audio no perfil do Chrome (Windows).",
    "",
    "Uso:",
    "  node scripts/limpar-registro-antigo-chrome.mjs --dry-run",
    "  node scripts/limpar-registro-antigo-chrome.mjs",
    "",
    "Opções:",
    "  --dry-run                 só mostra o que seria feito, sem alterar nada",
    "  --profile <nome>          perfil do Chrome (padrão: último usado no Local State)",
    "  --user-data-dir <pasta>   pasta \"User Data\" do Chrome",
    "  --extension <pasta>       pasta da extensão (padrão: ../extension ao lado do script)",
    "  --backup-dir <pasta>      onde guardar o backup antes de gravar",
    "  -h, --help                mostra esta ajuda",
    "",
    "Feche o Chrome por completo antes de rodar sem --dry-run.",
  ].join("\n");
}

function defaultUserDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "Google", "Chrome", "User Data");
}

function defaultBackupBase() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "PandaAudio", "backups");
}

function comparablePath(value) {
  let normalized = path.resolve(value).toLowerCase();
  return normalized.replace(/[\\/]+$/, "");
}

function extensionIdFromKey(keyBase64) {
  const der = Buffer.from(String(keyBase64 || "").replace(/\s+/g, ""), "base64");
  if (der.length < 50) throw new UserError("A chave pública do manifest parece inválida.");
  const hash = crypto.createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

function readExtensionInfo(extensionDir) {
  const dir = path.resolve(extensionDir);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new UserError(`Não encontrei o manifest em ${manifestPath}.`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new UserError(`Não consegui ler ${manifestPath}: ${error.message}`);
  }
  if (!manifest.key) {
    throw new UserError('O manifest não tem a chave "key"; sem ela o ID da extensão muda com a pasta.');
  }
  const id = extensionIdFromKey(manifest.key);
  if (!/^[a-p]{32}$/.test(id)) throw new UserError("Não consegui calcular um ID válido a partir do manifest.");
  return { dir, manifestPath, id, name: manifest.name || "extensão", version: manifest.version || "" };
}

function resolveProfile(userDataDir, requested) {
  if (requested) {
    if (/[\\/]/.test(requested) || requested === "." || requested === "..") {
      throw new UserError('Use só o nome do perfil em --profile (ex.: "Profile 1" ou "Default").');
    }
    return requested;
  }
  try {
    const localState = JSON.parse(fs.readFileSync(path.join(userDataDir, "Local State"), "utf8"));
    const lastUsed = localState && localState.profile && localState.profile.last_used;
    if (typeof lastUsed === "string" && lastUsed && !/[\\/]/.test(lastUsed)) return lastUsed;
  } catch (error) {
    // Sem Local State legível: tenta o perfil padrão.
  }
  return "Default";
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new UserError(`Não consegui ler ${file}: ${error.message}`);
  }
  try {
    return { raw, data: JSON.parse(raw), stat: fs.statSync(file) };
  } catch (error) {
    throw new UserError(`O arquivo ${file} não parece ser um JSON válido (${error.message}). Nada foi alterado.`);
  }
}

function windowsProcesses() {
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq chrome.exe", "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10000,
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^"chrome\.exe",/i.test(line))
      .map((line) => {
        const cells = line.match(/"(?:[^"]|"")*"/g) || [];
        return { pid: (cells[1] || "").replace(/"/g, "") };
      });
  } catch (error) {
    return null;
  }
}

function windowsChromeCommandLines() {
  try {
    const script = [
      "$lines = @(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | ForEach-Object { $_.CommandLine })",
      "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($lines -join \"`n\")))",
    ].join("; ");
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    }).trim();
    if (!out) return [];
    return Buffer.from(out, "base64").toString("utf8").split(/\r?\n/).filter(Boolean);
  } catch (error) {
    return null;
  }
}

function isProfileInUse(userDataDir) {
  const processes = windowsProcesses();
  if (processes === null) return { inUse: true, pids: [], uncertain: true };
  if (!processes.length) return { inUse: false, pids: [], uncertain: false };
  const pids = processes.map((p) => p.pid);
  if (comparablePath(userDataDir) === comparablePath(defaultUserDataDir())) {
    return { inUse: true, pids, uncertain: false };
  }
  const lines = windowsChromeCommandLines();
  if (lines === null) return { inUse: true, pids, uncertain: true };
  const target = comparablePath(userDataDir);
  const inUse = lines.some((line) => line.toLowerCase().replace(/["']/g, "").includes(target));
  return { inUse, pids: inUse ? pids : [], uncertain: false };
}

function windowsMachineSid() {
  if (process.platform !== "win32") {
    throw new UserError("Este utilitário só funciona no Windows (Chrome/Edge usam o SID da máquina no HMAC).");
  }
  const script = `Add-Type -TypeDefinition @'\n${DEVICE_SID_PS}\n'@\n[PandaSid]::Get()`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    }).trim();
    if (!/^S-1-5-21-\d+-\d+-\d+$/.test(out)) throw new Error(`SID inesperado: ${out}`);
    return out;
  } catch (error) {
    throw new UserError(`Não consegui obter o SID da máquina para recalcular a assinatura do Chrome: ${error.message}`);
  }
}

// --- Serialização e HMAC iguais às do Chrome (Secure Preferences) ---------

function removeEmpty(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const cleaned = removeEmpty(item);
      if (cleaned !== null && cleaned !== undefined) out.push(cleaned);
    }
    return out.length ? out : null;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const cleaned = removeEmpty(item);
      if (cleaned !== null && cleaned !== undefined) out[key] = cleaned;
    }
    return Object.keys(out).length ? out : null;
  }
  return value;
}

function chromeJson(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (Number.isInteger(value)) return String(value);
    let text = String(value);
    if (!/[.eE]/.test(text)) text += ".0";
    return text;
  }
  if (typeof value === "string") {
    return JSON.stringify(value)
      .replace(/</g, "\\u003C")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
  }
  if (Array.isArray(value)) return `[${value.map(chromeJson).join(",")}]`;
  if (typeof value === "object") {
    // O Chrome guarda dicts ordenados por chave; a ordem importa no HMAC.
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${chromeJson(key)}:${chromeJson(value[key])}`).join(",")}}`;
  }
  throw new Error(`Tipo não suportado no JSON: ${typeof value}`);
}

function legacyMac(deviceId, prefPath, value) {
  const cleaned = value && typeof value === "object" ? removeEmpty(value) || {} : value;
  const message = deviceId + prefPath + chromeJson(cleaned);
  return crypto.createHmac("sha256", PREF_HASH_SEED).update(message, "utf8").digest("hex").toUpperCase();
}

// --- Limpeza -----------------------------------------------------------------

function collectStaleIds(data, extensionPath, expectedId) {
  const stale = [];
  const settings = data && data.extensions && data.extensions.settings;
  if (!settings || typeof settings !== "object") return stale;
  for (const [id, entry] of Object.entries(settings)) {
    if (!entry || typeof entry !== "object") continue;
    if (id === expectedId) continue;
    if (!/^[a-p]{32}$/.test(id)) continue;
    if (entry.location !== 4) continue;
    if (typeof entry.path !== "string" || !entry.path.trim()) continue;
    if (comparablePath(entry.path) !== extensionPath) continue;
    stale.push({ id, path: entry.path, disableReasons: Array.isArray(entry.disable_reasons) ? entry.disable_reasons : [] });
  }
  return stale;
}

function removeKey(object, id) {
  if (!object || typeof object !== "object") return false;
  if (!Object.prototype.hasOwnProperty.call(object, id)) return false;
  delete object[id];
  return true;
}

function previewSecurePreferences(data, staleIds, staleSet, deviceId, expectedId) {
  const changes = [];
  const settings = data && data.extensions && data.extensions.settings;
  const macs = data && data.protection && data.protection.macs;
  const extMacs = macs && macs.extensions;
  if (!settings || typeof settings !== "object") throw new UserError("O Secure Preferences não tem extensions.settings.");
  if (!extMacs || typeof extMacs !== "object") throw new UserError("O Secure Preferences não tem protection.macs.extensions.");

  const originalSuperMac = data.protection.super_mac;
  const calculatedSuperMac = legacyMac(deviceId, "", macs);
  if (!originalSuperMac || String(originalSuperMac).toUpperCase() !== calculatedSuperMac) {
    throw new UserError(
      "A assinatura atual do Secure Preferences não confere com a esperada para este Chrome. " +
        "Nada foi alterado. (Chrome muito novo ou perfil diferente do previsto?)"
    );
  }
  if (!staleIds.length) return { changes, calculatedSuperMac, originalSuperMac };

  for (const id of staleIds) {
    if (removeKey(settings, id)) changes.push(`removeu extensions.settings[${id}]`);
    if (removeKey(extMacs.settings, id)) changes.push(`removeu protection.macs.extensions.settings[${id}]`);
    if (removeKey(extMacs.settings_encrypted_hash, id)) {
      changes.push(`removeu protection.macs.extensions.settings_encrypted_hash[${id}]`);
    }
    // Remove também de outros pontos do bloco de extensões, se existirem.
    for (const holder of [extMacs.install, extMacs.ui]) {
      if (removeKey(holder, id)) changes.push(`removeu ${id} de protection.macs.extensions`);
    }
  }

  if (data.protection.super_encrypted_hash) {
    delete data.protection.super_encrypted_hash;
    changes.push("removeu protection.super_encrypted_hash (o Chrome recalcula ao abrir)");
  }
  data.protection.super_mac = legacyMac(deviceId, "", data.protection.macs);
  changes.push("recalculou protection.super_mac");

  const expectedPresent = Object.prototype.hasOwnProperty.call(settings, expectedId);
  return { changes, calculatedSuperMac, originalSuperMac, expectedPresent };
}

function cleanPreferences(data, staleSet) {
  const changes = [];
  if (!data || typeof data !== "object") return changes;
  const settings = data.extensions && data.extensions.settings;
  if (settings && typeof settings === "object") {
    for (const id of staleSet) {
      if (removeKey(settings, id)) changes.push(`removeu extensions.settings[${id}] de Preferences`);
    }
  }
  const pinnedLists = [
    ["extensions.pinned_extensions", data.extensions && data.extensions.pinned_extensions],
    ["account_values.extensions.pinned_extensions", data.account_values && data.account_values.extensions && data.account_values.extensions.pinned_extensions],
  ];
  for (const [label, pinned] of pinnedLists) {
    if (!Array.isArray(pinned)) continue;
    const removed = pinned.filter((id) => staleSet.has(id));
    if (!removed.length) continue;
    const kept = pinned.filter((id) => !staleSet.has(id));
    if (label.startsWith("account_values.")) data.account_values.extensions.pinned_extensions = kept;
    else data.extensions.pinned_extensions = kept;
    for (const id of removed) changes.push(`removeu ${id} de ${label}`);
  }
  return changes;
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function backupFiles(files, backupBase) {
  let backupDir = path.join(backupBase, `chrome-cleanup-${timestamp()}`);
  for (let suffix = 2; fs.existsSync(backupDir); suffix++) {
    backupDir = path.join(backupBase, `chrome-cleanup-${timestamp()}-${suffix}`);
  }
  fs.mkdirSync(backupDir, { recursive: true });
  for (const item of files) {
    const destination = path.join(backupDir, path.basename(item.file));
    fs.copyFileSync(item.file, destination);
    if (fs.statSync(item.file).size !== fs.statSync(destination).size) {
      throw new UserError(`O backup de ${path.basename(item.file)} saiu com tamanho diferente. Nada foi alterado.`);
    }
  }
  return backupDir;
}

function stageJson(file, data, mode) {
  const tmp = path.join(path.dirname(file), `${path.basename(file)}.panda-tmp-${process.pid}`);
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeFileSync(fd, JSON.stringify(data), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return tmp;
}

function cleanupStaged(staged) {
  for (const item of staged) {
    try {
      if (!item.renamed && fs.existsSync(item.tmp)) fs.unlinkSync(item.tmp);
    } catch (error) {
      // melhor esforço
    }
  }
}

function commitStaged(staged, backupDir) {
  const renamed = [];
  try {
    for (const item of staged) {
      fs.renameSync(item.tmp, item.file);
      item.renamed = true;
      renamed.push(item);
    }
  } catch (error) {
    cleanupStaged(staged);
    for (const item of renamed) {
      try {
        fs.copyFileSync(path.join(backupDir, path.basename(item.file)), item.file);
      } catch (restoreError) {
        // melhor esforço; o backup continua disponível
      }
    }
    throw new UserError(`Não consegui gravar as alterações${error && error.message ? ` (${error.message})` : ""}. Os arquivos originais foram restaurados a partir do backup.`);
  }
}

function readDevMode(targets) {
  for (const target of targets) {
    const ui = target.data && target.data.extensions && target.data.extensions.ui;
    if (ui && typeof ui.developer_mode === "boolean") return ui.developer_mode;
  }
  return null;
}

function printSummary(targets, stale, staleIds) {
  console.log("");
  console.log("Registros antigos encontrados:");
  if (!stale.length) {
    console.log("  (nenhum)");
    return;
  }
  for (const item of stale) {
    console.log(`  - ${item.id}  location 4, disable_reasons [${item.disableReasons.join(", ")}]`);
    console.log(`    pasta: ${item.path}`);
    console.log(`    presente em: ${item.foundIn.join(", ")}`);
  }
  console.log("");
  console.log(`IDs antigos a remover: ${staleIds.join(", ")}`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(helpText());
    return 0;
  }
  if (process.platform !== "win32") {
    throw new UserError("Este utilitário só funciona no Windows.");
  }

  const extension = readExtensionInfo(options.extensionDir || DEFAULT_EXTENSION_DIR);
  const userDataDir = path.resolve(options.userDataDir || defaultUserDataDir());
  if (!fs.existsSync(userDataDir)) throw new UserError(`Não encontrei a pasta do Chrome: ${userDataDir}`);
  const profileName = resolveProfile(userDataDir, options.profile);
  const profileDir = path.join(userDataDir, profileName);
  if (!fs.existsSync(profileDir)) throw new UserError(`Não encontrei o perfil "${profileName}" em ${userDataDir}.`);

  const targets = [];
  for (const name of ["Secure Preferences", "Preferences"]) {
    const file = path.join(profileDir, name);
    const parsed = readJsonFile(file);
    if (parsed) targets.push({ name, file, data: parsed.data, stat: parsed.stat });
  }
  if (!targets.length) throw new UserError(`O perfil "${profileName}" não tem Secure Preferences nem Preferences.`);
  const secureTarget = targets.find((target) => target.name === "Secure Preferences");
  if (!secureTarget) throw new UserError(`O perfil "${profileName}" não tem Secure Preferences.`);

  const extensionPath = comparablePath(extension.dir);
  const staleById = new Map();
  for (const target of targets) {
    for (const stale of collectStaleIds(target.data, extensionPath, extension.id)) {
      if (!staleById.has(stale.id)) staleById.set(stale.id, { ...stale, foundIn: [] });
      staleById.get(stale.id).foundIn.push(target.name);
    }
  }
  const stale = [...staleById.values()];
  const staleIds = stale.map((item) => item.id);
  const staleSet = new Set(staleIds);

  const inUse = isProfileInUse(userDataDir);
  const devMode = readDevMode(targets);

  console.log(`Perfil:    ${profileDir}`);
  console.log(`Extensão:  ${extension.dir}`);
  console.log(`ID atual:  ${extension.id} (${extension.name} v${extension.version})`);
  console.log(`Arquivos analisados: ${targets.map((target) => target.name).join(", ")}`);
  printSummary(targets, stale, staleIds);
  console.log("");
  console.log(inUse.inUse ? `Chrome em execução: sim${inUse.pids.length ? ` (PID ${inUse.pids.slice(0, 8).join(", ")}${inUse.pids.length > 8 ? ", …" : ""})` : ""}` : "Chrome em execução: não");
  if (devMode === false) {
    console.log("Aviso: o Modo do desenvolvedor está desligado neste perfil; o Chrome 159+ não carrega extensão descompactada sem ele.");
  }
  console.log("");

  if (!stale.length) {
    console.log("Nada para limpar: não há registro antigo apontando para esta pasta.");
    return 0;
  }

  if (options.dryRun) {
    // Valida a assinatura e mostra o que mudaria, sem gravar nada.
    const deviceId = windowsMachineSid();
    const securePreview = previewSecurePreferences(secureTarget.data, staleIds, staleSet, deviceId, extension.id);
    const prefChanges = targets
      .filter((target) => target.name === "Preferences")
      .flatMap((target) => cleanPreferences(structuredClone(target.data), staleSet));
    console.log("Secure Preferences:");
    for (const change of securePreview.changes) console.log(`  - ${change}`);
    if (securePreview.expectedPresent !== undefined) {
      console.log(`  - ID atual em extensions.settings: ${securePreview.expectedPresent ? "presente" : "AUSENTE"}`);
    }
    console.log("Preferences:");
    if (!prefChanges.length) console.log("  (sem alterações)");
    for (const change of prefChanges) console.log(`  - ${change}`);
    console.log("");
    console.log("[dry-run] Nada foi alterado.");
    if (inUse.inUse) console.log("Feche o Chrome por completo antes de rodar sem --dry-run.");
    return 0;
  }

  if (inUse.inUse) {
    if (inUse.uncertain) {
      throw new UserError("Há processos do Chrome abertos e não consegui confirmar se usam este perfil. Feche o Chrome por completo e tente de novo.", 2);
    }
    throw new UserError("O Chrome está aberto ou usando este perfil. Feche todas as janelas do Chrome (inclusive em segundo plano) e rode o comando de novo.", 2);
  }

  // Confere o super_mac antes de qualquer alteração e prepara os dados finais.
  const deviceId = windowsMachineSid();
  const securePreview = previewSecurePreferences(secureTarget.data, staleIds, staleSet, deviceId, extension.id);
  const prefChanges = [];
  for (const target of targets) {
    if (target.name !== "Preferences") continue;
    const changes = cleanPreferences(target.data, staleSet);
    if (changes.length) prefChanges.push({ target, changes });
  }
  console.log("Alterações:");
  console.log("  Secure Preferences:");
  for (const change of securePreview.changes) console.log(`    - ${change}`);
  if (securePreview.expectedPresent !== undefined) {
    console.log(`    - ID atual em extensions.settings: ${securePreview.expectedPresent ? "presente" : "AUSENTE"}`);
  }
  console.log("  Preferences:");
  if (!prefChanges.length) console.log("    (sem alterações)");
  for (const { changes } of prefChanges) for (const change of changes) console.log(`    - ${change}`);
  console.log("");

  if (!securePreview.changes.length && !prefChanges.length) {
    console.log("Nada para alterar nos arquivos.");
    return 0;
  }

  const backupBase = path.resolve(options.backupDir || defaultBackupBase());
  const filesToChange = new Set(["Secure Preferences", ...prefChanges.map((item) => item.target.name)]);
  const backupTargets = targets.filter((target) => filesToChange.has(target.name));
  let backupDir;
  try {
    backupDir = backupFiles(backupTargets, backupBase);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(`Não consegui criar o backup em ${backupBase}: ${error.message}. Nada foi alterado.`);
  }
  fs.writeFileSync(
    path.join(backupDir, "limpeza.json"),
    `${JSON.stringify(
      {
        data: new Date().toISOString(),
        perfil: profileDir,
        extensao: extension.dir,
        idAtual: extension.id,
        idsRemovidos: staleIds,
        alteracoes: {
          "Secure Preferences": securePreview.changes,
          ...Object.fromEntries(prefChanges.map(({ target, changes }) => [target.name, changes])),
        },
        backup: backupTargets.map((target) => path.basename(target.file)),
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  console.log(`Backup salvo em: ${backupDir}`);

  const staged = [];
  try {
    staged.push({ file: secureTarget.file, tmp: stageJson(secureTarget.file, secureTarget.data, secureTarget.stat.mode) });
    for (const { target } of prefChanges) {
      staged.push({ file: target.file, tmp: stageJson(target.file, target.data, target.stat.mode) });
    }
    commitStaged(staged, backupDir);
  } catch (error) {
    cleanupStaged(staged);
    throw error;
  }

  console.log("");
  console.log("Pronto. Registro antigo removido.");
  console.log(`  - ${staleIds.length} ID(s) antigo(s) removido(s): ${staleIds.join(", ")}`);
  console.log("  - Abra o Chrome; a extensão atual deve carregar sozinha.");
  console.log("  - Mantenha o Modo do desenvolvedor ativado em chrome://extensions.");
  console.log(`  - Se precisar voltar atrás, feche o Chrome e copie os arquivos de ${backupDir} para ${profileDir}.`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof UserError) {
    console.error(`Erro: ${error.message}`);
    process.exitCode = error.exitCode;
  } else {
    console.error("Erro inesperado:", error);
    process.exitCode = 1;
  }
}
