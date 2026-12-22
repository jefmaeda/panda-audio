// Testes do cliente da Google Drive API v3 contra um servidor HTTP simulado
// (pastas, deduplicação de nome, upload resumable em vários pedaços, retomada,
// sessão expirada e renovação de token).

import { test } from "node:test";
import assert from "node:assert/strict";

import { startMockDrive, sameBytes, patternBytes } from "./helpers/mock-drive.mjs";

import {
  ensureFolder,
  getFile,
  listFolders,
  findFile,
  uniqueName,
  getAbout,
  createUploadSession,
  queryUploadSession,
  uploadFile,
  DriveAuthError,
  DriveError,
  SessionExpiredError,
} from "../extension/lib/drive.js";

// ---------------------------------------------------------------------------
// Pastas e arquivos
// ---------------------------------------------------------------------------

test("ensureFolder cria a pasta uma vez e depois encontra a existente", async () => {
  const mock = await startMockDrive();
  try {
    const first = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    assert.equal(first.name, "Panda Audio");
    assert.match(first.id, /^folder/);
    assert.equal(mock.state.folders.size, 1);

    const second = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    assert.equal(second.id, first.id);
    assert.equal(mock.state.folders.size, 1);

    // Subpasta por mês dentro da pasta principal.
    const month = await ensureFolder("good", "2026-12", first.id, { base: mock.base });
    assert.equal(mock.state.folders.get(month.id).parents[0], first.id);
    const monthAgain = await ensureFolder("good", "2026-12", first.id, { base: mock.base });
    assert.equal(monthAgain.id, month.id);
    assert.equal(mock.state.folders.size, 2);

    const listed = await listFolders("good", { base: mock.base });
    assert.deepEqual(listed.map((f) => f.name).sort(), ["2026-12", "Panda Audio"]);
  } finally {
    await mock.close();
  }
});

test("getFile devolve a pasta, o arquivo e null quando não existe", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const got = await getFile("good", folder.id, { base: mock.base });
    assert.equal(got.name, "Panda Audio");
    assert.equal(await getFile("good", "nao-existe", { base: mock.base }), null);
  } finally {
    await mock.close();
  }
});

test("uniqueName encontra o primeiro nome livre na pasta", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    mock.createFileRecord("Aula.m4a", folder.id, Buffer.from("a"));
    assert.equal(await uniqueName("good", "Aula", ".m4a", folder.id, { base: mock.base }), "Aula (2).m4a");
    mock.createFileRecord("Aula (2).m4a", folder.id, Buffer.from("b"));
    assert.equal(await uniqueName("good", "Aula", ".m4a", folder.id, { base: mock.base }), "Aula (3).m4a");
    assert.equal(await uniqueName("good", "Outra", ".m4a", folder.id, { base: mock.base }), "Outra.m4a");
    assert.equal((await findFile("good", "Aula.m4a", folder.id, { base: mock.base })).name, "Aula.m4a");
    assert.equal(await findFile("good", "Nada.m4a", folder.id, { base: mock.base }), null);
    // Outra pasta não interfere.
    const other = await ensureFolder("good", "Outra", "", { base: mock.base });
    assert.equal(await uniqueName("good", "Aula", ".m4a", other.id, { base: mock.base }), "Aula.m4a");
  } finally {
    await mock.close();
  }
});

test("getAbout devolve usuário e cota", async () => {
  const mock = await startMockDrive();
  try {
    const about = await getAbout("good", { base: mock.base });
    assert.equal(about.user.emailAddress, "teste@exemplo.com");
    assert.ok(about.storageQuota.limit);
  } finally {
    await mock.close();
  }
});

// ---------------------------------------------------------------------------
// Upload resumable
// ---------------------------------------------------------------------------

