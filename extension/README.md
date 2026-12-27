# 🧩 Extensão Baixar Áudio Panda (Chrome) — v2.3.0

Extensão **Manifest V3 100% autônoma**: encontra aulas pelo título, deixa escolher a qualidade, baixa **somente o áudio** em `.m4a` e salva **direto no computador** (na pasta que você escolher) ou **no seu Google Drive** — sem app local, sem Python e sem `ffmpeg`.

> 📖 Visão geral do projeto, capturas de tela e instruções: [README principal](../README.md).
> ☁️ Guia visual do Google Drive: [docs/google-cloud.md](../docs/google-cloud.md).
> 📦 Baixar a versão pronta: [GitHub Releases — v2.3.0](https://github.com/jefmaeda/panda-audio/releases/tag/v2.3.0).

---

## ✨ O que ela faz

- 👀 Observa as requisições `.m3u8` de todas as abas e iframes (`chrome.webRequest`, sem bloquear nada).
- 📚 Mantém um catálogo local de até 100 aulas, com títulos, miniaturas, duração, data e qualidades disponíveis.
- 🔎 Busca aulas pelo número ou título, ignorando diferenças entre maiúsculas e acentos.
- 🟢 Agrupa capturas de áudio e playlist mestre por aula; **ignora o `video.m3u8`**.
- 🧹 Limpa as capturas da aba ao navegar para outra página ou fechar a aba.
- 🎛️ No popup: cartões das capturas, nome editável (sugerido pelo título da aula), escolha entre **Computador** e **Google Drive**, e a fila de downloads com progresso, cancelar, tentar de novo, abrir no Drive e remover.
- 🧵 **Fila em segundo plano** em um documento *offscreen*: fechar o popup não interrompe nada.
- 🗄️ Baixa para um temporário no **OPFS** com **checkpoints**: se o Chrome fechar no meio, o download retoma do ponto exato.
- 🛡️ Antes de entregar, **verifica a integridade** (assinatura fMP4/MPEG-TS e tamanho).
- 💻 **Computador:** grava na pasta escolhida via *File System Access API* (o handle fica no IndexedDB); nomes repetidos viram `Aula (2).m4a`, `Aula (3).m4a`…
- ☁️ **Google Drive:** OAuth próprio (Authorization Code + PKCE + secret, refresh token), upload resumable em pedaços de 8 MB, pasta `Panda Audio`, nomes únicos e subpasta por mês opcional.
- 🔔 **Notificações** ao concluir ou falhar, **badge** no ícone com a porcentagem e **histórico** dos últimos 100 arquivos.
- 🚫 Não lê cookies, não contorna DRM e não envia dados para lugar nenhum além do CDN da aula e, se você conectar, da Google Drive API.

---

## 🔧 Instalação pelo GitHub (só uma vez)

1. Baixe o pacote **[Baixar Áudio Panda 2.3.0](https://github.com/jefmaeda/panda-audio/releases/download/v2.3.0/panda-audio-v2.3.0-chrome-extension.zip)** e extraia para uma pasta permanente.
2. No Chrome, digite `chrome://extensions` na barra de endereços.
3. Ative o **Modo do desenvolvedor** (canto superior direito).
4. Clique em **Carregar sem compactação** e selecione a pasta extraída que contém o `manifest.json`.
5. Fixe o ícone na barra: clique no menu de extensões e no alfinete ao lado de **Baixar Áudio Panda**.

> 🆔 O ID é fixo via `key` no `manifest.json`: `pngbimafmmegopplhofnejnfenngojcm`. Ele não muda de um computador para outro.
>
> 🔗 Por isso o redirect URI do Google é sempre: `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2`
>
> ℹ️ Mantenha a pasta extraída no mesmo lugar. A extensão ainda não está publicada na Chrome Web Store; atualizações são baixadas pelo GitHub Releases.

Requisito: **Chrome 116 ou superior** (desktop).

---

## ⚙️ Configuração inicial (uma vez)

Abra as configurações pelo botão de **engrenagem** no popup (ou `chrome://extensions` → *Detalhes* → *Opções*).

### 💻 Pasta do computador (para o destino “Computador”)

1. Na seção **Pasta deste computador**, clique em **Escolher pasta**.
2. Selecione ou crie uma subpasta, por exemplo `Panda Audio` (o Chrome não permite escolher Downloads, Documentos ou Área de Trabalho diretamente).
3. A extensão passa a gravar direto nessa pasta, sem passar por Downloads.

> 🔐 Se depois de reiniciar o Chrome o selo ficar como pendente, clique em **Reautorizar pasta**.
> 🗑️ **Esquecer pasta** remove o acesso salvo.

### ☁️ Google Drive (opcional)

O resumo está abaixo; o passo a passo completo, com atalhos e solução de problemas, está em **[../docs/google-cloud.md](../docs/google-cloud.md)**.

1. Crie um projeto no Google Cloud e **ative a Google Drive API**.
2. Configure a **tela de consentimento** (tipo *Externo*, seu e-mail em *Usuários de teste* ou publique em *Produção*).
3. Crie um cliente **OAuth → Aplicativo Web** com o redirect URI exato abaixo (a página de configurações mostra e copia esse endereço):
   ```text
   https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2
   ```
4. Copie o **Client ID** e o **Client Secret** para as configurações, clique em **Salvar credenciais** e depois em **Conectar Google Drive**.
5. Escolha o escopo:
   - 🟢 `drive.file` **(recomendado)** — a extensão só vê o que ela criou; usa/cria a pasta `Panda Audio` na raiz do Drive.
   - 🔵 `drive` — acesso ao Drive inteiro; permite clicar em **Escolher pasta existente** e salvar em qualquer pasta.
6. (Opcional) Em **Preferências**, ligue **Subpastas por mês** para salvar em `Panda Audio/AAAA-MM` (ex.: `2026-12`).

---

## 🎮 Como usar

1. Abra a aula no Chrome e **dê play**. Se a aula já estava tocando antes de instalar/recarregar a extensão, recarregue a página.
2. Clique no ícone da extensão.
   - Deve aparecer o cartão verde **ÁUDIO ENCONTRADO** com a URL `.../audio.m3u8`.
3. (Opcional) edite o **nome do arquivo** — por padrão ele vem do título da aula quando **Nome automático** está ligado.
4. Em **Salvar em**, escolha **Computador** ou **Google Drive** (o padrão é definido nas preferências).
5. Clique em **Baixar este áudio**. O item entra na **Fila e downloads** e o download roda em segundo plano.
6. Pode fechar o popup: o badge no ícone mostra a porcentagem e, no fim, chega uma notificação. Reabra o popup para acompanhar ou clique em **Abrir no Drive ↗**.

### 🟢 Áudio encontrado × 🟣 Playlist mestre

| Cartão | O que é | O que fazer |
|:---|:---|:---|
| 🟢 **ÁUDIO ENCONTRADO** | O `audio.m3u8` da aula: a lista real dos pedaços do áudio. | Clique em **Baixar este áudio**. É o cartão certo. |
| 🟣 **PLAYLIST MESTRE** | O índice da aula (qualidades e faixas). Não contém o áudio em si. | É apenas uma reserva; o downloader segue até a faixa de áudio, mas prefira o cartão verde. |

### 🧵 Fila, retomada e botões

| Botão / situação | O que faz |
|:---|:---|
| **Baixar este áudio** | Enfileira a captura selecionada com o nome e o destino escolhidos. |
| **Copiar URL** | Copia o endereço da captura para uso manual (ex.: app local/CLI). |
| **Cancelar** | Para o download em andamento, apaga o temporário do OPFS e libera a fila. |
| **Tentar de novo** | Recoloca um item com erro no fim da fila; se houver checkpoint, continua de onde parou. |
| **Abrir no Drive ↗** | Abre o arquivo salvo no Google Drive em uma nova aba. |
| **Remover** | Tira o item concluído ou com erro da lista. |
| **Limpar concluídos** | Remove todos os itens finalizados da fila. |
| **Fechar o popup** | O download continua (roda no documento offscreen). |
| **Fechar o Chrome** | Interrompe, mas o temporário + checkpoint ficam no OPFS e a extensão retoma ao reabrir o popup/Chrome. |

---

## 🎛️ Página de configurações

| Seção | O que tem |
|:---|:---|
| 📚 **Aulas capturadas** | Catálogo persistente, busca por número/título, miniaturas, duração e qualidades disponíveis. |
| 💻 **Pasta deste computador** | Nome da pasta salva, selo de permissão, **Escolher pasta**, **Reautorizar pasta**, **Esquecer pasta**. |
| ☁️ **Google Drive** | Conta conectada, **Conectar/Desconectar**, redirect URI com botão **Copiar**, ID da extensão, Client ID/Secret, escopo, nome da pasta, **Criar / usar pasta**, **Escolher pasta existente** e o passo a passo do Google Cloud. |
| ⚙️ **Preferências** | Destino padrão (Computador/Google Drive), **Nome automático**, **Subpastas por mês**, **Notificações**. |
| 🕘 **Histórico** | Últimos 100 áudios salvos (nome, tamanho, destino, pasta, data, link do Drive) e **Limpar histórico**. |

---

## 🩺 Solução de problemas

**“Nada capturado nesta aba ainda”**
- A extensão só captura depois de instalada/recarregada. Recarregue a página da aula e dê play de novo.
- Alguns players só carregam o `audio.m3u8` alguns segundos depois; espere e clique em **Atualizar** no popup.
- Se a aula já estava tocando antes de você abrir a extensão, recarregue a página.

**O download dá erro 403 ou “arquivo vazio”**
- A URL do `audio.m3u8` expira depois de um tempo. Volte à aula, dê play e capture de novo.

**O selo da pasta local pede autorização**
- O Chrome pediu confirmação de acesso após reiniciar. Abra as configurações e clique em **Reautorizar pasta**.

**O Drive desconectou sozinho**
- Em modo *Teste* do Google Cloud o Google expira o refresh token em cerca de 7 dias. Clique em **Conectar Google Drive** de novo ou publique o app em *Produção* (veja [../docs/google-cloud.md](../docs/google-cloud.md)).

**Erro de autorização no meio de um upload do Drive**
- Você desconectou ou revogou o acesso. Reconecte nas configurações e use **Tentar de novo** no item da fila.

**`redirect_uri_mismatch` ao conectar**
- O endereço cadastrado no Google Cloud não é idêntico a `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2`. Copie pelo botão **Copiar** nas configurações e atualize o cliente OAuth.

---

## 🔐 Permissões usadas

| Permissão | Para quê |
|:---|:---|
| `webRequest` | Observar as requisições de rede e encontrar o `audio.m3u8` (sem bloquear nem modificar nada). |
| `storage` | Guardar capturas da sessão (`storage.session`) e, localmente (`storage.local`), configurações, fila, histórico e tokens OAuth. |
| `tabs` | Ler o título/URL da aba ativa, abrir o link do Drive e limpar as capturas ao fechar a aba. |
| `offscreen` | Manter o download em segundo plano com acesso a OPFS e File System Access mesmo com o popup fechado. |
| `notifications` | Avisar quando um áudio fica pronto ou quando um download falha. |
| `identity` | Gerar o redirect URI e abrir a janela de autorização do Google (`launchWebAuthFlow`). |
| `unlimitedStorage` | Permitir temporários grandes no OPFS durante downloads longos. |
| `<all_urls>` (host) | Alcançar o domínio do player/CDN da aula para capturar a playlist e baixar os segmentos. |
| `googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com` (host) | Trocar o código OAuth por tokens, renovar o acesso e usar a Google Drive API — só quando você conecta o Drive. |
| **File System Access** | Não é uma permissão do manifest: o acesso à pasta é concedido por você no seletor de pastas do Chrome. |

---

## 🧪 Testes

Os testes ficam na raiz do repositório:

```powershell
npm test            # 62 testes unitários (catálogo, HLS, AES-128, Drive, OAuth)
npm run test:e2e    # 21 verificações no Chrome com HLS e Drive simulados
```

---

> ⚖️ **Uso pessoal.** Baixe apenas conteúdo que você tem direito de acessar e não redistribua as aulas. Este projeto não contorna DRM nem lê cookies.
