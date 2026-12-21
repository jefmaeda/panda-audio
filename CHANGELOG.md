# Changelog

Todas as mudanças importantes deste projeto são registradas aqui.
O formato segue a ideia de [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/)
e o projeto usa [Versionamento Semântico](https://semver.org/lang/pt-BR/).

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