test("uploadFile envia um arquivo pequeno e devolve os metadados do Drive", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const bytes = patternBytes(300 * 1024, 11);
    const blob = new Blob([bytes], { type: "audio/mp4" });
    const progress = [];
    const checkpoints = [];

    const file = await uploadFile({
      token: "good",
      file: blob,
      name: "Aula 1.m4a",
      folderId: folder.id,
      mimeType: "audio/mp4",
      resume: {},
      opts: { base: mock.base },
      onProgress: (sent, total) => progress.push({ sent, total }),
      onCheckpoint: (cp) => checkpoints.push({ ...cp }),
      getToken: async () => "good",
    });

    assert.equal(file.name, "Aula 1.m4a");
    assert.equal(file.size, "307200");
    assert.match(file.webViewLink, /drive\.google\.com/);
    const record = mock.state.files.get(file.id);
    assert.equal(record.parents[0], folder.id);
    assert.equal(sameBytes(mock.state.fileContents.get(file.id), bytes), true);
    assert.equal(progress[progress.length - 1].sent, bytes.byteLength);
    assert.equal(progress[progress.length - 1].total, bytes.byteLength);
    assert.ok(checkpoints.some((c) => c.sessionUrl && c.offset === 0));
    assert.equal(checkpoints[checkpoints.length - 1].offset, bytes.byteLength);
  } finally {
    await mock.close();
  }
});

test("uploadFile quebra em pedaços de 8 MB, sobrevive a 503 e retoma de onde parou", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const CHUNK = 8 * 1024 * 1024;
    const size = CHUNK * 2 + 12345; // 3 pedaços: 8 MB, 8 MB e ~12 KB
    const bytes = patternBytes(size, 22);
    const blob = new Blob([bytes]);
    // O segundo pedaço falha uma vez com 503.
    mock.state.failPutAt.add(CHUNK);

    const checkpointOffsets = [];
    const file = await uploadFile({
      token: "good",
      file: blob,
      name: "Aula grande.m4a",
      folderId: folder.id,
      opts: { base: mock.base },
      onCheckpoint: (cp) => checkpointOffsets.push(cp.offset),
      getToken: async () => "good",
    });

    assert.equal(file.name, "Aula grande.m4a");
    assert.equal(sameBytes(mock.state.fileContents.get(file.id), bytes), true);
    assert.deepEqual(
      mock.state.putSuccesses.map((p) => p.start),
      [0, CHUNK, CHUNK * 2]
    );
    assert.equal(mock.state.putAttempts.filter((p) => p.failed).length, 1);
    assert.equal(mock.state.putAttempts.length, 4, "o pedaço que falhou foi reenviado uma vez");
    assert.deepEqual(checkpointOffsets, [0, CHUNK, CHUNK, CHUNK * 2, size]);
  } finally {
    await mock.close();
  }
});

test("uploadFile renova o token quando o Drive responde 401 e repete o pedaço", async () => {
  const mock = await startMockDrive({ token: "token-velho" });
  try {
    const folder = await ensureFolder("token-velho", "Panda Audio", "", { base: mock.base });
    // A sessão é criada com o token antigo; a partir do primeiro PUT o Drive só aceita o token novo.
    mock.state.rotateTokenOnSession = "novo-token";
    const bytes = patternBytes(10000, 33);
    let tokenRequests = 0;

    const file = await uploadFile({
      token: "token-velho",
      file: new Blob([bytes]),
      name: "Aula token.m4a",
      folderId: folder.id,
      opts: { base: mock.base },
      getToken: async () => {
        tokenRequests += 1;
        return "novo-token";
      },
    });

    assert.equal(tokenRequests, 1);
    assert.equal(sameBytes(mock.state.fileContents.get(file.id), bytes), true);
    const putRequests = mock.state.requests.filter((r) => r.method === "PUT" && r.path.startsWith("/upload-session/"));
    assert.equal(putRequests.length, 2, "primeira tentativa 401, segunda com token novo");
    assert.equal(mock.state.putSuccesses.length, 1);
  } finally {
    await mock.close();
  }
});

test("uploadFile desiste com DriveAuthError se o token novo também for recusado", async () => {
  const mock = await startMockDrive({ token: "certo" });
  try {
    const folder = await ensureFolder("certo", "Panda Audio", "", { base: mock.base });
    let tokenRequests = 0;
    await assert.rejects(
      uploadFile({
        token: "errado",
        file: new Blob([patternBytes(1000, 44)]),
        name: "Aula.m4a",
        folderId: folder.id,
        opts: { base: mock.base },
        getToken: async () => {
          tokenRequests += 1;
          return "errado";
        },
      }),
      (error) => error instanceof DriveAuthError && error.code === "AUTH_REQUIRED"
    );
    assert.equal(tokenRequests, 1);
    assert.equal(mock.state.files.size, 0);
  } finally {
    await mock.close();
  }
});

