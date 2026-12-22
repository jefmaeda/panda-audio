# ☁️ Guia visual: conectar o Google Drive

Este guia mostra, passo a passo, como criar o **seu próprio cliente OAuth** no Google Cloud para a extensão **Baixar Áudio Panda** salvar os áudios direto no seu Google Drive.

> ⏱️ **Tempo:** cerca de 5 minutos, uma única vez.
> 💳 **Custo:** R$ 0. O Google Drive API tem cota gratuita de sobra para uso pessoal e o projeto no Google Cloud é grátis.
> 🖥️ **Não precisa** do Google Drive para Desktop, nem de instalar nada.

---

## 🧭 O que você vai fazer

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#EFF6FF", "primaryTextColor": "#0F172A", "primaryBorderColor": "#60A5FA", "lineColor": "#6366F1", "actorBkg": "#EEF2FF", "actorBorder": "#6366F1", "actorTextColor": "#0F172A", "signalColor": "#6366F1", "signalTextColor": "#334155", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#F59E0B", "noteTextColor": "#78350F"}} }%%
flowchart LR
    A["1️⃣ Criar projeto<br>no Google Cloud"] --> B["2️⃣ Ativar a<br>Google Drive API"]
    B --> C["3️⃣ Tela de<br>consentimento"]
    C --> D["4️⃣ Criar cliente OAuth<br>Aplicativo Web"]
    D --> E["5️⃣ Colar Client ID + Secret<br>nas configurações"]
    E --> F["6️⃣ Conectar e<br>autorizar a conta"]
    style A fill:#DBEAFE,stroke:#3B82F6,color:#0F172A
    style B fill:#DCFCE7,stroke:#22C55E,color:#0F172A
    style C fill:#FEF3C7,stroke:#F59E0B,color:#0F172A
    style D fill:#EDE9FE,stroke:#8B5CF6,color:#0F172A
    style E fill:#FFE4E6,stroke:#F43F5E,color:#0F172A
    style F fill:#CFFAFE,stroke:#06B6D4,color:#0F172A
