// Servidor HTTP que imita a Google Drive API v3 e o endpoint de token do Google.
// Usado pelos testes unitários (tests/drive.test.mjs) e pelo teste de ponta a ponta
// da extensão no Chrome (tests/e2e/extension.e2e.mjs).

import http from "node:http";

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=UTF-8", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

function unescapeQuery(value) {
  return value.replace(/\\(.)/g, "$1");
}

function parseRangeHeader(value) {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(value || "");
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === "*" ? 0 : Number(m[3]) };
}

export async function startMockDrive({ token = "good" } = {}) {
  const state = {
    base: "",
    folders: new Map(),
    files: new Map(),
    sessions: new Map(),
    nextId: 1,
    nextSession: 1,
    requests: [],
    refreshCalls: 0,
    putAttempts: [],
    putSuccesses: [],
    validToken: token,
    issuedToken: token,
    failPutAt: new Set(),
    uploadForbidden: false,
    rotateTokenOnSession: null,
    fileContents: new Map(),
  };

  function newId(prefix) {
    const id = `${prefix}${state.nextId}`;
    state.nextId += 1;
    return id;
  }

  function createFileRecord(name, folderId, content, mimeType = "audio/mp4") {
    const id = newId("file");
    const record = {
      id,
      name,
      mimeType,
      size: String(content.byteLength),
      parents: [folderId],
      trashed: false,
      webViewLink: `https://drive.google.com/file/d/${id}/view`,
    };
    state.files.set(id, record);
    state.fileContents.set(id, Buffer.from(content));
    return record;
  }

  function fileJson(record) {
    return {
      id: record.id,
      name: record.name,
      size: record.size,
      mimeType: record.mimeType,
      webViewLink: record.webViewLink,
      parents: record.parents,
      trashed: record.trashed,
    };
  }

  function completeSession(session) {
    if (session.done) return session.file;
    const record = createFileRecord(session.name, session.folderId, session.received, session.mimeType);
    session.done = true;
    session.file = record;
    return record;
  }

  function authed(req) {
    return req.headers.authorization === `Bearer ${state.validToken}`;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method;
      state.requests.push({ method, path, query: url.search });

      // ------------------------------------------------------- token endpoint
      if (path === "/token" && method === "POST") {
        const body = await readBody(req);
        const params = new URLSearchParams(body.toString());
        if (params.get("grant_type") !== "refresh_token" || !params.get("refresh_token") || !params.get("client_id") || !params.get("client_secret")) {
          json(res, 400, { error: "invalid_grant", error_description: "Missing refresh token or client credentials" });
          return;
        }
        if (params.get("refresh_token") === "revoked") {
          json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
          return;
        }
        state.refreshCalls += 1;
        json(res, 200, { access_token: state.issuedToken, expires_in: 3600, scope: "https://www.googleapis.com/auth/drive.file", token_type: "Bearer" });
        return;
      }

      // ------------------------------------------------- sessões de upload
      const sessionMatch = /^\/upload-session\/([^/]+)$/.exec(path);
      if (sessionMatch) {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        const session = state.sessions.get(sessionMatch[1]);
        if (!session) {
          json(res, 410, { error: { code: 410, message: "Upload session expired or not found" } });
          return;
        }
        const body = await readBody(req);

        if (method === "PUT" && /^bytes \*\/\d+$/.test(req.headers["content-range"] || "")) {
          if (session.done) {
            json(res, 200, fileJson(session.file));
            return;
          }
          if (session.received.length > 0 && session.received.length === session.total) {
            json(res, 200, fileJson(completeSession(session)));
            return;
          }
          const headers = session.received.length > 0 ? { Range: `bytes=0-${session.received.length - 1}` } : {};
          res.writeHead(308, headers);
          res.end();
          return;
        }

        if (method === "PUT") {
          const range = parseRangeHeader(req.headers["content-range"]);
          if (!range) {
            json(res, 400, { error: { code: 400, message: "Content-Range inválido" } });
            return;
          }
          if (state.failPutAt.has(range.start)) {
            state.failPutAt.delete(range.start);
            state.putAttempts.push({ start: range.start, end: range.end, failed: true });
            json(res, 503, { error: { code: 503, message: "Backend Error" } });
            return;
          }
          if (range.start !== session.received.length) {
            res.writeHead(308, { Range: session.received.length ? `bytes=0-${session.received.length - 1}` : "bytes=0--1" });
            res.end();
            return;
          }
          state.putAttempts.push({ start: range.start, end: range.end, failed: false });
          const next = Buffer.concat([session.received, body]);
          if (next.length > session.total) {
            json(res, 400, { error: { code: 400, message: "Mais bytes do que o total" } });
            return;
          }
          session.received = next;
          state.putSuccesses.push({ start: range.start, end: range.end, length: body.length });

          if (session.received.length === session.total) {
            json(res, 200, fileJson(completeSession(session)));
            return;
          }
          res.writeHead(308, { Range: `bytes=0-${session.received.length - 1}` });
          res.end();
          return;
        }
        json(res, 405, { error: { code: 405, message: "Método não suportado" } });
        return;
      }

      // ------------------------------------------------------- Drive API
      if (path === "/drive/v3/about" && method === "GET") {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        json(res, 200, { user: { displayName: "Conta Teste", emailAddress: "teste@exemplo.com" }, storageQuota: { limit: "16106127360", usage: "1234" } });
        return;
      }

      if (path === "/upload/drive/v3/files" && method === "POST") {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        const body = await readBody(req);
        if (state.uploadForbidden) {
          json(res, 403, { error: { code: 403, message: "Google Drive API has not been used in project before or it is disabled." } });
          return;
        }
        const meta = JSON.parse(body.toString() || "{}");
        const sid = `s${state.nextSession}`;
        state.nextSession += 1;
        if (state.rotateTokenOnSession) {
          state.validToken = state.rotateTokenOnSession;
          state.rotateTokenOnSession = null;
        }
        state.sessions.set(sid, {
          id: sid,
          name: meta.name,
          folderId: meta.parents && meta.parents[0],
          mimeType: meta.mimeType || req.headers["x-upload-content-type"] || "application/octet-stream",
          total: Number(req.headers["x-upload-content-length"] || 0),
          received: Buffer.alloc(0),
          done: false,
        });
        res.writeHead(200, { Location: `${state.base}/upload-session/${sid}`, "Content-Length": "0" });
        res.end();
        return;
      }

      if (path === "/drive/v3/files" && method === "GET") {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        const q = url.searchParams.get("q") || "";
        const isFolderQuery = q.includes("mimeType='application/vnd.google-apps.folder'");
        const nameMatch = /name='((?:[^'\\]|\\.)*)'/.exec(q);
        const wantName = nameMatch ? unescapeQuery(nameMatch[1]) : null;
        const parentMatch = /'((?:[^'\\]|\\.)*)' in parents/.exec(q);
        const wantParent = parentMatch ? unescapeQuery(parentMatch[1]) : null;

        let result = [];
        if (isFolderQuery) {
          result = [...state.folders.values()].filter((f) => !f.trashed);
          if (wantName !== null) result = result.filter((f) => f.name === wantName);
          if (wantParent) result = result.filter((f) => f.parents.includes(wantParent));
        } else {
          result = [...state.files.values()].filter((f) => !f.trashed && !f.mimeType.startsWith("application/vnd.google-apps.folder"));
          if (wantName !== null) result = result.filter((f) => f.name === wantName);
          if (wantParent) result = result.filter((f) => f.parents.includes(wantParent));
        }
        json(res, 200, { files: result.map(fileJson) });
        return;
      }

      if (path === "/drive/v3/files" && method === "POST") {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        const body = await readBody(req);
        const meta = JSON.parse(body.toString() || "{}");
        if (meta.mimeType === "application/vnd.google-apps.folder") {
          const id = newId("folder");
          const folder = { id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents || ["root"], trashed: false };
          state.folders.set(id, folder);
          json(res, 200, { id, name: folder.name });
          return;
        }
        const record = createFileRecord(meta.name || "sem-nome", (meta.parents || ["root"])[0], Buffer.alloc(0), meta.mimeType || "application/octet-stream");
        json(res, 200, fileJson(record));
        return;
      }

      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
      if (fileMatch && method === "GET") {
        if (!authed(req)) {
          json(res, 401, { error: { code: 401, message: "Invalid Credentials" } });
          return;
        }
        const id = decodeURIComponent(fileMatch[1]);
        const record = state.folders.get(id) || state.files.get(id);
        if (!record) {
          json(res, 404, { error: { code: 404, message: "File not found" } });
          return;
        }
        json(res, 200, fileJson(record));
        return;
      }

      json(res, 404, { error: { code: 404, message: `Rota simulada não encontrada: ${method} ${path}` } });
    } catch (error) {
      json(res, 500, { error: { code: 500, message: String(error && error.stack ? error.stack : error) } });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  state.base = `http://127.0.0.1:${port}`;

  return {
    state,
    get base() {
      return state.base;
    },
    createFileRecord,
    completeSession,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function sameBytes(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export function patternBytes(size, seed = 1) {
  const out = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (x * 1664525 + 1013904223) >>> 0;
    out[i] = (x >>> 24) & 0xff;
  }
  return out;
}
