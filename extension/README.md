# 🧩 Extensão Baixar Áudio Panda (Chrome)

Extensão **Manifest V3** que captura automaticamente a URL do `audio.m3u8` da aula
que está tocando e envia o pedido para o app local **Baixar audio Panda**, que baixa
somente o áudio e salva o `.m4a`.

> 📖 Visão geral do projeto, capturas de tela e instruções do app: [README principal](../README.md).

## ✨ O que ela faz

- 👀 Observa as requisições `.m3u8` de todas as abas e iframes (via `chrome.webRequest`).
- 🟢 Guarda o `audio.m3u8` e o `playlist.m3u8` de cada aba; ignora o `video.m3u8`.
- 🧹 Limpa a lista da aba quando você navega para outra página.
- 📡 Conversa com o app local em `http://127.0.0.1:8765` (tenta até a porta 8769).
- 📋 Tem botão **Copiar URL** como fallback manual.
- 🚫 Não baixa nada sozinha, não lê cookies e não contorna DRM.

## 🔧 Instalação (só uma vez)

1. Abra o Chrome e digite `chrome://extensions` na barra de endereços.
2. Ative o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação**.
4. Selecione esta pasta `extension` (dentro de `panda-audio`).
5. Fixe o ícone na barra: clique no ícone de peça de quebra-cabeça e no alfinete ao lado de **Baixar Áudio Panda**.

## 🎮 Como usar

1. Abra o app **Baixar audio Panda** e deixe-o aberto.
2. Abra a aula no Chrome e dê play.
3. Clique no ícone da extensão.
   - O status deve mostrar **App conectado**.
   - Deve aparecer **ÁUDIO ENCONTRADO** com a URL `.../audio.m3u8`.
4. (Opcional) digite o nome do arquivo.
5. Clique em **Baixar este áudio**. O app começa a baixar e salva em
   `Downloads\Panda Audio`.
6. Se preferir, **Copiar URL** copia o endereço do `audio.m3u8` para colar no app manualmente.

### 🟢 Áudio encontrado × 🟠 Playlist mestre

| Cartão | O que é | O que fazer |
|:---|:---|:---|
| 🟢 **ÁUDIO ENCONTRADO** | O `audio.m3u8` da aula: a lista real dos pedaços do áudio. | Clique em **Baixar este áudio**. É o cartão certo. |
| 🟠 **PLAYLIST MESTRE** | O índice da aula (qualidades e faixas). Não contém o áudio em si. | É apenas uma reserva; o app consegue seguir até a faixa de áudio, mas prefira o cartão verde. |

## 🩺 Solução de problemas

**“Nada capturado nesta aba ainda”**

- A extensão só captura depois de instalada/recarregada. Recarregue a página da aula e dê play de novo.
- Alguns players só carregam o `audio.m3u8` alguns segundos depois; espere e clique em **Atualizar**.
- Se a aula já estava tocando antes de você abrir a extensão, recarregue a página.

**“App fechado”**

- Abra o app **Baixar audio Panda** (`Baixar audio Panda.bat` ou o atalho na Área de Trabalho).
- O app escuta em `http://127.0.0.1:8765` (ou 8766–8769). A extensão procura nessas portas.

**O download dá erro 403 ou “arquivo vazio”**

- A URL do `audio.m3u8` expira depois de um tempo. Volte à aula, dê play e capture de novo.

## 🔐 Permissões usadas

| Permissão | Para quê |
|:---|:---|
| `webRequest` | Observar as requisições de rede e encontrar o `.m3u8`. |
| `storage` | Guardar as capturas por aba durante a sessão. |
| `tabs` | Saber qual é a aba ativa e limpar as capturas ao trocar de página. |
| `<all_urls>` | Alcançar o domínio do player/CDN da aula e conversar com `127.0.0.1`. |

> ⚖️ Uso pessoal. Baixe apenas conteúdo que você tem direito de acessar e não redistribua as aulas.