```

---

## 📋 Os dois valores que você vai usar

A extensão tem um **ID fixo** (definido no `manifest.json`), então estes valores são sempre os mesmos:

| O que é | Valor exato |
|:---|:---|
| 🆔 **ID da extensão** | `pngbimafmmegopplhofnejnfenngojcm` |
| 🔗 **URI de redirecionamento autorizado** | `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2` |

> 💡 Nas **Configurações** da extensão, o endereço aparece na seção **Google Drive** com um botão **Copiar**. Use o botão para evitar erros de digitação: o Google exige que o endereço seja **idêntico**, caractere por caractere (inclusive `https` e sem barra no final).

<details>
<summary><b>❓ Por que existe esse endereço <code>chromiumapp.org</code>?</b></summary>

<br>

É o redirecionamento oficial do Chrome para extensões (`chrome.identity.getRedirectURL("oauth2")`). Depois que você autoriza no Google, o navegador devolve o código de autorização para a extensão por esse endereço — nenhum site externo recebe nada. A extensão troca o código por tokens usando **Authorization Code + PKCE + Client Secret**, exatamente como o Google recomenda para clientes do tipo *Aplicativo Web*.

</details>

---

## 1️⃣ Criar o projeto no Google Cloud

1. Acesse **[console.cloud.google.com/projectcreate](https://console.cloud.google.com/projectcreate)** e faça login com a conta Google cujo Drive você quer usar.
2. Aceite os termos, se for a primeira vez.
3. Em **Nome do projeto**, digite algo como `Panda Audio`.
4. Clique em **Criar** e espere alguns segundos até o projeto ficar pronto.
5. Confirme que o projeto **Panda Audio** está selecionado no seletor de projetos no topo da página.

> ⚠️ Se você já tem outros projetos, não misture: use o seletor lá em cima para escolher sempre o **Panda Audio** nos próximos passos.

---

## 2️⃣ Ativar a Google Drive API

1. Abra **[console.cloud.google.com/apis/library/drive.googleapis.com](https://console.cloud.google.com/apis/library/drive.googleapis.com)** (atalho direto).
2. Confirme que o projeto selecionado é o **Panda Audio**.
3. Clique em **Ativar** e aguarde alguns segundos.

> ✅ Se a página mostrar **Gerenciar** em vez de **Ativar**, a API já está ativada — pode seguir.

---

## 3️⃣ Configurar a tela de consentimento

No Google Cloud atual, esta parte fica em **Google Auth Platform** (*APIs e serviços → Google Auth Platform*, ou o link direto abaixo).

1. Abra **[console.cloud.google.com/auth/overview](https://console.cloud.google.com/auth/overview)**.
2. Se aparecer **Get started**, clique em **Get started** e preencha:
   - **App name (Nome do app):** `Panda Audio`
   - **User support email:** seu e-mail
   - **Audience (Público):** **External (Externo)**
   - **Contact information:** seu e-mail
   - Aceite a política e clique em **Create**.
3. Em **Branding**, confira se o nome está `Panda Audio` e o e-mail de suporte está certo.
4. Em **Audience (Público)**, você tem duas opções:

| Modo | O que fazer | Vantagem | Desvantagem |
|:---|:---|:---|:---|
| 🧪 **Teste** (mais simples) | Em **Test users**, clique em **Add users** e adicione **o seu próprio e-mail**. | Não precisa de verificação nem de aviso de app não verificado. | O Google expira a conexão em ~7 dias; basta clicar em **Conectar Google Drive** de novo. |
| 🚀 **Produção** (recomendado para uso contínuo) | Clique em **Publish app** para passar para *In production*. | A conexão não expira a cada 7 dias. | Aparece o aviso “app não verificado”; clique em **Avançado → Continuar** (é o seu próprio app). |

5. Em **Data Access (Acesso a dados)**, não é obrigatório adicionar nada: a extensão pede o escopo no momento de conectar (`drive.file` por padrão, ou `drive` se você escolher o Drive inteiro nas configurações).

> ℹ️ Em contas de trabalho/instituição (Google Workspace), o administrador pode bloquear apps externos. Nesse caso, use uma conta pessoal ou peça liberação ao administrador.

---

## 4️⃣ Criar o cliente OAuth

1. Abra **[console.cloud.google.com/auth/clients](https://console.cloud.google.com/auth/clients)** (ou *APIs e serviços → Credenciais*).
2. Clique em **Create client (Criar credenciais → ID do cliente OAuth)**.
3. Em **Application type (Tipo de aplicativo)**, escolha **Web application (Aplicativo da Web)**.
4. Em **Name**, digite `Baixar Áudio Panda (extensão)`.
5. Em **Authorized redirect URIs (URIs de redirecionamento autorizados)**, clique em **Add URI** e cole exatamente:

   ```text
   https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2
   ```

6. **Não** precisa preencher *Authorized JavaScript origins*.
7. Clique em **Create**.
8. Vai aparecer uma janela com **Client ID** e **Client Secret**:
   - Copie o **Client ID** (termina em `.apps.googleusercontent.com`).
   - Copie o **Client Secret** (começa com `GOCSPX-`).
   - Você também pode baixar o JSON, mas basta copiar os dois valores.

> 🔒 O **Client Secret** é como uma senha do seu cliente OAuth. Ele fica guardado **apenas no armazenamento local deste navegador** (`chrome.storage.local`) e é usado somente na troca do código pelo token com o Google. Não compartilhe este repositório com credenciais coladas nele.

---

## 5️⃣ Colar as credenciais na extensão

1. Clique no ícone do **Baixar Áudio Panda** → botão de **engrenagem** (Configurações).
2. Na seção **Google Drive → 1. Cliente OAuth do seu Google Cloud**:
   - Cole o **Client ID**.
   - Cole o **Client Secret** (use **Mostrar** para conferir).
3. Clique em **Salvar credenciais**.
4. Confira o **URI de redirecionamento** exibido na caixa acima dos campos: ele precisa ser **igual** ao que você cadastrou no Google Cloud.
5. Em **2. Escopo e pasta no Drive**, escolha uma opção:

| Opção | O que faz |
|:---|:---|
| 🟢 **Recomendado: só a pasta Panda Audio** (`drive.file`) | A extensão só enxerga o que ela mesma criou. Cria a pasta `Panda Audio` na raiz do Drive automaticamente. |
| 🔵 **Acesso ao Drive inteiro** (`drive`) | Permite clicar em **Escolher pasta existente** e salvar em qualquer pasta que já existe na sua conta. |

6. (Opcional) Se você escolheu o Drive inteiro, clique em **Escolher pasta existente** e selecione a pasta desejada. No escopo recomendado, ela usa a pasta `Panda Audio` da raiz (você pode trocar o nome em **Criar / usar pasta**).

---

## 6️⃣ Conectar e autorizar

1. Clique em **Conectar Google Drive**.
2. O Chrome abre uma janela do Google. Escolha a conta que você quer usar.
3. Na tela de permissões:
   - Se aparecer **“O Google não verificou este app”**, clique em **Avançado** → **Acessar Baixar Áudio Panda (não seguro)** — é o seu próprio app, criado por você. Se estiver em modo *Teste*, primeiro adicione o seu e-mail em **Usuários de teste** (passo 3).
   - Clique em **Continuar** e permita o acesso.
4. A janela fecha sozinha e o selo muda para **Conectado**, mostrando o e-mail da conta e a pasta escolhida.

> ✅ Pronto! No popup, escolha **Google Drive** como destino e clique em **Baixar este áudio**. O upload aparece na fila com o progresso e o botão **Abrir no Drive ↗** ao concluir.

---

## 🔄 Como a extensão guarda o acesso

```mermaid
%%{init: {"theme": "base", "themeVariables": {"primaryColor": "#ECFDF5", "primaryTextColor": "#0F172A", "primaryBorderColor": "#34D399", "lineColor": "#6366F1", "actorBkg": "#EEF2FF", "actorBorder": "#6366F1", "actorTextColor": "#0F172A", "signalColor": "#6366F1", "signalTextColor": "#334155", "noteBkgColor": "#FEF3C7", "noteBorderColor": "#F59E0B", "noteTextColor": "#78350F"}} }%%
sequenceDiagram
    autonumber
    participant U as 👤 Você
    participant E as 🧩 Extensão
    participant G as 🔐 Google

    U->>E: Conectar Google Drive
    E->>G: authorization code + PKCE (S256)
    G-->>E: redireciona para chromiumapp.org/oauth2 com code
    E->>G: code + code_verifier + Client Secret
    G-->>E: access_token (1h) + refresh_token
    Note over E: tokens ficam em chrome.storage.local
    E->>G: usa access_token para criar pasta e enviar
    G-->>E: 401? renova com refresh_token
    Note over E: o upload resumable continua de onde parou
