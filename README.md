<div align="center">

<img src="docs/banner.svg" alt="Baixar Áudio Panda — só o áudio das aulas, pronto para o trajeto" width="100%">

### 🎧 Só o áudio das aulas. Pronto para o trajeto.

**Versão 2.3.0 · Extensão Chrome 100% autônoma.** Encontre a aula pelo título, escolha a qualidade e salve só o áudio em `.m4a` no computador ou no Google Drive — sem app local, sem `ffmpeg` e sem downloaders de terceiros.

<br>

[![Baixar v2.3.0](https://img.shields.io/badge/⬇️_Baixar-v2.3.0-5B21B6?style=for-the-badge)](https://github.com/jefmaeda/panda-audio/releases/latest)
[![Código fonte](https://img.shields.io/badge/Código-fonte-221A2D?style=for-the-badge&logo=github&logoColor=white)](https://github.com/jefmaeda/panda-audio)
[![Chrome MV3](https://img.shields.io/badge/Chrome_Extension-MV3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-34A853?style=for-the-badge&logo=googlechrome&logoColor=white)](https://www.google.com/chrome/)
[![JavaScript](https://img.shields.io/badge/JavaScript-ES2022-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/docs/Web/JavaScript)

[![HLS fMP4](https://img.shields.io/badge/HLS-fMP4-FF5A5F?style=for-the-badge)](https://datatracker.ietf.org/doc/html/rfc8216)
[![Saída .m4a](https://img.shields.io/badge/Sa%C3%ADda-.m4a-7C3AED?style=for-the-badge)](https://en.wikipedia.org/wiki/MP4_file_format)
[![Google Drive](https://img.shields.io/badge/Google_Drive-upload_resumable-1FA463?style=for-the-badge&logo=googledrive&logoColor=white)](docs/google-cloud.md)
[![Computador](https://img.shields.io/badge/Pasta_local-File_System_Access-2563EB?style=for-the-badge&logo=windows&logoColor=white)](#-dois-destinos)

[![Versão 2.3.0](https://img.shields.io/badge/Vers%C3%A3o-2.3.0-16A34A?style=for-the-badge)](CHANGELOG.md)
[![Testes 62 + 21](https://img.shields.io/badge/Testes-62_unit_%2B_21_e2e-16A34A?style=for-the-badge&logo=nodedotjs&logoColor=white)](#-testes)
[![Licença MIT](https://img.shields.io/badge/Licen%C3%A7a-MIT-22C55E?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](LICENSE)

</div>

> 🎯 **Objetivo:** baixar **somente o áudio** das aulas para ouvir no trajeto, sem copiar URL manualmente. O projeto não contorna DRM nem redistribui aulas: use apenas conteúdo a que você tem direito de acesso.

### 🟣 Comece por aqui

1. **[Baixe o Panda Audio 2.3.0](https://github.com/jefmaeda/panda-audio/releases/latest)** e extraia o ZIP.
2. No Chrome, abra `chrome://extensions` e ligue o **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e selecione a pasta extraída que contém o `manifest.json`.
4. Abra uma aula, dê play e clique no Panda Audio. Pronto 🎧

> A extensão ainda não está na Chrome Web Store. Esta versão é distribuída pelo GitHub e requer instalação manual. Veja o passo a passo em **[Instalação](#-instalação)**.

---

## 📸 Veja funcionando

<table>
  <tr>
    <td width="42%" valign="top">
<img src="docs/screenshots/popup.png" alt="Popup v2.3.0 com catálogo de aulas pesquisável, qualidades, destino e fila de downloads" width="100%">
<p align="center"><sub><b>🧩 Aulas e fila</b> — catálogo pesquisável, qualidade, destino e downloads</sub></p>
    </td>
    <td width="58%" valign="top">
<img src="docs/screenshots/options.png" alt="Configurações v2.3.0 com pasta local, Google Drive, preferências e histórico" width="100%">
<p align="center"><sub><b>⚙️ Configurações</b> — visual novo, Drive, preferências e histórico</sub></p>
    </td>
  </tr>
</table>

> 🖼️ Capturas atuais da versão 2.3.0, usando conteúdo e contas demonstrativos.

---

## ✨ Destaques

| | | |
|:---:|:---:|:---:|
| **🎧 Só o áudio**<br>Ignora `video.m3u8` e baixa apenas a faixa de áudio. Uma aula de 1h31 vira um arquivo de ~84 MB, não um vídeo pesado. | **🧩 Extensão autônoma**<br>Captura, baixa, verifica e salva sem app local, sem Python e sem `ffmpeg`. O app local vira opcional/legado. | **💻 Computador**<br>Salva direto na pasta que você escolheu, pelo File System Access API — sem passar por Downloads. |
| **☁️ Google Drive**<br>Upload resumable em pedaços de 8 MB, direto do navegador para a sua conta. Não precisa do Google Drive para Desktop. | **🧵 Fila em segundo plano**<br>Fechar o popup não interrompe nada. A fila roda em um documento offscreen, com progresso no ícone e notificações. | **🔄 Retomada de verdade**<br>Fechou o Chrome no meio? Ao reabrir, o download continua do ponto exato com o temporário do OPFS e checkpoints. |
| **🛡️ Integridade verificada**<br>Antes de entregar, confere se o arquivo é fMP4/MPEG-TS válido e se o tamanho bate com o esperado. | **📁 Organização automática**<br>Nome vindo do título da aula, histórico dos últimos 100 arquivos e subpasta por mês (`AAAA-MM`) opcional. | **🔁 Nome único e deduplicação**<br>Se já existe `Aula.m4a`, o novo vira `Aula (2).m4a`, `Aula (3).m4a`… sem sobrescrever nem duplicar. |
| **🔐 Sem DRM**<br>Não contorna proteções nem lê cookies. Use somente conteúdo a que você tem direito de acesso. | **🧪 Testado no Chrome real**<br>62 testes unitários e 21 verificações de ponta a ponta no Chrome 159 com serviços simulados. | **⚖️ OAuth transparente**<br>O Drive usa o **seu** projeto do Google Cloud, com Client ID e Secret guardados só neste navegador. |

---

## 🧭 Como funciona

<p align="center">
  <img src="docs/architecture.svg" alt="Diagrama: player da aula → extensão + fila → download em segundo plano no OPFS → pasta do computador ou Google Drive" width="100%">
</p>

<details>
<summary><b>🔎 Ver o diagrama de sequência detalhado</b></summary>

<br>

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#F5F3FF", "primaryTextColor": "#0F172A", "primaryBorderColor": "#8B5CF6", "lineColor": "#6366F1", "actorBkg": "#EEF2FF", "actorBorder": "#6366F1", "actorTextColor": "#0F172A", "signalColor": "#6366F1", "signalTextColor": "#334155", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#F59E0B", "noteTextColor": "#78350F"}} }%%
sequenceDiagram
    autonumber
    actor U as 👤 Você
    participant P as 🎬 Player da aula
    participant SW as 🧩 Service worker
    participant O as ⚙️ Offscreen
    participant C as ☁️ CDN Panda
    participant T as 🗄️ OPFS (temporário)
    participant D as 💾 Destino

    P->>SW: solicita audio.m3u8 (webRequest)
    Note over SW: guarda a URL por aba (ignora video.m3u8)
    U->>SW: "Baixar este áudio" (nome + destino)
    SW->>O: start-job (fila sequencial)
    O->>C: GET playlist + init + segmentos
    C-->>O: bytes do áudio (por chunks/segmentos)
    O->>T: grava panda-job.part + checkpoint
    O-->>SW: progresso, checkpoint, log
    SW-->>U: barra no popup, badge e notificações
    O->>O: verifica fMP4/MPEG-TS e tamanho
    alt Computador
        O->>D: grava na pasta escolhida (nome único)
    else Google Drive
        O->>D: upload resumable 8 MB (pasta + nome único)
    end
    O-->>SW: done (resultado)
    SW->>T: remove o temporário
    SW-->>U: "Pronto!" + histórico e link do Drive
```

</details>

### 🧱 Peças por dentro

| Peça | Arquivo | Responsabilidade |
|:---|:---|:---|
| 🧩 **Service worker** | `extension/background.js` | Observa `.m3u8` por aba, mantém a fila, cria o offscreen, guarda configurações/histórico, cuida do OAuth e das notificações. |
| ⚙️ **Offscreen** | `extension/offscreen.js` | Executa o trabalho pesado: baixa o HLS para o OPFS, verifica e entrega no computador ou no Google Drive. |
| 🎼 **HLS próprio** | `extension/lib/hls.js` | Parser de playlists mestre/mídia, `EXT-X-MAP`, `EXT-X-BYTERANGE`, AES-128, retomada por Range e tratamento de 416/503. |
| 🛡️ **Verificação** | `extension/lib/verify.js` | Confere assinatura fMP4/MPEG-TS e tamanho antes de entregar o arquivo. |
| ☁️ **OAuth + Drive** | `extension/lib/oauth.js`, `extension/lib/drive.js` | Authorization Code + PKCE + refresh token, pastas, deduplicação por nome e upload resumable. |
| 💾 **Pasta local** | `extension/lib/idb.js` | Guarda o handle da pasta escolhida no IndexedDB e consulta a permissão. |
| 🎛️ **Telas** | `extension/popup.*`, `extension/options.*` | Popup da fila e capturas; página de configurações com Google Cloud passo a passo e histórico. |

---

## 🚀 Instalação

### Requisitos

| Requisito | Versão / observação |
|:---|:---|
| 🌐 **Google Chrome** | 116 ou superior (desktop, Windows/macOS/Linux) |
| 📦 **Node.js** | 22+ apenas para rodar os testes (não é necessário para usar a extensão) |
| ☁️ **Google Cloud** | Opcional — só se você quiser salvar no Google Drive |

### 1️⃣ Baixar e carregar a extensão (uma única vez)

1. Baixe o ZIP em **[Releases → v2.3.0](https://github.com/jefmaeda/panda-audio/releases/latest)** e extraia para uma pasta permanente.
2. No Chrome, abra `chrome://extensions` e ative o **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e selecione a pasta extraída que contém o `manifest.json`.
4. Para deixar o ícone à mão, abra o menu de extensões e fixe **Baixar Áudio Panda** na barra.

> ℹ️ Mantenha a pasta extraída no mesmo lugar: o Chrome carrega a extensão dali. Ela ainda não está publicada na Chrome Web Store, por isso a instalação é manual. O ID da extensão é fixo e igual em todos os computadores.

### 2️⃣ Escolher a pasta do computador

1. Abra as **Configurações** da extensão (botão de engrenagem no popup ou `chrome://extensions` → *Detalhes* → *Opções*).
2. Na seção **Pasta deste computador**, clique em **Escolher pasta**.
3. Crie ou selecione uma subpasta, por exemplo `Panda Audio` (o Chrome não deixa escolher Downloads, Documentos ou a Área de Trabalho diretamente).
4. Pronto: a extensão grava direto nessa pasta, sem passar por Downloads.

> 🔐 O Chrome pode pedir para confirmar o acesso depois de reiniciar. Nesse caso, clique em **Reautorizar pasta** nas configurações.

### 3️⃣ Conectar o Google Drive (opcional)

O Google Drive usa um cliente OAuth **criado por você**, de graça, no seu próprio projeto do Google Cloud. O guia completo com atalhos e o que clicar está em **[docs/google-cloud.md](docs/google-cloud.md)**. Resumo:

| Passo | O que fazer |
|:---:|:---|
| 1 | Crie um projeto em [console.cloud.google.com/projectcreate](https://console.cloud.google.com/projectcreate) (ex.: *Panda Audio*). |
| 2 | Ative a **Google Drive API** em *APIs e serviços → Biblioteca*. |
| 3 | Configure a **tela de consentimento** (tipo *Externo*, seu e-mail em *Usuários de teste* ou publique em *Produção*). |
| 4 | Crie um **ID do cliente OAuth → Aplicativo Web** com o URI de redirecionamento exato:<br>`https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2` |
| 5 | Cole o **Client ID** e o **Client Secret** em *Configurações → Google Drive*, clique em **Salvar credenciais** e depois em **Conectar Google Drive**. |

> 🆔 **ID fixo da extensão:** `pngbimafmmegopplhofnejnfenngojcm`<br>
> 🔗 **Redirect URI exato:** `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2`<br>
> 📋 O botão **Copiar** ao lado do endereço nas configurações copia esse URI para você.

---

## 🎮 Como usar

### ⚡ Jeito rápido

1. Abra a aula no Chrome e **dê play** (a extensão só captura depois de instalada/recarregada; se a aula já estava tocando, recarregue).
2. Clique no ícone do **Baixar Áudio Panda**.
3. O popup mostra as capturas da aba — o cartão verde **ÁUDIO ENCONTRADO** é o `audio.m3u8`.
4. (Opcional) edite o **nome do arquivo** ou troque o destino entre **Computador** e **Google Drive**.
5. Clique em **Baixar este áudio**. Pode fechar o popup: o download continua em segundo plano na fila.
6. Acompanhe pelo badge no ícone, pelas notificações ou reabrindo o popup. No fim, use **Abrir no Drive ↗** ou consulte o **Histórico**.

### 🟢 Entendendo os cartões

| Cartão | O que é | O que fazer |
|:---|:---|:---|
| 🟢 **ÁUDIO ENCONTRADO** | O `audio.m3u8` da aula — a lista real dos pedaços do áudio. | Clique em **Baixar este áudio**. É o cartão certo! |
| 🟣 **PLAYLIST MESTRE** | O índice da aula: lista qualidades e faixas, mas não contém o áudio em si. | É só uma reserva. O downloader também segue até a faixa de áudio, mas prefira o cartão verde. |

### 🔁 Fila, retomada e verificação

| Situação | O que acontece |
|:---|:---|
| 🧵 **Vários downloads** | Entram em uma fila sequencial em segundo plano (1 por vez). O popup mostra cada item com progresso, fase e botões. |
| 🪟 **Fechou o popup** | Nada muda: o offscreen continua baixando e o badge no ícone mostra a porcentagem. |
| 💥 **Fechou o Chrome** | O download para, mas o temporário fica no OPFS junto com o checkpoint. Ao reabrir o Chrome, a extensão retoma de onde parou (Range no computador ou sessão resumable no Drive). |
| 🛑 **Cancelar** | Interrompe o item, remove o temporário do OPFS e libera a fila. |
| 🛡️ **Verificação** | Antes de entregar, confere a assinatura fMP4/MPEG-TS e o tamanho do arquivo. Se algo não bate, mostra erro e permite **Tentar de novo**. |
| 🔁 **Tentar de novo** | Recoloca um item com erro no fim da fila mantendo o checkpoint, quando houver. |
| 🕘 **Histórico** | Guarda os últimos 100 áudios salvos com nome, tamanho, pasta, data e link do Drive. |

---

## 🎯 Dois destinos

| | 💻 Computador | ☁️ Google Drive |
|:---|:---|:---|
| **Como salva** | File System Access API na pasta escolhida (handle no IndexedDB) | Google Drive API v3 com upload resumable em pedaços de 8 MB |
| **Onde cai** | Direto na pasta escolhida (ex.: `Panda Audio`) | Pasta `Panda Audio` na raiz do Drive, ou qualquer pasta existente no escopo `drive` |
| **Nome repetido** | `Aula (2).m4a`, `Aula (3).m4a`… | `Aula (2).m4a`, `Aula (3).m4a`… (deduplicação por nome na pasta) |
| **Subpasta por mês** | Opcional (`AAAA-MM`) | Opcional (`AAAA-MM`) |
| **Retomada** | Requisições `Range` a partir do tamanho do temporário no OPFS | Sessão resumable retomada pelo offset do checkpoint |
| **Precisa de internet?** | Só para baixar o áudio | Sim, para baixar e enviar |
| **Configuração** | Escolher uma pasta | Cliente OAuth no Google Cloud + conectar a conta |

### 🔐 Escopos do Google Drive

| Escopo | O que permite | Quando usar |
|:---|:---|:---|
| `drive.file` **(padrão)** | A extensão só enxerga arquivos e pastas que ela mesma criou. Cria a pasta `Panda Audio` sozinha. | Recomendado: aviso mais simples do Google e menos acesso. |
| `drive` | Acesso ao Drive inteiro, incluindo **escolher uma pasta que já existe**. | Se você já tem uma pasta organizada e quer salvar nela. |

> 🔄 Trocar o escopo desconecta a conta e pede para conectar de novo, porque o Google emite o token com o escopo escolhido na autorização.

---

## 🧠 Por dentro do downloader

O downloader é 100% próprio, em JavaScript, e roda dentro do Chrome: sem `ffmpeg`, sem bibliotecas de HLS e sem app local.

| ⏱️ Duração de exemplo | 🧩 Segmentos | 📦 Tamanho do áudio | 🔐 Criptografia |
|:---:|:---:|:---:|:---:|
| **1:31:06** | **912** | **84,3 MB** | **não** |

<sub>Valores reais medidos em uma aula do curso — apenas o áudio, o vídeo não é baixado.</sub>

- 🎼 **Playlists HLS:** lê playlists mestre e escolhe a faixa de áudio; lê playlists de mídia com `#EXT-X-MAP` e `#EXT-X-BYTERANGE`.
- ⚡ **Caminho rápido:** quando o áudio é um `audio.m4s` único com faixas de bytes contíguas, baixa o arquivo inteiro direto, em partes, com retomada por `Range`.
- 🧵 **Fallback:** se houver segmentos separados, baixa em paralelo, junta na ordem e retoma pelos que faltam.
- 🔐 **AES-128 opcional:** usa WebCrypto para segmentos criptografados.
- 📦 **Saída `.m4a`:** MP4 fragmentado, pronto para VLC, Android e iPhone.
- 🗄️ **Temporário no OPFS:** o arquivo em andamento fica no armazenamento privado da extensão (`panda-<job>.part`) e é removido no fim, no cancelamento ou ao limpar.
- 🛡️ **Local por padrão:** nada sai do seu navegador além do que você autoriza (a Google Drive API, quando conectado).

### 📁 Estrutura do projeto

```text
panda-audio/
├── extension/                 # 🧩 Extensão Chrome autônoma (v2.3.0)
│   ├── manifest.json          # Manifest V3, ID fixo via key, permissões
│   ├── background.js          # service worker: captura, fila, OAuth, notificações
│   ├── offscreen.html / .js   # download HLS + verificação + entrega
│   ├── popup.html / .css / .js # Catálogo persistente, busca e fila
│   ├── options.html / .css / .js # Configurações responsivas e histórico
│   ├── lib/                   # util, store, idb, hls, verify, oauth, drive
│   ├── icons/                 # ícones 16, 48 e 128 px
│   └── README.md              # guia detalhado da extensão
├── tests/
│   ├── hls.test.mjs           # testes unitários do HLS
│   ├── drive.test.mjs         # testes unitários do Drive/OAuth
│   ├── helpers/mock-drive.mjs # servidor simulado da Drive API
│   └── e2e/extension.e2e.mjs  # teste de ponta a ponta no Chrome real
├── docs/
│   ├── banner.svg             # banner do projeto
│   ├── architecture.svg       # diagrama da arquitetura v2
│   ├── google-cloud.md        # guia visual do Google Drive
│   └── screenshots/           # capturas reais (popup, opções, app legado)
├── panda_audio.py             # 🐍 app local (legado/opcional) + CLI
├── Baixar audio Panda.bat     # atalho do app local (Windows)
├── package.json               # testes e utilitários
├── scripts/                   # manutenção segura do perfil Chrome (Windows)
├── CHANGELOG.md
├── LICENSE
└── README.md
```

---

## 🧪 Testes

Os testes usam apenas o Node 22+ (sem dependências externas) e o Chrome instalado para o e2e.

```powershell
npm test            # 62 testes unitários
npm run test:e2e    # 21 verificações no Chrome com HLS e Drive simulados
```

O e2e carrega a extensão de verdade no Chrome (headless), sobe servidores locais que imitam o HLS e a Drive API e valida: ID/redirect fixos, catálogo e busca, opções, captura por aba (ignorando vídeo), download local por byte range com hash SHA-256, nome único `(2)`, queda → retomada via checkpoint, cancelamento removendo o temporário, Drive com refresh token, pasta, upload e dedupe, subpasta por mês, token revogado e interfaces do popup e das opções.

> ℹ️ O único passo não automatizado é o login real no Google, que depende do seu consentimento. O fluxo OAuth (authorization code + PKCE + refresh token) é validado com um servidor local que imita o Google.

---

## 🐍 App local (legado, opcional)

A partir da v2.0 a extensão não precisa mais do app local. Os arquivos continuam no repositório como opção legada para quem preferir a janela Tkinter ou a linha de comando.

<details>
<summary><b>Ver instruções e captura do app local</b></summary>

<br>

<p align="center">
  <img src="docs/screenshots/app.png" alt="Janela do app local Baixar Áudio Panda mostrando um download em andamento" width="70%">
</p>

**Requisitos:** Windows 10/11, Python 3.10+ com Tkinter e `requests`.

```powershell
pip install requests
python panda_audio.py
```

Ou dê dois cliques em **`Baixar audio Panda.bat`**. O app sobe um servidor local em `http://127.0.0.1:8765` (portas 8766–8769 como reserva).

**Linha de comando:**

```powershell
python panda_audio.py --url "https://.../audio.m3u8" --out "C:\Users\SeuUsuario\Downloads" --name Aula01
python panda_audio.py --url "https://.../audio.m3u8" --info
```

O `--info` mostra duração, número de segmentos, tamanho estimado e se há criptografia, sem baixar nada.

</details>

---

## 🗺️ Roadmap

| Status | Fase | O que entrega |
|:---:|:---|:---|
| ✅ | **Fase 1 — App local** | Janela Tkinter, parser HLS próprio, download rápido por byte range, fallback por segmentos e CLI. |
| ✅ | **Fase 2 — Extensão Chrome** | Captura automática do `audio.m3u8` em qualquer aba/iframe, popup com capturas, botão de baixar e cópia de URL, integração com o app via `127.0.0.1`. |
| ✅ | **Fase 3 — Extensão autônoma (v2.0+)** | Download e gravação pela própria extensão com offscreen + OPFS; catálogo persistente com busca, qualidades e metadados; configurações responsivas; pasta local ou Google Drive; fila, retomada, histórico e verificação de integridade. |

---

## 🩺 Problemas comuns

| Sintoma | O que fazer |
|:---|:---|
| **“Nada capturado nesta aba ainda”** | Recarregue a página da aula e dê play. Se o player demorar a carregar o `audio.m3u8`, espere e clique em **Atualizar** no popup. |
| **Erro 403 / URL expirada** | A URL do `audio.m3u8` expira depois de um tempo. Volte à aula, dê play e capture de novo. |
| **“Reautorizar pasta”** | O Chrome pediu confirmação de acesso após reiniciar. Abra as configurações e clique em **Reautorizar pasta**. |
| **Drive desconectado sozinho** | No modo *Teste* do Google Cloud o token expira em ~7 dias. Clique em **Conectar Google Drive** de novo ou publique o app em *Produção* (veja [docs/google-cloud.md](docs/google-cloud.md)). |
| **Falha no upload do Drive** | Verifique a internet e se a pasta ainda existe na conta. Use **Tentar de novo** no popup: o upload retoma da sessão salva. |

---

## ⚖️ Uso responsável

> 🔐 **Uso pessoal.** Baixe apenas conteúdos que você tem direito de acessar e ouça no seu próprio ritmo. Não redistribua as aulas.
>
> 🚫 **O que este projeto não faz:** não contorna DRM, não acessa conteúdo pago sem permissão, não lê cookies e não envia nada para servidores externos — a única chamada externa opcional é a Google Drive API, autorizada por você. Tudo roda no seu Chrome.

---

<div align="center">

<sub>Feito com 💜 por <a href="https://github.com/jefmaeda">Jeferson Maeda</a> • Código sob <a href="LICENSE">licença MIT</a></sub>

</div>
