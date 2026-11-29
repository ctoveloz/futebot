<div align="center">

<img src="assets/logo.svg" width="192" alt="FuteBOT: robô segurando uma bola de futebol">

<h1>FuteBOT</h1>

</div>

Bot de WhatsApp para grupos de futebol. Ele acompanha os jogos no FlashScore e,
nos grupos em que está, manda **gol em tempo real**, **informações antes do jogo**,
roda um **bolão de palpites com ranking** e tem **joguinhos** (quiz, forca e pênalti)
para animar o grupo entre as partidas.

É **gratuito**, sem cobrança e sem anúncios. Você roda no seu computador ou num
servidor, com um número de WhatsApp seu.

> ⚠️ **Leia antes:** o bot usa um cliente **não oficial** do WhatsApp. O WhatsApp
> pode banir números que usam automação. **Use um chip só para o bot**, nunca o seu
> número pessoal, e evite mandar mensagens em massa.

Este guia foi escrito para quem **nunca programou**. Siga na ordem e copie os
comandos exatamente como estão.

---

## Sumário

1. [O que o bot faz](#1-o-que-o-bot-faz)
2. [O que você vai precisar](#2-o-que-você-vai-precisar)
3. [Onde rodar: PC ou servidor?](#3-onde-rodar-pc-ou-servidor)
4. [Instalação no PC com Windows](#4-instalação-no-pc-com-windows)
5. [Instalação num servidor Linux (VPS)](#5-instalação-num-servidor-linux-vps)
6. [Configurando o arquivo .env](#6-configurando-o-arquivo-env)
7. [Conectando o número do bot (QR Code)](#7-conectando-o-número-do-bot-qr-code)
8. [Colocando o bot nos grupos](#8-colocando-o-bot-nos-grupos)
9. [Todos os comandos](#9-todos-os-comandos)
10. [Atualizar, parar e fazer backup](#10-atualizar-parar-e-fazer-backup)
11. [Problemas comuns](#11-problemas-comuns)
12. [Como funciona por dentro (para desenvolvedores)](#12-como-funciona-por-dentro-para-desenvolvedores)
13. [Licença](#13-licença)

---

## 1. O que o bot faz

| Recurso | Como funciona |
|---|---|
| 🔔 **Gol em tempo real** | Avisa cada gol nos grupos que seguem aquele campeonato ou time. Também avisa **gol anulado**. |
| 🕗 **Info pré-jogo** | Cerca de 2 horas antes do jogo, manda horário, árbitro, odds e onde assistir. |
| 🎯 **Bolão de palpites** | Quem responde a mensagem de pré-jogo com `!2x1` registra um palpite. No fim do jogo o bot anuncia quem acertou e atualiza o ranking. |
| 🏆 **Rankings** | Ranking do grupo, ranking geral entre todos os grupos e um ranking especial de torneio (configurado para a Copa do Mundo 2026). |
| 🕹️ **Joguinhos** | Quiz de futebol 1x1, forca com o grupo todo e disputa de pênalti. Tudo vale **XP**. |
| 📢 **Aviso geral** | Você (dono do bot) pode mandar uma mensagem para todos os grupos de uma vez. |
| 📊 **Painel web** | Uma página com senha, aberta no navegador, onde você conecta o número e acompanha tudo. |
| 📱 **Vários números** | Dá para ligar mais de um número ao mesmo bot e dividir os grupos entre eles. |

Cada grupo escolhe o que quer acompanhar: **campeonatos** e/ou **times da Série A**.
Enquanto o grupo não escolhe nada, o bot fica quieto lá.

---

## 2. O que você vai precisar

- ✅ **Um chip de celular só para o bot**, com WhatsApp instalado num celular.
  Pode ser um celular velho; ele só é usado para ler o QR Code uma vez.
- ✅ **Um computador ou servidor ligado o tempo todo.** O bot só funciona enquanto
  estiver rodando.
- ✅ **Internet estável.**
- ⭐ **Opcional:** uma chave da OpenAI, para o quiz e a forca funcionarem
  ([criar chave](https://platform.openai.com/api-keys); é paga por uso, e o custo do quiz é baixo).
- ⭐ **Opcional:** uma chave do Google Gemini, para traduzir textos do pré-jogo
  ([criar chave grátis](https://aistudio.google.com/apikey)).

---

## 3. Onde rodar: PC ou servidor?

| | 💻 **PC comum** | ☁️ **Servidor (VPS)** |
|---|---|---|
| Custo | Grátis (só a energia) | Mensalidade, normalmente a partir de ~US$ 5 a 10/mês |
| Dificuldade | Mais fácil | Um pouco mais difícil (comandos no terminal) |
| Fica online 24h? | Só se o PC ficar ligado e sem hibernar | Sim, sempre |
| Queda de energia/internet em casa | O bot para | Não afeta |
| Recomendado para | Testar, poucos grupos | Uso sério, muitos grupos |

👉 **Recomendação:** comece pelo **PC** para conhecer o bot. Se gostar e quiser
deixar sempre ligado, passe para um **servidor**.

### Dicas de servidores (VPS)

Escolha um servidor com:
- **Sistema:** Ubuntu 24.04 (ou 22.04), versão **x86_64 / AMD64**. Evite servidores **ARM**,
  porque o Chrome que o bot baixa automaticamente não tem versão para ARM no Linux.
- **Memória:** **2 GB de RAM** no mínimo (4 GB é mais tranquilo). O bot abre um
  navegador Chrome, que consome bastante memória.
- **Processador:** 2 vCPUs.
- **Disco:** 20 GB já sobra.
- **Localização:** de preferência **no Brasil (São Paulo)**. O FlashScore mostra
  odds e canais de transmissão conforme o país do servidor.

Provedores conhecidos (confira o preço atual no site de cada um):

| Provedor | Tem servidor no Brasil? | Observação |
|---|---|---|
| [Hostinger VPS](https://www.hostinger.com.br/vps) | ✅ | Painel em português, bom para iniciantes |
| [Magalu Cloud](https://magalu.cloud) | ✅ | Empresa brasileira, cobra em reais |
| [Vultr](https://www.vultr.com) | ✅ (São Paulo) | Simples de usar, cobrança por hora |
| [AWS Lightsail](https://aws.amazon.com/pt/lightsail/) | ✅ (São Paulo) | Da Amazon; preço fixo mensal |
| [Contabo](https://contabo.com) | ✅ (São Paulo) | Muita memória pelo preço |
| [Hetzner](https://www.hetzner.com/cloud) | ❌ (Europa/EUA) | Muito barato; as odds podem aparecer de outro país |
| [DigitalOcean](https://www.digitalocean.com) | ❌ (EUA/Europa) | Muitos tutoriais na internet |

> 💡 A Oracle Cloud tem um plano grátis, mas as máquinas grátis com memória
> suficiente são **ARM** (veja o aviso acima). Não é recomendado para iniciantes.

---

## 4. Instalação no PC com Windows

> Usa Mac ou Linux no PC? Os passos são parecidos: instale o Node.js 22 pelo
> [site oficial](https://nodejs.org) e siga a partir do **Passo 3**, usando o
> Terminal. Onde estiver `copy`, use `cp`; onde estiver `notepad`, use outro editor de texto.

### Passo 1 — Instalar o Node.js

O Node.js é o programa que "roda" o bot.

1. Entre em **https://nodejs.org**.
2. Baixe a versão **LTS** (o botão verde). Precisa ser a **versão 22.13 ou mais nova**
   (o bot usa o banco SQLite que já vem dentro do Node).
3. Abra o arquivo baixado e clique em **Next** até o fim, deixando tudo como está.

### Passo 2 — Baixar o bot

1. Nesta página do GitHub, clique no botão verde **`<> Code`** e depois em **Download ZIP**.
2. Vá até a pasta **Downloads**, clique com o botão direito no arquivo `.zip` e
   escolha **Extrair tudo…**.
3. Mova a pasta extraída para um lugar fácil, por exemplo **`C:\futebot`**.

### Passo 3 — Abrir o terminal dentro da pasta

1. Abra a pasta `C:\futebot` no Explorador de Arquivos. Você deve ver a pasta
   `src` e os arquivos `package.json` e `README.md`.
2. Clique com o **botão direito num espaço vazio** da pasta e escolha
   **Abrir no Terminal**.
   - No Windows 10: segure **Shift**, clique com o botão direito e escolha
     **Abrir janela do PowerShell aqui**.
3. Para conferir se o Node.js foi instalado, digite e aperte **Enter**:
   ```
   node -v
   ```
   Deve aparecer algo como `v22.x.x` (ou um número maior). Se der erro, feche o
   terminal, abra de novo e tente outra vez. Se continuar dando erro, reinstale o Node.js.

### Passo 4 — Instalar as dependências

Ainda no terminal, digite:
```
npm install
```
Isso baixa tudo que o bot precisa, **inclusive um navegador Chrome próprio**.
Pode levar alguns minutos. Avisos em amarelo (`warn`) são normais.

### Passo 5 — Criar o arquivo de configuração

Digite estes dois comandos, um de cada vez:
```
copy .env.example .env
notepad .env
```
O Bloco de Notas vai abrir. Siga a seção **[6. Configurando o arquivo .env](#6-configurando-o-arquivo-env)**,
salve com **Ctrl + S** e feche.

### Passo 6 — Ligar o bot

```
npm start
```
Uma janela do Chrome vai abrir sozinha no site do FlashScore. **Não feche essa janela**,
porque é assim que o bot lê os placares. Pode minimizá-la.

No terminal vão aparecer várias mensagens. Uma delas é:
```
📊 Dashboard disponível em http://localhost:3050
```
Agora siga para **[7. Conectando o número do bot](#7-conectando-o-número-do-bot-qr-code)**.

### Passo 7 — Deixar o PC sempre pronto

- **Não deixe o PC hibernar:** Configurações → Sistema → Energia → em
  "Suspensão", escolha **Nunca** (pelo menos quando estiver na tomada).
- **Para desligar o bot:** clique no terminal e aperte **Ctrl + C**.
- **Para ligar de novo** (depois de reiniciar o PC, por exemplo): abra o terminal
  na pasta (Passo 3) e rode `npm start`. Não precisa ler o QR de novo.

---

## 5. Instalação num servidor Linux (VPS)

Depois de contratar o servidor (veja as [dicas](#dicas-de-servidores-vps)), o
provedor envia o **IP** do servidor (algo como `203.0.113.10`) e a **senha** do
usuário `root`.

### Passo 1 — Entrar no servidor

No seu PC com Windows, abra o **Terminal** (menu Iniciar → digite "Terminal") e rode,
trocando pelo IP do seu servidor:
```
ssh root@203.0.113.10
```
- Na primeira vez ele pergunta `Are you sure you want to continue connecting?`.
  Digite `yes` e aperte Enter.
- Digite a senha. **Os caracteres não aparecem enquanto você digita; isso é normal.**
  Aperte Enter.

Agora tudo que você digitar roda **no servidor**.

> 💡 Muitos provedores (Hostinger, Vultr, Lightsail…) também têm um botão
> **"Console"** no painel do site, que abre o terminal direto no navegador.

### Passo 2 — Instalar o Node.js e as bibliotecas do Chrome

Copie e cole **um bloco de cada vez**. Para colar no terminal, use o botão direito do mouse.

Atualizar o sistema:
```bash
apt update && apt upgrade -y
```

Instalar o Node.js 22:
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt install -y nodejs git
```

Instalar as bibliotecas de que o Chrome precisa no Linux:
```bash
apt install -y ca-certificates fonts-liberation libasound2t64 libatk-bridge2.0-0 \
  libatk1.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libnss3 libxcomposite1 \
  libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 build-essential python3
```
> No Ubuntu 22.04, troque `libasound2t64` por `libasound2`.

Conferir:
```bash
node -v
```
Deve mostrar `v22.x.x`.

### Passo 3 — Baixar e instalar o bot

Baixe o código:
```bash
cd ~
git clone https://github.com/ctoveloz/futebot.git
cd futebot
npm install
```

### Passo 4 — Configurar

```bash
cp .env.example .env
nano .env
```
O editor **nano** vai abrir. Use as setas do teclado para andar e preencha
conforme a seção **[6](#6-configurando-o-arquivo-env)**. **No servidor, mude também:**
```
CHROME_HEADLESS=1
```
(o servidor não tem tela, então o Chrome precisa rodar "invisível").

Para salvar no nano: **Ctrl + O**, depois **Enter**. Para sair: **Ctrl + X**.

### Passo 5 — Ligar o bot e deixar rodando 24h (pm2)

O **pm2** mantém o bot ligado, reinicia se ele travar e liga sozinho quando o
servidor reiniciar.
```bash
npm install -g pm2
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```
O `pm2 startup` mostra uma linha começando com `sudo env PATH=...`. Se aparecer,
**copie essa linha e rode** também.

Para ver o que o bot está fazendo: `pm2 logs futebot` (aperte **Ctrl + C** para
sair da visualização; o bot continua rodando).

### Passo 6 — Abrir o painel a partir do seu PC (com segurança)

O painel roda **dentro** do servidor. Para abri-lo no seu navegador sem expô-lo
na internet, use um "túnel". No **seu PC**, abra **outro** terminal e rode:
```
ssh -L 3050:localhost:3050 root@203.0.113.10
```
Digite a senha e **deixe essa janela aberta**. Agora, no navegador do seu PC,
abra **http://localhost:3050** e siga a seção **[7](#7-conectando-o-número-do-bot-qr-code)**.

> 🔒 Por segurança, o painel só aceita conexões vindas do próprio servidor
> (`DASHBOARD_HOST=127.0.0.1`). Por isso o acesso é pelo túnel acima: tentar abrir
> `http://IP-DO-SERVIDOR:3050` direto não funciona, e isso é proposital.

---

## 6. Configurando o arquivo .env

O `.env` guarda as **suas** configurações e senhas. **Nunca compartilhe esse arquivo.**
Cada linha é `NOME=valor`, sem espaços em volta do `=`.

### Obrigatórios

```
SUPER_ADMIN=5511999999999
```
👉 **Seu número de WhatsApp pessoal** (não o do bot), que vai ser o "dono" do bot:
recebe avisos e pode usar os comandos de dono. Use só números: `55` (Brasil) +
DDD + número. Exemplo: (11) 99999-9999 vira `5511999999999`.

```
DASHBOARD_SENHA=uma-senha-forte-aqui
```
👉 Senha para abrir o painel. Invente uma senha forte.

### Opcionais (pode deixar em branco)

| Linha | Para que serve |
|---|---|
| `OPENAI_API_KEY=` | Cole sua chave da OpenAI para ativar o `!quiz` e a `!forca`. |
| `GEMINI_API_KEY=` | Cole sua chave do Gemini para traduzir textos do pré-jogo. |
| `GRUPO_OFICIAL_LINK=` | Link de convite de um grupo seu. Aparece no menu do privado do bot. |
| `GRUPO_AVISOS_NOME=` | Nome de um grupo com você e o número do bot. Recebe aviso se o bot cair. |
| `DASHBOARD_PORT=3050` | Porta do painel. Só mude se a 3050 já estiver em uso. |
| `DASHBOARD_HOST=127.0.0.1` | Quem pode abrir o painel. O padrão (`127.0.0.1`) só deixa abrir no próprio computador, o que é mais seguro. `0.0.0.0` libera para a rede; só use com firewall, porque a senha trafega sem criptografia. |
| `CHROME_HEADLESS=0` | `1` = Chrome sem janela (**use 1 em servidor**). |
| `SUPER_ADMIN_LID=` | Só se o bot não reconhecer você como dono (veja [Problemas comuns](#11-problemas-comuns)). |
| `FLASHSCORE_EMAIL=` / `FLASHSCORE_SENHA=` | Login no FlashScore, para escolher quais campeonatos aparecem (veja abaixo). |
| `TEST_GROUP_ID=` | Grupo de teste para o `!todos-teste`. |

As demais linhas do arquivo são para usos avançados; pode deixar como estão.

#### Quais campeonatos aparecem no `!campeonatos`?

São as ligas **fixadas** ("Minhas Ligas") no FlashScore. Sem login, aparecem as
ligas padrão da região do computador ou servidor. Para escolher outras:
1. Crie uma conta grátis em **flashscore.com**.
2. Fixe as ligas que quiser (o alfinete 📌 ao lado do nome da liga).
3. Coloque o e-mail e a senha dessa conta em `FLASHSCORE_EMAIL` e `FLASHSCORE_SENHA`.

---

## 7. Conectando o número do bot (QR Code)

1. Com o bot ligado, abra no navegador: **http://localhost:3050**
2. O navegador pede usuário e senha. **Usuário:** qualquer coisa (ex.: `admin`).
   **Senha:** a que você colocou em `DASHBOARD_SENHA`.
3. Clique em **📱 Números** e depois em **Gerar QR** no Número 1.
4. No **celular do bot**: abra o WhatsApp → **⋮** (ou Configurações) →
   **Aparelhos conectados** → **Conectar um aparelho** → aponte a câmera para o QR.
5. Em alguns segundos o número aparece como **Conectado** ✅.

Pronto! Você só faz isso **uma vez**. A conexão fica salva na pasta `data/`.

> O QR expira em cerca de 20 segundos e é trocado sozinho por outro. Se não der
> tempo, é só ler o próximo.

**Quer usar mais de um número?** No painel, clique em **➕ Adicionar número** e
repita o processo com outro celular.

---

## 8. Colocando o bot nos grupos

1. **Adicione o número do bot ao grupo**, como faria com qualquer contato.
   (Outra forma: alguém manda o **link de convite** do grupo no **privado** do
   bot. Você, o dono, recebe o pedido e decide.)
2. O bot se apresenta no grupo.
3. Um **administrador do grupo** escolhe o que acompanhar:

```
!campeonatos       → mostra a lista numerada de campeonatos
!add-camp 3        → passa a seguir o campeonato nº 3
!add-camp 3 7 12   → segue vários de uma vez (até 5 por grupo)
!times             → mostra os times da Série A
!add-time 5        → passa a seguir o time nº 5
!registrados       → mostra o que o grupo está seguindo
```

Pronto: a partir daí o grupo recebe os gols, o pré-jogo e pode participar do bolão.

> 🔒 **Controle quem pode colocar o bot em grupos.** Por padrão, qualquer pessoa
> pode adicionar um número a um grupo. No celular do bot, vá em **Configurações →
> Privacidade → Grupos** e escolha **Meus contatos**. Assim só entra quem você
> salvou nos contatos; os demais pedem pelo privado e você decide. Os pedidos pelo
> privado têm limite de 3 por pessoa a cada 24 horas.

**Como funciona o bolão:** cerca de 2h antes do jogo chega a mensagem
**INFO PRÉ-JOGO**. Para dar o palpite, **responda essa mensagem** (toque e segure →
Responder) com o placar, por exemplo `!2x1`. Dá para trocar o palpite quantas vezes
quiser **até o jogo começar**. No fim do jogo o bot anuncia quem acertou.

---

## 9. Todos os comandos

Os comandos funcionam com letra maiúscula ou minúscula.

### Para todos no grupo

| Comando | O que faz |
|---|---|
| `!menu` | Mostra todos os comandos. |
| `!campeonatos` | Campeonatos disponíveis para seguir. |
| `!times` | Times da Série A disponíveis para seguir. |
| `!info flamengo` | Próximos jogos e últimos resultados de um time. |
| `!2x1` (ou `!placar 2x1`, `.2a1`) | Palpite de placar. **Responda à mensagem de INFO PRÉ-JOGO.** |
| `!ranking` | Ranking de palpites do grupo. |
| `!rank-geral` | Ranking entre todos os grupos. |
| `!rank-copa` | Ranking do torneio especial (Copa do Mundo 2026). |
| `!estat` | Estatísticas da última rodada do torneio especial. |
| `.penalti @fulano` | Desafia alguém para um pênalti. O marcado escolhe o canto: 1, 2 ou 3. |
| `!quiz @fulano` | Quiz de 5 perguntas de futebol, um contra um. Quem acertar mais ganha XP. |
| `!forca` | Forca com o grupo todo. Chute com `!forca a` (letra) ou `!forca palavra`. |
| `!xp` | Ranking de XP do grupo. |

Só roda um joguinho por vez em cada grupo.

### Para administradores do grupo

| Comando | O que faz |
|---|---|
| `!add-camp 3` / `!del-camp 3` | Segue ou deixa de seguir um campeonato (até 5 por grupo). |
| `!add-time 5` / `!del-time 5` | Segue ou deixa de seguir um time da Série A. |
| `!registrados` | O que o grupo está seguindo. |
| `!games off` / `!games on` | Desliga ou liga os joguinhos no grupo. |

### Para o dono do bot (o número do `SUPER_ADMIN`)

Funcionam no privado do bot ou em qualquer grupo.

| Comando | O que faz |
|---|---|
| `!todos mensagem` | Envia a mensagem (pode ter foto ou vídeo) a todos os grupos ativos, devagar, para não parecer spam. |
| `!todos-teste mensagem` | Igual, mas só para o grupo de teste (`TEST_GROUP_ID`). |
| `!todos-parar` | Interrompe um `!todos` em andamento. |
| `!grupos` | Lista os grupos em que o bot está. |
| `!sair 4` | Tira o bot do grupo nº 4 da lista do `!grupos`. Pede confirmação; `!sair 4 ok` executa direto. |
| `!sair-inativos` | Sai dos grupos que não seguem nada. |
| `!sockets` | Resumo dos números conectados. |
| `!multibot` | Resolve grupos que têm mais de um número do bot. |
| `!add-ilimitado` · `!remove-ilimitado` · `!listar-ilimitados` | Libera ou volta a aplicar o limite de 5 campeonatos de um grupo (rode dentro do grupo). |

---

## 10. Atualizar, parar e fazer backup

### Atualizar para a versão mais nova

- **PC (baixou o ZIP):** pare o bot (Ctrl + C), baixe o ZIP novo, extraia e copie
  para a pasta nova o arquivo **`.env`** e a pasta **`data`** da instalação antiga.
  Depois rode `npm install` e `npm start`.
- **Servidor:**
  ```bash
  cd ~/futebot
  git pull
  npm install
  pm2 restart futebot
  ```

### Parar / reiniciar no servidor

```bash
pm2 stop futebot       # para
pm2 start futebot      # liga
pm2 restart futebot    # reinicia
pm2 logs futebot       # mostra o que está acontecendo
```

### Backup

Tudo que importa está em **dois lugares**:
- o arquivo **`.env`** (suas configurações);
- a pasta **`data/`**: o banco **`futebot.db`** (grupos, palpites, rankings, XP…)
  e a conexão do WhatsApp (`whatsapp_1.sqlite`).

O bot já faz sozinho **uma cópia do banco por dia** em `data/backup/`
(guarda as 3 últimas: `futebot.1.db` é a mais recente). Mesmo assim, copie o
`.env` e a pasta `data/` para outro lugar (pendrive, nuvem) de vez em quando.

**Para restaurar um backup:** pare o bot, apague `data/futebot.db`,
`data/futebot.db-wal` e `data/futebot.db-shm`, copie `data/backup/futebot.1.db`
para `data/futebot.db` e ligue o bot de novo.

> 🔒 A pasta `data/` contém a **sessão do WhatsApp do bot**. Com ela, alguém
> consegue usar o número do bot. Não compartilhe.

---

## 11. Problemas comuns

**Aparece `ExperimentalWarning: SQLite is an experimental feature`.**
É só um aviso do Node.js sobre o banco SQLite embutido, que o bot usa. Pode ignorar:
não é erro e não afeta nada.

**`'node' não é reconhecido como um comando` / `node: command not found`**
O Node.js não foi instalado ou o terminal estava aberto durante a instalação.
Feche e abra o terminal. Se continuar, reinstale o Node.js (Passo 1).

**O painel mostra "Painel bloqueado".**
Falta a linha `DASHBOARD_SENHA=` preenchida no `.env`. Preencha e reinicie o bot.

**O navegador diz que não consegue abrir `localhost:3050`.**
O bot não está rodando, ou (no servidor) o túnel do [Passo 6](#passo-6--abrir-o-painel-a-partir-do-seu-pc-com-segurança)
não está aberto.

**Aparece "O servidor pediu QR — este store não tem credencial válida".**
O número ainda não foi conectado, ou foi desconectado pelo celular. Gere um novo
QR no painel ([seção 7](#7-conectando-o-número-do-bot-qr-code)).

**O bot não obedece meus comandos de dono.**
1. Confira se `SUPER_ADMIN` tem só números, começando com `55`.
2. Em alguns grupos o WhatsApp esconde seu número e usa um código (LID). Para
   descobrir o seu: mande `!menu` num grupo com o bot e olhe o terminal (ou `pm2 logs`).
   Vai aparecer uma linha como `Comando "!menu" de 123456789012345@lid`. Coloque os
   números em `SUPER_ADMIN_LID=123456789012345` e reinicie.

**Erro ao abrir o Chrome no servidor (`Failed to launch the browser process`).**
Confira se `CHROME_HEADLESS=1` está no `.env` e se as bibliotecas do
[Passo 2 do servidor](#passo-2--instalar-o-nodejs-e-as-bibliotecas-do-chrome) foram instaladas.
Se o placar não carregar mesmo assim, rode o bot com uma "tela virtual":
```bash
apt install -y xvfb
pm2 delete futebot
pm2 start "xvfb-run -a node src/index.js" --name futebot
pm2 save
```
(e volte `CHROME_HEADLESS=0`).

**`!quiz` e `!forca` cancelam sozinhos.**
Falta a `OPENAI_API_KEY` no `.env` (o terminal avisa isso ao ligar).

**O grupo não recebe nada.**
O grupo precisa seguir algum campeonato ou time. Mande `!registrados` no grupo
para ver. Lembre que só chegam gols de jogos **dos campeonatos/times seguidos**.

**O PC reiniciou e o bot parou.**
No PC o bot não liga sozinho. Abra o terminal na pasta e rode `npm start`.
Para ligar automaticamente, use um servidor com pm2 ([seção 5](#5-instalação-num-servidor-linux-vps)).

---

## 12. Como funciona por dentro (para desenvolvedores)

```
                 ┌──────────────── Chrome (Puppeteer) ────────────────┐
                 │ página principal do FlashScore, lida a cada 1s      │
                 │  → placar de todos os jogos ao vivo                 │
                 └──────────────┬──────────────────────────────────────┘
                                │ placar mudou?
                                ▼
 jogos do dia ◄── lista ──── flashscore/placar.js ──► gol / gol anulado / fim de jogo
 (a cada 30min)                 │                              │
                                │                              ▼
                                │                   features/palpites.js
                                │                   (confere palpites, ranking)
                                ▼
                   features/seguir.js: quais grupos seguem esse campeonato/time?
                                │
                                ▼
                    whatsapp/ → envia, com fila e ritmo humano por grupo
```

- **Placar e gols** (`flashscore/placar.js`): um Chrome fica na página principal do
  FlashScore. A cada segundo o bot lê os jogos ao vivo e compara com a leitura
  anterior. Placar que subiu é gol. Placar que caiu e se mantém na leitura
  seguinte é gol anulado. Fim de jogo também é confirmado em duas leituras antes
  de conferir os palpites. Das 03:30 às 07:30 a página descansa.
- **Pré-jogo** (`flashscore/prejogo.js`): a cada 30 min a lista de jogos do dia vai
  para o banco (`hoje`). A cada minuto o bot procura jogos que começam entre 100 e
  120 minutos. Para cada um, abre a página do jogo num segundo Chrome (sem janela),
  extrai árbitro, odds e transmissão e envia aos grupos que seguem o jogo. Se a
  extração falhar, envia uma versão simples, para o bolão não ficar sem a mensagem.
- **Palpites** (`features/palpites.js`): o palpite só vale como resposta à mensagem
  de pré-jogo (é assim que o bot sabe de qual jogo é). Fica um palpite por pessoa
  por jogo, que pode ser trocado até o apito inicial.
- **WhatsApp** (`whatsapp/`): cada número é um "socket" com sessão em
  `data/whatsapp_N.sqlite`, conectado pela biblioteca [zapo-js](https://www.npmjs.com/package/zapo-js).
  Todo envio passa por uma fila com pausas variáveis e "digitando…". Grupo em que o
  envio falha por falta de acesso fica **suspenso** até voltar a responder.
- **Dados** (`core/db.js`): SQLite nativo do Node (`node:sqlite`), num arquivo só,
  `data/futebot.db`. Cada banco do bot (grupos, palpites, rodadas, pênaltis…) é um
  documento JSON numa linha da tabela `documentos`; o código trabalha com o objeto
  em memória (`db.data`) e grava com `await db.write()`. Uma vez por dia o banco
  inteiro é copiado com `VACUUM INTO` para `data/backup/` (3 gerações). Instalações
  antigas com `data/*.json` são importadas sozinhas no primeiro start. A sessão do
  WhatsApp continua em `better-sqlite3`, que é o driver exigido pelo zapo-js.

### Estrutura do projeto

```
src/
├── index.js            Boot: painel, números de WhatsApp, Chrome e o loop do placar
├── env.js              Carregado primeiro: define a pasta do projeto e lê o .env
├── bot/
│   ├── mensagens.js    Recebe toda mensagem e decide o destino; menu do privado
│   ├── grupo.js        Comandos de grupo
│   ├── comandos.js     Nomes dos comandos e normalização do texto digitado
│   └── admin.js        Comandos do dono (!grupos, !sair, ilimitados…)
├── features/
│   ├── palpites.js     Bolão: registro, conferência e rankings
│   ├── seguir.js       Campeonatos/times seguidos por grupo
│   ├── copa.js         Torneio especial (!rank-copa, !estat) — edite COPA_CONFIG para outro torneio
│   └── broadcast.js    Ritmo e deduplicação do !todos
├── flashscore/
│   ├── placar.js       Leitura do placar ao vivo, gols e fim de jogo
│   ├── prejogo.js      Lista do dia e mensagem de INFO PRÉ-JOGO
│   ├── busca-time.js   !info <time>
│   └── estado.js       Cache dos jogos do dia e ligas fixadas
├── jogos/              quiz, forca, pênalti, XP e liga/desliga por grupo
├── whatsapp/           Conexão (lifecycle), adaptador de mensagens, números e grupos
├── dashboard/          Painel web (Express + eventos em tempo real)
├── core/               Bancos de dados, filas de envio, identidade do dono, utilitários
├── dados/futebol.js    Traduções de times, países e campeonatos; bandeiras
└── servicos/gemini.js  Tradução com Google Gemini
data/                   Criada no primeiro start (fora do git)
logs/                   Logs do pm2 (fora do git)
```

Para desenvolver: `npm run dev` reinicia o bot a cada arquivo salvo. Para logs
detalhados da conexão com o WhatsApp, use `ZAPO_DEBUG=1` no `.env`.

---

## 13. Licença

[MIT](LICENSE). Pode usar, modificar e distribuir à vontade.
