# Changelog

Todas as mudanças importantes deste projeto são registradas aqui.
O formato segue a ideia de [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e o projeto usa [Versionamento Semântico](https://semver.org/lang/pt-BR/).

## [2.3.0] — 2026-12-27

**Versão final do projeto:** catálogo de aulas persistente, busca rápida, qualidade por aula e uma experiência visual completamente renovada no popup e nas configurações.

### Adicionado

- Catálogo local persistente das aulas encontradas, com título, miniatura, duração, data e qualidades disponíveis.
- Busca por título ou número da aula, sem diferenciar maiúsculas ou acentos.
- Organização das aulas nas abas **Áudios** e **Playlist mestre**, com indicação clara de qual captura baixar.
- Novas ações para atualizar o catálogo e limpar aulas salvas.
- Script opcional `npm run limpar-registro-chrome` para remover, com backup, uma entrada antiga duplicada da extensão no Chrome. O script exige que o Chrome esteja fechado e valida a integridade das preferências antes de alterar arquivos.

### Alterado

- Popup e página de configurações redesenhados em um visual editorial “caderno de estúdio”, adaptado para telas menores e navegação por teclado.
- Histórico usa ícones SVG e a página de configurações apresenta seções mais claras para pasta local, Google Drive e preferências.
- README, guia da extensão e capturas de tela atualizados para refletir a versão final.

### Testado

- **62/62 testes unitários** passando.
- **21/21 verificações e2e** passando no Chrome 159, com HLS e Google Drive simulados.

### Distribuição

- Pacote pronto da extensão disponível em [Releases — v2.3.0](https://github.com/jefmaeda/panda-audio/releases/tag/v2.3.0).
- A extensão é distribuída pelo GitHub e ainda requer instalação manual pelo modo de desenvolvedor do Chrome; não está publicada na Chrome Web Store.

---

## [2.0.0] — 2026-12-23

**Fase 3 concluída:** a extensão do Chrome vira **100% autônoma** — captura, baixa, verifica e salva o áudio no computador ou no Google Drive sem app local. O app em Python continua no repositório como opção legada/CLI.

### Adicionado

- **Download e entrega pela própria extensão**, em documento *offscreen* (`extension/offscreen.js`):
  - download HLS próprio em JavaScript (`extension/lib/hls.js`): playlists mestre e de mídia, `#EXT-X-MAP`, `#EXT-X-BYTERANGE`, AES-128 via WebCrypto, caminho rápido por byte range, fallback por segmentos, tratamento de 416/503 e retomada por `Range`;
  - temporário no **OPFS** (`panda-<job>.part`) com **checkpoint** para retomar após fechar o Chrome;
  - **verificação de integridade** (`extension/lib/verify.js`): assinatura fMP4/MPEG-TS e tamanho esperado antes de entregar.
- **Destino Computador** via *File System Access API*: escolha da pasta nas configurações, handle salvo no IndexedDB (`extension/lib/idb.js`), reautorização com um clique, subpasta por mês opcional e nomes únicos `Aula (2).m4a`, `Aula (3).m4a`…
- **Destino Google Drive** nativo, sem Google Drive para Desktop:
  - OAuth próprio (`extension/lib/oauth.js`) com cliente **Web application** configurado nas opções (Client ID + Client Secret em `chrome.storage.local`), Authorization Code + **PKCE** + secret e **refresh token**;
  - redirect fixo `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2` (ID fixo via `key` no manifest);
  - escopos `drive.file` (padrão, pasta `Panda Audio`) e `drive` (escolher pasta existente); trocar de escopo desconecta e limpa a pasta;
  - upload **resumable** em pedaços de 8 MB com nova tentativa de sessão em 410, renovação de token em 401 e deduplicação por nome (`extension/lib/drive.js`);
  - pasta padrão `Panda Audio`, subpasta por mês `AAAA-MM` e link **Abrir no Drive ↗**.
- **Fila em segundo plano** (`extension/background.js`): itens sequenciais, continuam com o popup fechado, retomam após fechar o Chrome, com **badge** de porcentagem no ícone e **notificações** ao concluir ou falhar (com botões para abrir o arquivo/pasta).
- **Popup v2** (`extension/popup.*`): cartões de captura da aba (áudio e playlist mestre, ignorando vídeo), nome editável com sugestão pelo título, seletor de destino, fila com progresso/fase/log, **Cancelar**, **Tentar de novo**, **Abrir no Drive ↗**, **Remover** e **Limpar concluídos**.
- **Página de configurações** (`extension/options.*`): pasta local, Google Drive com passo a passo do Google Cloud e botão para copiar o redirect URI, preferências (destino padrão, nome automático, subpastas por mês, notificações) e histórico dos últimos 100 arquivos.
- **Capturas serializadas por aba** (`enqueueCapture`/`captureOps`) para não perder capturas quando master, áudio e vídeo chegam juntos.
- **Documentação visual v2**: novo banner, novo diagrama de arquitetura, capturas reais do popup e das configurações e o guia [docs/google-cloud.md](docs/google-cloud.md).
- **Testes automatizados** em Node (`node --test`, sem dependências):
  - `tests/hls.test.mjs` e `tests/drive.test.mjs` com servidor simulado da Drive API/OAuth (`tests/helpers/mock-drive.mjs`);
  - `tests/e2e/extension.e2e.mjs`: teste de ponta a ponta no Chrome real (headless) com CDN HLS e Drive simulados;
  - `package.json` com scripts `test` e `test:e2e`.

### Alterado

- `extension/manifest.json` para v2.0.0 com `key` (ID fixo), permissões `offscreen`, `notifications`, `identity`, `unlimitedStorage` e `host_permissions` do Google.
- A extensão deixou de depender do app local em `127.0.0.1:8765`; `panda_audio.py` e `Baixar audio Panda.bat` continuam disponíveis como opção legada e CLI.
- README principal e guia da extensão reescritos para o fluxo autônomo v2.

### Corrigido

- Remoção do temporário no OPFS no offscreen (`removeTemp(jobId)` em vez de `sink.remove`).
- Organização por mês no Drive antes do cálculo do nome único, garantindo `Pasta/AAAA-MM/Arquivo.m4a`.
- Comportamento do atributo `hidden` sob estilos flexíveis no popup e nas opções.

### Testado

- **30/30 testes unitários** passando: parser, playlist mestre, AES-128, retomada, 416, 503, ranges, `ensureFolder`, `uniqueName`, upload resumable 8 MB, 401 → refresh, 410 → nova sessão, sessão concluída e erros.
- **17/17 verificações e2e** no Chrome 159 headless: manifest/ID/redirect, opções, captura por aba (ignorando vídeo), download local por byte range com hash SHA-256, nome único `(2)`, queda → retomada via Range do checkpoint, cancelamento removendo o temporário, Drive com refresh token + pasta + upload + dedupe, subpasta por mês (Drive e local), token revogado, UI das opções e UI do popup.
- O único passo não automatizado é o login real no Google, que depende do consentimento da conta; o fluxo OAuth é validado contra um servidor local que imita o Google.

---

## [1.0.0] — 2026-12-22

Primeira versão completa: Fase 1 (app local) + Fase 2 (extensão do Chrome).

### Adicionado

- **App local em Tkinter** (`panda_audio.py`) com janela nativa no Windows, barra de
  progresso, velocidade, cancelamento, log detalhado e pasta de saída configurável.
- **Downloader HLS próprio**, sem `ffmpeg`:
  - leitura de playlists mestre e de mídia;
  - escolha automática da faixa de áudio (`audio.m3u8`), ignorando o vídeo;
  - suporte a `#EXT-X-MAP` e `#EXT-X-BYTERANGE`;
  - caminho rápido para `audio.m4s` único com faixas de bytes contíguas;
  - fallback por segmentos em paralelo;
  - suporte opcional a AES-128 com `cryptography`;
  - saída em MP4 fragmentado com extensão `.m4a`.
- **Servidor local** em `127.0.0.1:8765` (com fallback para 8766–8769) para receber
  pedidos da extensão, com validação de origem, de URL e de download em andamento.
- **Extensão do Chrome (Manifest V3)** em `extension/`:
  - observa requisições `.m3u8` de todas as abas e iframes com `chrome.webRequest`;
  - guarda as capturas por aba em `chrome.storage.session` e limpa ao navegar;
  - popup com status do app, cartões de áudio encontrado/playlist mestre,
    botões **Baixar este áudio** e **Copiar URL**;
  - ícones próprios em 16, 48 e 128 px.
- **Interface do app** com botões Copiar/Colar, escolher pasta, abrir pasta e
  linha de comando opcional (`--url`, `--out`, `--name`, `--info`, `--max-bytes`).
- **Documentação visual**: banner, diagrama de arquitetura, capturas de tela,
  guia da extensão e exemplos de uso.
- **Licença MIT**.

### Testado

- Parser validado com uma aula real: 1:31:06, 912 segmentos, 84,3 MB, sem criptografia.
- `audio.m4s` validado como fMP4 (`ftyp` + `moov` + `moof`/`mdat`).
- Extensão carregada no Chrome real: capturou `audio.m3u8` e `playlist.m3u8`,
  ignorou `video.m3u8`, conectou ao app local e entregou o pedido de download.
- Cenário de app fechado e fallback **Copiar URL** verificados.

### Próximos passos

- **Fase 3 — Extensão autônoma**: baixar e salvar direto pela extensão, sem
  precisar manter o app local aberto.