test("uploadFile retoma uma sessão existente (consulta o progresso antes de enviar)", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const CHUNK = 8 * 1024 * 1024;
    const size = CHUNK + 5000;
    const bytes = patternBytes(size, 55);

    // Sessão "antiga" que já recebeu o primeiro pedaço.
    const sessionUrl = await createUploadSession("good", { name: "Retomada.m4a", folderId: folder.id, mimeType: "audio/mp4", size }, { base: mock.base });
    const sessionId = sessionUrl.split("/").pop();
    const session = mock.state.sessions.get(sessionId);
    session.received = Buffer.from(bytes.subarray(0, CHUNK));

    const state = await queryUploadSession("good", sessionUrl, size, { base: mock.base });
    assert.equal(state.done, false);
    assert.equal(state.offset, CHUNK);

    const file = await uploadFile({
      token: "good",
      file: new Blob([bytes]),
      name: "Retomada.m4a",
      folderId: folder.id,
      resume: { sessionUrl, offset: 123 },
      opts: { base: mock.base },
      getToken: async () => "good",
    });

    assert.equal(file.name, "Retomada.m4a");
    assert.equal(sameBytes(mock.state.fileContents.get(file.id), bytes), true);
    assert.deepEqual(mock.state.putSuccesses.map((p) => p.start), [CHUNK], "só o pedaço que faltava foi enviado");
  } finally {
    await mock.close();
  }
});

test("uploadFile recomeça quando a sessão de upload expirou (410)", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const bytes = patternBytes(20000, 66);

    const file = await uploadFile({
      token: "good",
      file: new Blob([bytes]),
      name: "Expirada.m4a",
      folderId: folder.id,
      resume: { sessionUrl: `${mock.base}/upload-session/nao-existe`, offset: 5000 },
      opts: { base: mock.base },
      getToken: async () => "good",
    });

    assert.equal(file.name, "Expirada.m4a");
    assert.equal(sameBytes(mock.state.fileContents.get(file.id), bytes), true);
    assert.equal(mock.state.sessions.size, 1, "uma sessão nova foi criada");
    assert.deepEqual(mock.state.putSuccesses.map((p) => p.start), [0]);
  } finally {
    await mock.close();
  }
});

test("uploadFile não reenvia quando a sessão existente já terminou", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    const bytes = patternBytes(9000, 77);
    const checkpoints = [];
    const first = await uploadFile({
      token: "good",
      file: new Blob([bytes]),
      name: "Ja foi.m4a",
      folderId: folder.id,
      opts: { base: mock.base },
      onCheckpoint: (cp) => checkpoints.push({ ...cp }),
      getToken: async () => "good",
    });
    const sessionUrl = checkpoints[0].sessionUrl;
    const putsBefore = mock.state.putAttempts.length;

    const second = await uploadFile({
      token: "good",
      file: new Blob([bytes]),
      name: "Ja foi.m4a",
      folderId: folder.id,
      resume: { sessionUrl, offset: 0 },
      opts: { base: mock.base },
      getToken: async () => "good",
    });

    assert.equal(second.id, first.id);
    assert.equal(mock.state.putAttempts.length, putsBefore, "nenhum pedaço novo enviado");
    assert.equal(mock.state.files.size, 1);
  } finally {
    await mock.close();
  }
});

test("erros do Drive chegam com mensagem do Google (ex.: API desativada)", async () => {
  const mock = await startMockDrive();
  try {
    const folder = await ensureFolder("good", "Panda Audio", "", { base: mock.base });
    mock.state.uploadForbidden = true;
    await assert.rejects(
      createUploadSession("good", { name: "X.m4a", folderId: folder.id, size: 10 }, { base: mock.base }),
      (error) => error instanceof DriveError && error.status === 403 && /Google Drive API/.test(error.message)
    );

    // 404 em getFile vira null; em sessão de upload vira SessionExpiredError.
    await assert.rejects(
      queryUploadSession("good", `${mock.base}/upload-session/qualquer`, 10, { base: mock.base }),
      (error) => error instanceof SessionExpiredError
    );
  } finally {
    await mock.close();
  }
});