```

- 🔑 O **access token** dura cerca de 1 hora e é renovado automaticamente com o **refresh token**.
- 🔒 O refresh token fica só em `chrome.storage.local` e pode ser desligado em **Desconectar** (que também revoga o token no Google).
- 🧹 Trocar o escopo (`drive.file` ↔ `drive`) **desconecta** a conta e limpa a pasta escolhida, porque o novo escopo precisa de uma nova autorização.
- ⚠️ Se você clicar em **Desconectar** ou se o token for revogado no Google, os downloads para o Drive mostram erro de autorização; basta conectar de novo nas configurações.

---

## 🩺 Solução de problemas

| Mensagem / sintoma | Causa provável | Como resolver |
|:---|:---|:---|
| **`redirect_uri_mismatch`** | O endereço cadastrado no Google Cloud não é idêntico ao da extensão. | Em **Google Auth Platform → Clients**, abra o cliente e confira *Authorized redirect URIs*: precisa ser `https://pngbimafmmegopplhofnejnfenngojcm.chromiumapp.org/oauth2` (sem barra no fim, sem espaços). |
| **“Acesso bloqueado: app não concluiu o processo de verificação”** | O app está em modo *Teste* e sua conta não está na lista de usuários de teste. | Adicione o seu e-mail em **Audience → Test users**, ou publique o app em **Produção**. |
| **“O Google não verificou este app”** | Normal para apps próprios. | Clique em **Avançado → Acessar … (não seguro)** e continue. |
| **“Acesso bloqueado: este app solicitou acesso a informações confidenciais”** | Escopo restrito usado por app em modo *Teste* com conta fora da lista de teste. | Use a mesma conta que você adicionou em *Test users* ou publique o app em *Produção*. |
| **`invalid_client`** / **“Cliente OAuth inválido”** | Client ID ou Client Secret incorretos, ou cliente criado como outro tipo (ex.: *App para computador*). | Recopie os dois valores e confirme que o cliente é do tipo **Aplicativo da Web**. |
| **A conexão cai a cada ~7 dias** | App em modo *Teste*: o Google expira o refresh token. | Clique em **Conectar Google Drive** de novo ou publique o app em **Produção**. |
| **“Este app está bloqueado”** em conta corporativa | Administrador do Workspace bloqueou apps externos. | Use uma conta pessoal ou peça ao administrador para permitir o app. |
| **Token revogado / 401 no upload** | Você removeu o acesso em `myaccount.google.com/permissions` ou o token expirou. | Em **Configurações**, clique em **Desconectar** e depois em **Conectar Google Drive**. |
| **Não acha a pasta no Drive** | O escopo `drive.file` só mostra o que a extensão criou; ou a pasta foi trocada. | Use a pasta `Panda Audio` criada pela extensão, ou mude para o escopo `drive` e escolha uma pasta existente. |

