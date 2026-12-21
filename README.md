<div align="center">

<img src="docs/banner.svg" alt="Baixar Áudio Panda — só o áudio das aulas, pronto para o trajeto" width="100%">

### 🎧 Só o áudio das aulas. Pronto para o trajeto.

**Um downloader próprio para aulas em HLS (Panda Video): a extensão do Chrome captura o `audio.m3u8` sozinha e o app local baixa apenas o áudio em `.m4a` — leve, rápido e sem gastar dados móveis.**

<br>

[![Python](https://img.shields.io/badge/Python-3.13-3776AB?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org/)
[![Chrome MV3](https://img.shields.io/badge/Chrome_Extension-MV3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Windows](https://img.shields.io/badge/Windows-10%2B-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://www.microsoft.com/windows)
[![HLS fMP4](https://img.shields.io/badge/HLS-fMP4-FF5A5F?style=for-the-badge)](https://datatracker.ietf.org/doc/html/rfc8216)

[![Saída .m4a](https://img.shields.io/badge/Sa%C3%ADda-.m4a-7C3AED?style=for-the-badge)](https://en.wikipedia.org/wiki/MP4_file_format)
[![Fase 2 concluída](https://img.shields.io/badge/Fase_2-conclu%C3%ADda-16A34A?style=for-the-badge)](CHANGELOG.md)
[![Licença MIT](https://img.shields.io/badge/Licen%C3%A7a-MIT-22C55E?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-jefmaeda-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/jefmaeda)

</div>

> 🎯 **Objetivo:** baixar **somente o áudio** das aulas para ouvir no trajeto, com um clique, sem copiar URL manualmente e com **100% de código próprio** — sem serviços ou downloaders de terceiros.

---

## 📸 Veja funcionando

<table>
  <tr>
    <td width="57%" valign="top">
      <img src="docs/screenshots/app.png" alt="Janela do app local Baixar Áudio Panda mostrando um download em andamento" width="100%">
      <p align="center"><sub><b>💻 App local</b> — progresso, velocidade, cancelar e log detalhado</sub></p>
    </td>
    <td width="43%" valign="top">
      <img src="docs/screenshots/popup.png" alt="Popup da extensão do Chrome com o audio.m3u8 capturado e o botão Baixar este áudio" width="100%">
      <p align="center"><sub><b>🧩 Extensão Chrome</b> — captura o <code>audio.m3u8</code> da aba e envia ao app</sub></p>
    </td>
  </tr>
</table>

> 🖼️ As imagens acima são capturas reais do app e do popup, com dados de exemplo.

---

## ✨ Destaques

| | | |
|:---:|:---:|:---:|
| **🎧 Só o áudio**<br>Ignora `video.m3u8` e baixa apenas a faixa de áudio. Uma aula de 1h31 vira um arquivo de ~84 MB, não um vídeo pesado. | **🧩 Captura automática**<br>A extensão observa as requisições de todas as abas e iframes e encontra o `audio.m3u8` sozinha, sem F12. | **🔒 Sem DRM**<br>Só usa o que o seu próprio navegador já recebe para tocar a aula. Não contorna proteções nem lê cookies. |
| **⚡ Download esperto**<br>Detecta o `audio.m4s` único com faixas de bytes contíguas e baixa o arquivo direto, pelo caminho mais rápido. | **🧵 Segmentos em paralelo**<br>Se a playlist tiver pedaços separados, baixa em paralelo e junta tudo na ordem certa. | **💾 Salva onde quiser**<br>Nome personalizado, pasta escolhida no app e sufixo incremental se o arquivo já existir. |
| **📊 Progresso e cancelar**<br>Barra de progresso, porcentagem, velocidade, tamanho e log do que está acontecendo. | **🪟 App em Tkinter**<br>Janela nativa no Windows, sem navegador e sem instalar nada além de Python + `requests`. | **🧪 Testado no Chrome real**<br>Fluxo validado de ponta a ponta: captura, popup, envio local e salvamento em `.m4a`. |

---

## 🧭 Como funciona

<p align="center">
  <img src="docs/architecture.svg" alt="Diagrama: player da aula → extensão do Chrome → app local → Aula.m4a" width="100%">
</p>

<details>
<summary><b>🔎 Ver o diagrama de sequência detalhado</b></summary>

<br>

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#FFF1E6", "primaryTextColor": "#0F172A", "primaryBorderColor": "#FB923C", "lineColor": "#6366F1", "actorBkg": "#EEF2FF", "actorBorder": "#6366F1", "actorTextColor": "#0F172A", "signalColor": "#6366F1", "signalTextColor": "#334155", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#F59E0B", "noteTextColor": "#78350F"}} }%%
sequenceDiagram
    autonumber
    actor U as 👤 Você
    participant P as 🎬 Player da aula
    participant E as 🧩 Extensão Chrome
    participant A as 🐍 App local
    participant C as ☁️ CDN Panda
    participant D as 💾 Disco

    P->>E: solicita audio.m3u8 (webRequest)
    Note over E: guarda a URL por aba
    U->>E: clica em "Baixar este áudio"
    E->>A: POST /download (url + nome)
    A->>C: GET audio.m3u8
    C-->>A: playlist + init + segmentos
    A->>C: GET audio.m4s (streaming / byte ranges)
    C-->>A: bytes do áudio
    A->>D: grava Aula.m4a
    A-->>U: progresso, velocidade e "Pronto!"
```

</details>

---

## 🚀 Instalação

### Requisitos

| Requisito | Versão / observação |
|:---|:---|
| 🪟 **Windows** | 10 ou 11 |
| 🐍 **Python** | 3.10+ (testado no 3.13) com Tkinter — vem no instalador oficial do Windows |
| 📦 **`requests`** | `pip install requests` |
| 🌐 **Google Chrome** | versão atual com suporte a Manifest V3 |

### 1️⃣ App local

```powershell
cd panda-audio
pip install requests
python panda_audio.py
```

Ou dê dois cliques em **`Baixar audio Panda.bat`**. O app abre a janela e já sobe o servidor local em `http://127.0.0.1:8765` (se a porta estiver ocupada, tenta 8766–8769).

> 💡 **Dica:** crie um atalho na Área de Trabalho apontando para `pythonw.exe "panda_audio.py"` para abrir sem janela de console.

### 2️⃣ Extensão do Chrome

1. Abra o Chrome e digite `chrome://extensions` na barra de endereços.
2. Ative o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação**.
4. Selecione a pasta **`extension`** dentro de `panda-audio`.
5. Clique no ícone de peça de quebra-cabeça e fixe o **Baixar Áudio Panda** na barra.

> ℹ️ A extensão roda direto da pasta `extension` (não está publicada na Chrome Web Store), então esse carregamento é manual e feito **uma única vez**.

---

## 🎮 Como usar

### ⚡ Jeito rápido (com a extensão)

1. Abra o app **Baixar audio Panda** e deixe-o aberto.
2. Abra a aula no Chrome e **dê play**.
3. Clique no ícone da extensão — o status deve mostrar **App conectado**.
4. (Opcional) digite o nome do arquivo e clique em **Baixar este áudio**.
5. O app baixa só o áudio e salva em `Downloads\Panda Audio` (ou na pasta que você escolher no app).

### 🟢 Entendendo os cartões da extensão

| Cartão | O que é | O que fazer |
|:---|:---|:---|
| 🟢 **ÁUDIO ENCONTRADO** | O `audio.m3u8` da aula — é a lista real dos pedaços do áudio. | Clique em **Baixar este áudio**. É o cartão certo! |
| 🟠 **PLAYLIST MESTRE** | O índice da aula: lista qualidades e faixas disponíveis, mas não contém o áudio em si. | É só um reserva. O app também sabe seguir até a faixa de áudio, mas prefira o cartão verde. |

### 🛟 Fallback manual (sem a extensão)

1. Abra a aula no navegador.
2. Abra o **F12** → aba **Network** → filtre por `audio.m3u8`.
3. Dê play (ou recarregue a página) até aparecer `audio.m3u8`.
4. Clique com o botão direito em `audio.m3u8` → **Copy** → **Copy URL**.
5. Abra o app, cole a URL, escolha a pasta e o nome e clique em **Baixar áudio**.

Também há o botão **Copiar URL** em cada cartão da extensão, para quem preferir colar no app manualmente.

> ⏳ **A URL expira depois de um tempo.** Se o app mostrar erro 403 ou “O arquivo saiu vazio”, volte à aula, capture a URL de novo e tente outra vez.

---

## 🧠 Por dentro do downloader

O app não usa `ffmpeg` nem bibliotecas de HLS: o parser e o download são próprios.

| ⏱️ Duração de exemplo | 🧩 Segmentos | 📦 Tamanho do áudio | 🔐 Criptografia |
|:---:|:---:|:---:|:---:|
| **1:31:06** | **912** | **84,3 MB** | **não** |

<sub>Valores reais medidos em uma aula do curso — apenas o áudio, o vídeo não é baixado.</sub>

- 🎼 **Playlists HLS:** lê playlists mestre e escolhe a faixa de áudio; lê playlists de mídia com `#EXT-X-MAP` e `#EXT-X-BYTERANGE`.
- ⚡ **Caminho rápido:** quando o áudio é um `audio.m4s` único com faixas de bytes contíguas, baixa o arquivo inteiro direto.
- 🧵 **Fallback:** se houver segmentos separados, baixa em paralelo e junta na ordem.
- 🔐 **AES-128 opcional:** suporta segmentos criptografados se o pacote `cryptography` estiver instalado.
- 📦 **Saída `.m4a`:** MP4 fragmentado, pronto para VLC, Android e iPhone.
- 🛡️ **Local por padrão:** o app só escuta em `127.0.0.1` e recusa pedidos de origens que não sejam a extensão do Chrome.

### 📁 Estrutura do projeto

```text
panda-audio/
├── panda_audio.py            # app Tkinter + downloader HLS + servidor local
├── Baixar audio Panda.bat    # inicialização rápida no Windows
├── extension/
│   ├── manifest.json         # Manifest V3
│   ├── background.js         # observa requisições e guarda o audio.m3u8
│   ├── popup.html / .css / .js
│   ├── icons/                # ícones 16, 48 e 128 px
│   └── README.md             # guia detalhado da extensão
├── docs/                     # banner, diagrama e capturas de tela
├── CHANGELOG.md
├── LICENSE
└── README.md
```

---

## 🛠️ Linha de comando (opcional)

```powershell
python panda_audio.py --url "https://.../audio.m3u8" --out "C:\Users\SeuUsuario\Downloads" --name Aula01
python panda_audio.py --url "https://.../audio.m3u8" --info
```

O `--info` mostra duração, número de segmentos, tamanho estimado e se há criptografia, sem baixar nada.

---

## 🗺️ Roadmap

| Status | Fase | O que entrega |
|:---:|:---|:---|
| ✅ | **Fase 1 — App local** | Janela Tkinter, parser HLS próprio, download rápido por byte range, fallback por segmentos e CLI. |
| ✅ | **Fase 2 — Extensão Chrome** | Captura automática do `audio.m3u8` em qualquer aba/iframe, popup com capturas, botão de baixar e cópia de URL, integração com o app via `127.0.0.1`. |
| 🚧 | **Fase 3 — Extensão autônoma** | Baixar e salvar direto pela extensão (escolher pasta, progresso e cancelamento no popup), sem precisar manter o app aberto. |

---

## ⚖️ Uso responsável

> 🔐 **Uso pessoal.** Baixe apenas conteúdos que você tem direito de acessar e ouça no seu próprio ritmo. Não redistribua as aulas.
>
> 🚫 **O que este projeto não faz:** não contorna DRM, não acessa conteúdo pago sem permissão, não lê cookies e não envia nada para servidores externos — tudo roda no seu computador.

---

<div align="center">

<sub>Feito com 💜 por <a href="https://github.com/jefmaeda">Jeferson Maeda</a> • Código sob <a href="LICENSE">licença MIT</a></sub>

</div>