> 💡 Ainda com dúvida? Abra uma issue em [github.com/jefmaeda/panda-audio/issues](https://github.com/jefmaeda/panda-audio/issues) contando em que passo você parou (nunca cole seu Client Secret).

---

## 🛡️ Perguntas frequentes

<details>
<summary><b>Preciso deixar o Google Cloud aberto depois de configurar?</b></summary>

Não. O projeto pode ficar parado; a extensão só usa o Client ID e o Secret que você colou. Não apague o projeto nem o cliente OAuth, senão a conexão para de funcionar.

</details>

<details>
<summary><b>O Client Secret fica visível para os sites que eu visito?</b></summary>

Não. Ele fica no `chrome.storage.local` da extensão, isolado dos sites. Os scripts de conteúdo não são usados; o único código com acesso a esse armazenamento é a própria extensão.

</details>

<details>
<summary><b>Meu Drive tem várias contas. Qual delas será usada?</b></summary>

A conta que você escolher na janela do Google na hora de clicar em **Conectar Google Drive**. Para trocar, clique em **Desconectar** e conecte com a outra conta.

</details>

<details>
<summary><b>Onde os arquivos são salvos?</b></summary>

No escopo recomendado (`drive.file`), dentro da pasta `Panda Audio` na raiz do Drive. Se a opção **Subpastas por mês** estiver ligada nas preferências, dentro de `Panda Audio/AAAA-MM` (ex.: `Panda Audio/2026-12`). Se você escolher o escopo `drive`, vale a pasta que você selecionar.

</details>

<details>
<summary><b>O que acontece se eu fechar o Chrome no meio do upload?</b></summary>

O upload resumable guarda a sessão e o offset já enviado no checkpoint. Ao reabrir o Chrome, a fila retoma o envio a partir do ponto salvo — sem começar do zero.

</details>

<details>
<summary><b>Dá para usar a extensão sem o Google Drive?</b></summary>

Sim. O destino **Computador** não usa OAuth nenhum: basta escolher uma pasta local nas configurações.

</details>

---

<div align="center">

<sub>Voltar para o <a href="../README.md">README principal</a> • Guia da <a href="../extension/README.md">extensão</a></sub>

</div>
