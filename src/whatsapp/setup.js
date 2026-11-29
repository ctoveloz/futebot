import { inicializarWhatsApp as _zapoInicializar, zerarSessao as _zapoZerarSessao, encerrarSocket as _zapoEncerrarSocket } from './lifecycle.js';
import { setPhoneNumber, setGroupCount, addCommand, addAlert, updateCommandResponse, declararSockets, setSocketEstado, setSocketQr, setSocketFila, removerSocket as removerSocketDoPainel, getSnapshot as getDashboardSnapshot } from '../dashboard/estado.js';
import QRCode from 'qrcode';
import { _limparInvisiveis } from '../bot/comandos.js';
import { start } from '../bot/mensagens.js';
import { dbGrupos, dbSockets } from '../core/db.js';
import { claimGlobalSlot, obterFilaConversas } from '../core/filas.js';
import { SUPER_ADMIN, _globalLidToJid } from '../core/identidade.js';
import { _isShuttingDown, gracefulShutdown } from '../core/shutdown.js';
import { typingDelay } from '../core/util.js';
import { enviarWelcomeMessage, extrairGroupId, listarGruposDoCliente } from './grupos.js';
import { SOCKETS_ATIVOS, SOCKETS_COM_FILA, SOCKETS_CONHECIDOS, _clients, _rawSend, caminhoSqliteDoSocket, getClientForGroup, socketAtivo, usaFilaConversas } from './sockets.js';

// Quantos sockets realmente subiram no boot (≤ SOCKETS_ATIVOS.length). A migração de
// grupos exige "visão completa"; se comparasse com SOCKETS_ATIVOS.length, um número
// configurado mas que não pareia deixaria a migração desligada para sempre,
// sem nada no log dizendo por quê.
let _socketsEsperados = null;
 const definirSocketsEsperados = (n) => { _socketsEsperados = n; };



// config do open-wa removido — o Zapo persiste credencial em store SQLite.

/////////////////////////////////// PUPPETER /////////////////////////////////////////////

// Função para verificar se o processo está travado - DESABILITADA TEMPORARIAMENTE
function monitorarProcessoTravado() {
    console.log('� Monitor de processo travado DESABILITADO - bot funcionando normalmente');
    
    // Retorna função dummy que não faz nada
    return () => {
        // Log ocasional apenas para mostrar que a função está sendo chamada
        if (Math.random() < 0.001) { // 0.1% de chance de mostrar o log
            console.log('🔄 Função de atividade chamada (monitor desabilitado)');
        }
    };
}

// ─── Adaptador + ciclo de vida — agora em ./zapo/ ────────────────────────────
// O que era ~1.080 linhas aqui (criarClientAdapter, _registrarContatosNoSock,
// _startWatchdog, _perfilConexao, _adotarSock, _obterAuthState,
// _tentarReconectarInterno, inicializarWhatsApp) vive em zapo/adapter.js e
// zapo/lifecycle.js. Este wrapper existe só para preservar a assinatura antiga,
// de modo que o boot e o iniciarSocketOpcional não precisem mudar.

async function inicializarWhatsApp(caminhoSqlite = './data/whatsapp_1.sqlite', socketId = 1, tentativa = 1, maxTentativas = 3, { parear = false } = {}) {
    const adapter = await _zapoInicializar({
        caminhoSqlite,
        socketId,
        sessionId: 'default',
        deps: { limparInvisiveis: _limparInvisiveis, lidToJid: _globalLidToJid },
        // Pareando pelo painel, um QR que ninguém leu NÃO pode derrubar o bot —
        // o número só fica "fora" e o painel oferece gerar outro.
        aoFalharCritico: parear ? undefined : gracefulShutdown,
        estaEncerrando: () => _isShuttingDown,
        tentativa,
        maxTentativas,
        parear,
        aoAuth: (ev) => _aoAuthSocket(socketId, ev),
        aoEstado: (estado, detalhe) => registrarEstadoSocket(socketId, estado, detalhe),
    });
    // iniciarSocketOpcional espera uma EXCEÇÃO para marcar o número como fora;
    // o módulo devolve null. Traduzimos para não mudar o chamador.
    if (!adapter) throw new Error(`[Sock${socketId}] não subiu`);
    return adapter;
}

const atualizarAtividade = monitorarProcessoTravado();

// Reconcilia o socketId registrado de um grupo com o socket que REALMENTE está nele.
// listarGruposDoCliente(client) só retorna grupos em que aquele socket é participante,
// então se chegamos aqui é porque ESTE socket está no grupo. Corrige grupos que foram
// re-adicionados por outro número (ex.: cadastrado no sock2, removido e re-adicionado no
// sock3 — o banco continuava apontando para o sock2 e os envios automáticos falhavam).
// Preserva campeonatos/times: só troca o campo socketId.
const reconciliarSocketDoGrupo = async (groupId, socketId) => {
    const g = dbGrupos.data.grupos[groupId];
    if (!g) return false;
    let mudou = false;
    // Este socket é participante do grupo (foi retornado por listarGruposDoCliente).
    // Logo, qualquer suspensão por "forbidden/item-not-found" (envio pelo socket errado)
    // está obsoleta — o bot ESTÁ no grupo. Reativa, igual ao auto-reativar por mensagem.
    if (g.suspenso) {
        delete g.suspenso;
        mudou = true;
        console.log(`▶️ [Sock${socketId}] Grupo ${g.nome || groupId} reativado (estava suspenso, mas o bot está nele)`);
    }
    if ((g.socketId ?? 1) !== socketId) {
        const anterior = g.socketId ?? 1;
        g.socketId = socketId;
        mudou = true;
        console.log(`🔁 [Sock${socketId}] Grupo ${g.nome || groupId} migrou de socket ${anterior} → ${socketId} (re-adicionado por outro número)`);
    }
    if (mudou) await dbGrupos.write();
    return mudou;
};

// Reconciliação CENTRAL (uma única passagem com os 3 sockets já conectados) +
// detecção de grupos com mais de um número do bot.
//
// Cruza as listas de participação dos sockets. Para cada grupo:
//   • Se o socket dono (socketId do banco) AINDA está no grupo → mantém (não migra).
//     Isso evita o ping-pong: grupos não trocam de dono a cada boot só porque outro
//     número também está dentro.
//   • Só migra quando o socket dono NÃO está mais no grupo (o número antigo saiu) —
//     aí passa para um socket que realmente está lá. Acontece uma vez e estabiliza.
//   • Se qualquer socket está no grupo, remove suspensão obsoleta.
//   • Grupos vistos por mais de um socket = mais de um número do bot → alerta.
//
// Só faz a parte de MIGRAÇÃO quando os 3 sockets estão conectados; senão um grupo
// pareceria "órfão" apenas porque o socket dono está offline.
//
// EXCEÇÃO MULTI-BOT: o grupo de avisos (GRUPO_AVISOS_NOME no .env) pode ter
// todos os números ao mesmo tempo sem que o bot remova nenhum. Casa pelo NOME,
// sem diferenciar maiúsculas.
const GRUPO_AVISOS_NOME = (process.env.GRUPO_AVISOS_NOME || 'FuteBOT avisos').trim().toLowerCase();
const ehGrupoMultibotExcecao = (groupId, nome) => (nome || '').trim().toLowerCase() === GRUPO_AVISOS_NOME;

// Grupos que continuam apontando para um socket DESATIVADO **depois** da
// reconciliação: nenhum número ativo está dentro deles, então não há para onde
// migrar — o bot saiu do grupo junto com o número que ficou de fora. Lista pelo
// nome porque a única saída é re-adicionar um número ativo em cada um.
// Só roda no boot: repetir a cada 30 min viraria spam no PV do admin.
const relatarGruposOrfaos = async () => {
    const orfaos = Object.entries(dbGrupos.data.grupos)
        .filter(([, g]) => !socketAtivo(g?.socketId ?? 1));
    if (orfaos.length === 0) {
        console.log('✅ [Sync] Nenhum grupo preso a socket desativado.');
        return;
    }

    const linhas = orfaos.map(([gid, g]) => `• ${g.nome || gid} (sock ${g.socketId})`);
    console.warn(`🚨 [Sync] ${orfaos.length} grupo(s) órfãos — nenhum número ativo está dentro:\n${linhas.join('\n')}`);

    try {
        const notificador = getClientForGroup(null);
        if (!notificador) return;
        await notificador.sendText(SUPER_ADMIN,
            `🚨 *${orfaos.length} grupo(s) sem número ativo*\n` +
            `Ficaram com um número que não subiu e nenhum número ativo está ` +
            `dentro deles. Para voltar a atender, adicione um número ativo ` +
            `(${SOCKETS_ATIVOS.join(', ')}) em cada um — o bot reconhece sozinho ` +
            `na próxima reconciliação:\n\n` +
            linhas.slice(0, 20).join('\n') +
            (orfaos.length > 20 ? `\n_...e mais ${orfaos.length - 20}_` : ''));
    } catch (e) {
        console.error(`❌ [Sync] Não consegui avisar o super admin sobre os órfãos: ${e.message}`);
    }
};

const sincronizarGruposComSockets = async (motivo = '') => {
    // Só entra na conta o socket REALMENTE conectado. Um adapter que existe mas
    // perdeu a sessão devolve lista de grupos vazia — contá-lo como presente
    // fazia a migração decidir em cima de um retrato incompleto (e nunca migrava
    // os grupos dele, que ficavam presos a um número morto).
    const clientes = Object.entries(_clients)
        .map(([id, client]) => ({ id: Number(id), client }))
        .sort((a, b) => a.id - b.id)
        .filter(c => c.client && (c.client.getSockReadyState?.() ?? 1) === 1);

    const prefixo = motivo ? ` (${motivo})` : '';

    // groupId -> { sockets: Set<number>, nome: string }
    const mapa = new Map();
    // ⚠️ Listagem que FALHOU não é "este número saiu de todos os grupos". Quando
    // o group.list leva 429, listarGruposDoCliente devolve vazio; sem esta trava
    // a reconciliação lê isso como "o dono sumiu" e migra a base inteira para
    // quem por acaso conseguiu listar. Já aconteceu: um 429 no Sock1 mandou um
    // grupo para o Sock2 sozinho. Uma falha em QUALQUER socket cancela toda
    // decisão desta passagem — só a reativação de suspensos continua, porque
    // essa depende de ver o grupo, nunca de não ver.
    let listagemCompleta = true;
    for (const { id, client } of clientes) {
        let grupos = [];
        try {
            grupos = await listarGruposDoCliente(client);
        } catch (e) {
            console.error(`❌ [Sync] Erro ao listar grupos do Sock${id}: ${e.message}`);
            listagemCompleta = false;
            continue;
        }
        if (grupos.falhou) {
            console.warn(`⚠️ [Sync] Sock${id} não conseguiu listar os grupos — migração adiada nesta passagem.`);
            listagemCompleta = false;
            continue;
        }
        for (const chat of grupos) {
            const groupId = extrairGroupId(chat?.id || chat?.chatId || chat);
            if (!groupId) continue;
            const nome = chat?.name || chat?.subject || chat?.formattedTitle
                || dbGrupos.data.grupos[groupId]?.nome || groupId;
            if (!mapa.has(groupId)) mapa.set(groupId, { sockets: new Set(), nome });
            const reg = mapa.get(groupId);
            reg.sockets.add(id);
            if (nome && nome !== groupId) reg.nome = nome; // prefere um nome legível
        }
    }

    // "Visão completa" = todos os sockets ATIVOS conectados E todos com listagem
    // boa. Número fora de SOCKETS_ATIVOS nunca entra nessa conta — senão a
    // migração ficaria desligada para sempre esperando um número que não volta.
    const todosConectados =
        clientes.length >= (_socketsEsperados ?? SOCKETS_ATIVOS.length) && listagemCompleta;

    // ── Reconciliação (migração só quando o dono saiu) + reativação ──────────────
    let ajustados = 0;
    for (const [groupId, v] of mapa) {
        const g = dbGrupos.data.grupos[groupId];
        if (!g) continue;
        let mudou = false;

        // Algum número do bot está no grupo → não pode estar suspenso.
        if (g.suspenso) {
            delete g.suspenso;
            mudou = true;
            console.log(`▶️ [Sync] Grupo ${v.nome} reativado (bot presente, suspensão obsoleta)`);
        }

        // Migra apenas se o socket dono não é mais membro (e temos visão completa).
        const atual = g.socketId ?? 1;
        if (todosConectados && !v.sockets.has(atual)) {
            const novo = [...v.sockets].sort()[0]; // menor id entre os membros
            g.socketId = novo;
            mudou = true;
            console.log(`🔁 [Sync] Grupo ${v.nome} migrou de socket ${atual} → ${novo} (número antigo saiu do grupo)`);
        }

        if (mudou) ajustados++;
    }

    // ── Grupo no banco em que NENHUM número está mais ─────────────────────────
    // Só com visão completa (todos conectados e todas as listagens boas): aí
    // "não apareceu em lista nenhuma" significa mesmo que o bot saiu / foi
    // removido. Suspende, em vez de deixar o registro como ativo: o dashboard
    // contava esses grupos como atendidos (47 no painel × 17 de verdade), e
    // todo broadcast tentava enviar para eles até levar um 403. Cadastro
    // preservado — se readicionarem o número, a reativação acima desfaz.
    let suspensosAgora = 0;
    if (todosConectados) {
        for (const [groupId, g] of Object.entries(dbGrupos.data.grupos)) {
            if (g.suspenso || mapa.has(groupId)) continue;
            g.suspenso = true;
            g.saiuEm = g.saiuEm || new Date().toISOString();
            g.suspensoMotivo = 'bot não está no grupo (sync)';
            suspensosAgora++;
            console.log(`⏸️ [Sync] Grupo ${g.nome || groupId} suspenso: nenhum número do bot está nele.`);
        }
    }

    if (ajustados + suspensosAgora > 0) await dbGrupos.write();
    if (ajustados > 0) console.log(`🔧 [Sync]${prefixo} ${ajustados} grupo(s) ajustado(s) (migração/reativação).`);
    if (suspensosAgora > 0) {
        console.log(`⏸️ [Sync]${prefixo} ${suspensosAgora} grupo(s) suspenso(s): o bot não está mais neles.`);
        atualizarContagemGruposNoPainel();
    }

    // ── Detecção de grupos com mais de um número do bot ──────────────────────────
    // Grupos na lista de exceção (ex.: grupo de testes "only me") são ignorados aqui:
    // podem manter os 3 números sem alerta nem remoção.
    const multiplos = [...mapa.entries()].filter(([gid, v]) => {
        if (v.sockets.size <= 1) return false;
        if (ehGrupoMultibotExcecao(gid, v.nome)) {
            console.log(`🛡️ [MultiBot]${prefixo} "${v.nome}" isento (grupo de teste) — mantém sock ${[...v.sockets].sort().join(', ')}`);
            return false;
        }
        return true;
    });
    if (multiplos.length === 0) {
        console.log(`✅ [MultiBot]${prefixo} Nenhum grupo com mais de 1 número do bot.`);
        return [];
    }

    console.log(`⚠️ [MultiBot]${prefixo} ${multiplos.length} grupo(s) com MAIS DE UM número do bot (o correto é 1):`);

    // ── Resolução automática ─────────────────────────────────────────────────────
    // Mantém o número com MENOS grupos cadastrados (balanceamento de carga); os demais
    // saem do grupo. Ajusta o socketId para quem ficou e avisa no grupo + super admin.
    // Só resolve com os 3 sockets conectados (visão completa) — senão poderíamos remover
    // o número errado por uma lista de grupos incompleta.
    const clientePorId = _clients;

    // Carga atual: quantos grupos cada socket tem cadastrados (socketId no banco)
    const contagem = {};
    for (const gid in dbGrupos.data.grupos) {
        const sid = dbGrupos.data.grupos[gid].socketId ?? 1;
        contagem[sid] = (contagem[sid] || 0) + 1;
    }

    const resolvidos = [];
    const linhasAdmin = [];
    for (const [groupId, v] of multiplos) {
        const membros = [...v.sockets].sort((a, b) => a - b);

        if (!todosConectados) {
            // Sem visão completa: apenas alerta, não remove ninguém.
            console.log(`   ⚠️ "${v.nome}" — sock ${membros.join(', ')} (resolução adiada: nem todos os sockets conectados)`);
            linhasAdmin.push(`⚠️ *${v.nome}*\n   números: sock ${membros.join(', ')}\n   _(resolução adiada — nem todos os números online)_`);
            continue;
        }

        // Escolhe o número que FICA: menos grupos cadastrados (empate → menor id)
        let keep = membros[0];
        for (const s of membros) {
            if ((contagem[s] || 0) < (contagem[keep] || 0)) keep = s;
        }
        const leavers = membros.filter(s => s !== keep);
        const atual = dbGrupos.data.grupos[groupId]?.socketId ?? keep;

        // Avisa no grupo (pelo número que permanece)
        try {
            const keeper = clientePorId[keep];
            if (keeper) {
                await keeper.sendText(groupId,
                    `⚠️ *Múltiplos bots detectados neste grupo!*\n` +
                    `Para não enviar mensagens repetidas, vou manter apenas 1 número aqui. ✅`
                );
            }
        } catch (e) {
            console.error(`❌ [MultiBot] Erro ao avisar no grupo ${v.nome}: ${e.message}`);
        }

        // Remove os números extras
        for (const s of leavers) {
            try {
                const leaver = clientePorId[s];
                if (leaver && typeof leaver.leaveGroup === 'function') {
                    await leaver.leaveGroup(groupId);
                    console.log(`👋 [MultiBot] Sock${s} saiu de "${v.nome}" — mantido sock${keep} (cadastrados: ${JSON.stringify(membros.map(m => `${m}:${contagem[m] || 0}`))})`);
                }
            } catch (e) {
                console.error(`❌ [MultiBot] Erro ao sair (sock${s}) de "${v.nome}": ${e.message}`);
            }
        }

        // Ajusta o dono no banco e atualiza a contagem para os próximos grupos
        if (dbGrupos.data.grupos[groupId]) {
            dbGrupos.data.grupos[groupId].socketId = keep;
            delete dbGrupos.data.grupos[groupId].suspenso;
        }
        if (atual !== keep) {
            contagem[atual] = Math.max(0, (contagem[atual] || 0) - 1);
            contagem[keep] = (contagem[keep] || 0) + 1;
        }

        resolvidos.push({ groupId, nome: v.nome, manteve: keep, saiu: leavers });
        linhasAdmin.push(`✅ *${v.nome}*\n   mantido: sock ${keep} | saiu: sock ${leavers.join(', ')}`);
    }
    await dbGrupos.write();

    // Avisa o super admin com o resumo das ações
    try {
        const notificador = getClientForGroup(null);
        if (notificador) {
            const cabecalho = todosConectados
                ? `🤖 *Múltiplos bots detectados em ${multiplos.length} grupo(s)* — resolvido (mantido o número com menos grupos):`
                : `🚨 *${multiplos.length} grupo(s) com mais de 1 número do bot* (resolução adiada — nem todos os números online):`;
            await notificador.sendText(SUPER_ADMIN, `${cabecalho}\n\n${linhasAdmin.join('\n\n')}`);
        }
    } catch (e) {
        console.error(`❌ [MultiBot] Erro ao notificar super admin: ${e.message}`);
    }

    return resolvidos;
};

// Setup por cliente: patches, handlers de grupo, fallback de detecção
const setupCliente = async (client, socketId) => {
    client._socketId = socketId;
    // Re-pareamento pelo painel: o adapter antigo deste número morre aqui.
    // Seus timers continuariam rodando contra um cliente desconectado.
    const anterior = _clients[socketId];
    if (anterior && anterior !== client) {
        clearInterval(anterior._timerFallbackGrupos);
    }
    _clients[socketId] = client;

    const pendingCommands = new Map();
    const _origReply = client.reply.bind(client);
    const _origSendText = client.sendText.bind(client);
    const _origSendImage = client.sendImage.bind(client);
    const _origSendVideo = client.sendVideo.bind(client);

    // SOCKET COM FILA (data/sockets.json → fila): uma conversa por
    // vez. `naFila` embrulha o envio inteiro (typing + pausa + envio) num item
    // da fila de conversas, então a vez só é liberada quando a mensagem
    // realmente saiu — enquanto o bot "digita" para o chat A, nenhum envio
    // começa para o chat B. Os demais executam direto.
    // A decisão é tomada a cada envio, não no setup: o painel liga/desliga a
    // fila de um número em runtime.
    const naFila = (chatId, fn) => usaFilaConversas(socketId)
        ? obterFilaConversas(socketId).enfileirar(chatId, fn)
        : fn();

    // Envios crus (sem typing/pausa) usados pelos alertas automáticos de
    // gol/fim/pré-jogo e pelo !todos. Com fila, também passam por ela.
    const _rawText = (chatId, ...args) => naFila(chatId, () => _origSendText(chatId, ...args));
    const _rawImage = (chatId, ...args) => naFila(chatId, () => _origSendImage(chatId, ...args));
    const _rawVideo = (chatId, ...args) => naFila(chatId, () => _origSendVideo(chatId, ...args));

    _rawSend.text[socketId] = _rawText;
    _rawSend.image[socketId] = _rawImage;
    _rawSend.video[socketId] = _rawVideo;

    client.reply = async (chatId, content, quotedMsgId) => {
        if (chatId && chatId.endsWith('@g.us')) {
            const pending = pendingCommands.get(chatId);
            if (pending) {
                addCommand(chatId, pending.groupName, pending.command, socketId);
                pendingCommands.delete(chatId);
            }
            updateCommandResponse(chatId, content);
        }
        return naFila(chatId, async () => {
            try { await client.simulateTyping(chatId, true); } catch {}
            await claimGlobalSlot();
            await typingDelay(typeof content === 'string' ? content : '');
            try { await client.simulateTyping(chatId, false); } catch {}
            return _origReply(chatId, content, quotedMsgId);
        });
    };

    client.sendText = async (chatId, content, ...args) => {
        return naFila(chatId, async () => {
            try { await client.simulateTyping(chatId, true); } catch {}
            await claimGlobalSlot();
            await typingDelay(typeof content === 'string' ? content : '');
            try { await client.simulateTyping(chatId, false); } catch {}
            return _origSendText(chatId, content, ...args);
        });
    };

    // Mídia enviada direto pelo client (fora dos raw*) — com fila respeita a
    // mesma vez de conversa, para não furar a fila com imagem/vídeo. Sem fila,
    // naFila é passagem direta.
    client.sendImage = (chatId, ...args) => naFila(chatId, () => _origSendImage(chatId, ...args));
    client.sendVideo = (chatId, ...args) => naFila(chatId, () => _origSendVideo(chatId, ...args));

    client._pendingCommands = pendingCommands;

    client.onIncomingCall(async (call) => {
        console.log(`📞 [Sock${socketId}] Chamada recebida`);
        await call.reject();
    });

    const gruposConhecidos = new Set();
    let fallbackEmExecucao = false;

    client.onAddedToGroup(async (chat) => {
        try {
            const groupId = extrairGroupId(chat);
            if (!groupId) return;
            gruposConhecidos.add(groupId);
            if (!dbGrupos.data.grupos[groupId]) {
                const nome = chat?.name || chat?.subject || chat?.formattedTitle || undefined;
                dbGrupos.data.grupos[groupId] = { nome, campeonatos: [], socketId };
                await dbGrupos.write();
                atualizarContagemGruposNoPainel();
            } else {
                // Grupo já existe: garante que o socketId aponte para o número que
                // acabou de ser adicionado (conserta re-adições por outro socket).
                await reconciliarSocketDoGrupo(groupId, socketId);
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
            await enviarWelcomeMessage(client, groupId, `onAddedToGroup-sock${socketId}`);
        } catch (error) {
            console.error(`❌ Erro no onAddedToGroup (Sock${socketId}):`, error.message);
        }
    });

    try {
        // Semeia PRIMEIRO pelo banco: listarGruposDoCliente devolve [] quando o
        // socket ainda não subiu ou o getAllGroups falha, e um Set vazio faz o
        // fallback tratar a base inteira como grupo novo. O banco é a memória
        // que sobrevive a restart — a listagem só acrescenta o que for recente.
        for (const groupId of Object.keys(dbGrupos.data.grupos || {})) {
            gruposConhecidos.add(groupId);
        }

        const chatsIniciais = await listarGruposDoCliente(client);
        if (chatsIniciais.falhou) {
            console.warn(`⚠️ [Sock${socketId}] A listagem de grupos FALHOU no boot (não é "zero grupos") — seguindo com os ${gruposConhecidos.size} do banco.`);
        } else if (!chatsIniciais.length) {
            console.warn(`⚠️ [Sock${socketId}] Listagem OK, porém vazia: este número não está em nenhum grupo.`);
        }
        chatsIniciais.forEach(chat => {
            const groupId = extrairGroupId(chat?.id || chat?.chatId || chat);
            if (groupId) gruposConhecidos.add(groupId);
        });
        // A reconciliação de socketId NÃO é feita aqui (por socket) para evitar
        // ping-pong entre números — é feita de forma central em
        // sincronizarGruposComSockets(), após os 3 sockets estarem conectados.
        console.log(`📋 [Sock${socketId}] Grupos conhecidos no boot: ${gruposConhecidos.size}`);
    } catch (error) {
        console.error(`❌ [Sock${socketId}] Erro ao carregar grupos:`, error.message);
    }

    // Cada socket entra na cadência de 15 min com um deslocamento próprio
    // (Sock1 +0, Sock2 +3min, Sock3 +6min...). Sem isso os N timers nasciam
    // juntos no boot e disparavam group.list juntos para sempre — e ainda
    // alinhados com o sync de 30 min. O deslocamento de 3 min também evita
    // que os ciclos de 15 e 30 min caiam no mesmo minuto para todos.
    const _passoFallbackGrupos = async () => {
        if (fallbackEmExecucao) return;
        fallbackEmExecucao = true;
        try {
            const gruposAtuais = await listarGruposDoCliente(client);
            for (const chat of gruposAtuais) {
                const groupId = extrairGroupId(chat?.id || chat?.chatId || chat);
                if (!groupId) continue;
                if (gruposConhecidos.has(groupId)) continue;
                gruposConhecidos.add(groupId);

                // ⚠️ QUEM DECIDE SE O GRUPO É NOVO É O BANCO, NÃO O Set.
                // `gruposConhecidos` só existe em memória e é semeado no boot por
                // listarGruposDoCliente(), que devolve [] quando o socket ainda
                // não está pronto ou o getAllGroups falha. Quando isso acontece,
                // TODO grupo antigo cai aqui como "novo" — e a versão anterior
                // mandava boas-vindas para a base inteira, num grupo que o bot
                // atende há meses. O dbGrupos sobrevive a restart e a falha de
                // listagem; é ele que sabe se já conhecemos este grupo.
                const jaCadastrado = !!dbGrupos.data.grupos[groupId];

                if (!jaCadastrado) {
                    const nome = chat?.name || chat?.subject || chat?.formattedTitle || undefined;
                    dbGrupos.data.grupos[groupId] = { nome, campeonatos: [], socketId };
                    await dbGrupos.write();
                } else if (!dbGrupos.data.grupos[groupId].socketId) {
                    dbGrupos.data.grupos[groupId].socketId = socketId;
                    await dbGrupos.write();
                }

                if (!jaCadastrado) {
                    console.log(`🆕 [Sock${socketId}] Novo grupo detectado por fallback: ${groupId}`);
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    await enviarWelcomeMessage(client, groupId, `fallbackNovoGrupo-sock${socketId}`);
                } else {
                    // Não é novidade: o Set é que estava incompleto. Sem boas-vindas.
                    console.log(`↩️ [Sock${socketId}] Grupo já cadastrado reapareceu no fallback (sem boas-vindas): ${groupId}`);
                }
            }
        } catch (error) {
            console.error(`❌ [Sock${socketId}] Erro no fallback:`, error.message);
        } finally {
            fallbackEmExecucao = false;
        }
    };
    const _offsetFallbackMs = ((Number(socketId) || 1) - 1) * 3 * 60 * 1000;
    setTimeout(() => {
        // Socket trocado/removido durante a espera: não cria timer órfão.
        if (_clients[socketId] && _clients[socketId] !== client) return;
        _passoFallbackGrupos();
        client._timerFallbackGrupos = setInterval(_passoFallbackGrupos, 15 * 60 * 1000);
    }, _offsetFallbackMs);

    // Registra handlers de mensagem (onMessage + compareTeamsAndLog)
    start(client, null, atualizarAtividade);
    console.log(`✅ [Sock${socketId}] Setup concluído`);
};

// ============================================================================
// ESTADO DOS NÚMEROS — painel + aviso no grupo "only me"
// ----------------------------------------------------------------------------
// O lifecycle chama registrarEstadoSocket a cada transição (conectando →
// conectado → reconectando → fora...). Aqui a transição vira (a) estado no
// painel e (b) mensagem no grupo "only me" — enviada por OUTRO número que
// esteja de pé, porque o que caiu obviamente não consegue avisar nada.
// ============================================================================
const _estadoSockets = {}; // socketId -> { estado, detalhe, desde }
const _grupoOnlyMe = () => {
    for (const [gid, g] of Object.entries(dbGrupos.data.grupos || {})) {
        if (ehGrupoMultibotExcecao(gid, g?.nome)) return gid;
    }
    return null;
};

const _rotuloSocket = (id) => {
    const n = getDashboardSnapshot().phoneNumbers?.[id];
    const temNumero = n && n !== '—' && n !== 'Conectando...';
    return `Número ${id}${temNumero ? ` (${n})` : ''}`;
};

// Envio cru (sem typing, sem fila) pelo primeiro número conectado que não seja
// `exceto`. O "only me" é multi-bot de propósito: todos os números estão nele.
const avisarOnlyMe = async (texto, { exceto = null } = {}) => {
    const gid = _grupoOnlyMe();
    if (!gid) {
        console.warn(`⚠️ [Avisos] Grupo "${GRUPO_AVISOS_NOME}" não encontrado — aviso só no log:\n${texto}`);
        return false;
    }
    const ids = Object.keys(_clients).map(Number).sort((a, b) => a - b).filter(id => id !== exceto);
    for (const id of ids) {
        const c = _clients[id];
        if (!c || (c.getSockReadyState?.() ?? 1) !== 1) continue;
        try {
            await (_rawSend.text[id] || c.sendText.bind(c))(gid, texto);
            return true;
        } catch (e) {
            console.warn(`⚠️ [OnlyMe] Sock${id} não conseguiu avisar: ${e.message}`);
        }
    }
    console.warn(`⚠️ [OnlyMe] Nenhum número de pé para avisar:\n${texto}`);
    return false;
};

const registrarEstadoSocket = (socketId, estado, detalhe = '') => {
    const antes = _estadoSockets[socketId]?.estado;
    _estadoSockets[socketId] = { estado, detalhe, desde: Date.now() };
    setSocketEstado(socketId, estado, detalhe);
    if (antes === estado) return; // reconectando → reconectando não vira spam

    const rotulo = _rotuloSocket(socketId);
    const aviso = (t) => { addAlert('conexao', t.replace(/\*/g, '')); avisarOnlyMe(t, { exceto: socketId }).catch(() => {}); };

    if (estado === 'reconectando' && antes === 'conectado') {
        aviso(`⚠️ *${rotulo} caiu*\n${detalhe}\nTentando reconectar...`);
    } else if (estado === 'conectado' && antes === 'reconectando') {
        aviso(`✅ *${rotulo} voltou*${detalhe ? ` (${detalhe})` : ''}`);
    } else if (estado === 'conectado' && antes === 'aguardando_qr') {
        aviso(`✅ *${rotulo} pareado e conectado*`);
    } else if (estado === 'fora') {
        aviso(
            `🛑 *${rotulo} está FORA*\n${detalhe}\n\n` +
            `Para religar: painel → 📱 Números → *Gerar QR* (http://localhost:${process.env.DASHBOARD_PORT || 3050})`);
    }
};

// Eventos de pareamento vindos do lifecycle. O QR vira imagem para o painel.
const _aoAuthSocket = async (socketId, ev) => {
    try {
        if (ev.tipo === 'qr') {
            const url = await QRCode.toDataURL(ev.qr, { margin: 2, width: 360 });
            setSocketQr(socketId, url, ev.ttlMs);
        } else if (ev.tipo === 'precisa_parear') {
            registrarEstadoSocket(socketId, 'fora', 'sem credencial — clique em "Gerar QR" no painel');
        } else if (ev.tipo === 'pareado') {
            setSocketEstado(socketId, 'conectando', `pareado como ${ev.meJid ?? '?'} — finalizando`);
        }
    } catch (e) {
        console.error(`❌ [Sock${socketId}] QR para o painel falhou: ${e.message}`);
    }
};

// ── Painel: parear (número novo ou re-parear um existente) ───────────────────
const _pareamentoEmCurso = new Set();

const parearSocketPeloPainel = async (socketId) => {
    if (!Number.isInteger(socketId) || socketId < 1) throw new Error('id de socket inválido');
    if (_pareamentoEmCurso.has(socketId)) throw new Error(`o número ${socketId} já está pareando`);
    _pareamentoEmCurso.add(socketId);
    const novo = !SOCKETS_CONHECIDOS.includes(socketId);
    try {
        if (novo) {
            // Número recém-vinculado entra na fila (uma conversa por vez) —
            // decidido ANTES do setupCliente, que é quem consulta a fila.
            SOCKETS_COM_FILA.add(socketId);
            declararSockets([socketId], { fila: [...SOCKETS_COM_FILA] });
        }
        const caminho = caminhoSqliteDoSocket(socketId);
        // Zera a sessão antiga (guarda cópia) e derruba o cliente vivo, se houver.
        await _zapoZerarSessao(caminho, socketId);
        // O adapter antigo sai de circulação AGORA: enquanto o QR não é lido o
        // roteamento cai no fallback (sock1) em vez de tentar um cliente morto.
        const antigo = _clients[socketId];
        if (antigo) {
            clearInterval(antigo._timerFallbackGrupos);
            delete _clients[socketId];
            for (const k of Object.keys(_rawSend)) delete _rawSend[k][socketId];
        }
        setSocketEstado(socketId, 'conectando', 'pedindo QR ao WhatsApp...');

        const adapter = await inicializarWhatsApp(caminho, socketId, 1, 1, { parear: true });
        await setupCliente(adapter, socketId);
        try {
            const hostNumber = await adapter.getHostNumber();
            if (hostNumber) setPhoneNumber(`+${hostNumber}`, socketId);
        } catch (_e) {}

        if (novo) {
            SOCKETS_CONHECIDOS.push(socketId);
            SOCKETS_CONHECIDOS.sort((a, b) => a - b);
            dbSockets.data.ids = [...SOCKETS_CONHECIDOS];
            dbSockets.data.fila = [...SOCKETS_COM_FILA].sort((a, b) => a - b);
            await dbSockets.write();
            if (process.env.SOCKETS) {
                console.warn(`⚠️ SOCKETS=${process.env.SOCKETS} está fixado no ambiente — inclua o ${socketId} lá, senão ele não sobe no próximo restart.`);
            }
        }
        if (!SOCKETS_ATIVOS.includes(socketId)) {
            SOCKETS_ATIVOS.push(socketId);
            SOCKETS_ATIVOS.sort((a, b) => a - b);
            _socketsEsperados = (_socketsEsperados ?? 0) + 1;
        }
        console.log(`✅ [Sock${socketId}] ${novo ? 'Número novo' : 'Número re-pareado'} pelo painel — ativo.`);
        return { socketId, novo };
    } catch (e) {
        registrarEstadoSocket(socketId, 'fora', e.message);
        throw e;
    } finally {
        _pareamentoEmCurso.delete(socketId);
    }
};

const adicionarSocketPeloPainel = () =>
    parearSocketPeloPainel(Math.max(...SOCKETS_CONHECIDOS, ...Object.keys(_clients).map(Number)) + 1);

// Contagem de grupos por número no painel (recalculada a cada chamada — barato).
// Conta só grupos ATENDIDOS (não suspensos). Suspenso = o bot saiu ou foi
// removido; contar esses fazia o painel dizer "47 grupos" num número que
// estava em 17 — e o !grupos, que consulta o WhatsApp, mostrar outro número.
const atualizarContagemGruposNoPainel = () => {
    const porSocket = {};
    let total = 0;
    for (const g of Object.values(dbGrupos.data.grupos || {})) {
        if (g?.suspenso) continue;
        const sid = g?.socketId ?? 1;
        porSocket[sid] = (porSocket[sid] || 0) + 1;
        total++;
    }
    setGroupCount(total, porSocket);
};

// ── Painel: remover um número ────────────────────────────────────────────────
// Tira do ar e do data/sockets.json; a credencial fica no disco (voltar o id
// ao JSON reergue sem QR). Os grupos dele viram órfãos até a reconciliação
// migrar para um número que esteja dentro — mesmo caminho do SOCKETS=... do env.
const removerSocketPeloPainel = async (socketId) => {
    if (socketId === 1) throw new Error('o número 1 é o principal — não pode ser removido');
    if (_pareamentoEmCurso.has(socketId)) throw new Error(`o número ${socketId} está pareando — espere terminar`);
    if (!SOCKETS_CONHECIDOS.includes(socketId) && !_clients[socketId]) throw new Error(`número ${socketId} não existe`);

    await _zapoEncerrarSocket(socketId);
    const antigo = _clients[socketId];
    if (antigo) {
        clearInterval(antigo._timerFallbackGrupos);
        delete _clients[socketId];
        for (const k of Object.keys(_rawSend)) delete _rawSend[k][socketId];
    }
    const idx = SOCKETS_ATIVOS.indexOf(socketId);
    if (idx >= 0) {
        SOCKETS_ATIVOS.splice(idx, 1);
        if (_socketsEsperados != null) _socketsEsperados = Math.max(1, _socketsEsperados - 1);
    }
    const idxC = SOCKETS_CONHECIDOS.indexOf(socketId);
    if (idxC >= 0) SOCKETS_CONHECIDOS.splice(idxC, 1);
    SOCKETS_COM_FILA.delete(socketId);
    dbSockets.data.ids = [...SOCKETS_CONHECIDOS];
    dbSockets.data.fila = [...SOCKETS_COM_FILA].sort((a, b) => a - b);
    await dbSockets.write();

    delete _estadoSockets[socketId];
    removerSocketDoPainel(socketId);
    const orfaos = Object.values(dbGrupos.data.grupos || {}).filter(g => (g?.socketId ?? 1) === socketId).length;
    console.log(`🗑️ [Sock${socketId}] Removido pelo painel${orfaos ? ` — ${orfaos} grupo(s) ficam para a reconciliação migrar` : ''}.`);
    if (orfaos) {
        sincronizarGruposComSockets(`remoção do número ${socketId}`).catch(e =>
            console.error('❌ [Sync] Erro na sincronização pós-remoção:', e.message));
    }
    return { socketId, orfaos };
};

// ── Painel: fila de conversas liga/desliga ───────────────────────────────────
const definirFilaPeloPainel = async (socketId, ligada) => {
    if (!SOCKETS_CONHECIDOS.includes(socketId)) throw new Error(`número ${socketId} não existe`);
    if (ligada) SOCKETS_COM_FILA.add(socketId); else SOCKETS_COM_FILA.delete(socketId);
    dbSockets.data.fila = [...SOCKETS_COM_FILA].sort((a, b) => a - b);
    await dbSockets.write();
    setSocketFila(socketId, ligada);
    console.log(`🧵 [Sock${socketId}] Fila de conversas ${ligada ? 'LIGADA' : 'desligada'} pelo painel.`);
    return { socketId, fila: ligada };
};

export { _socketsEsperados, definirSocketsEsperados, monitorarProcessoTravado, inicializarWhatsApp, atualizarAtividade, reconciliarSocketDoGrupo, GRUPO_AVISOS_NOME, ehGrupoMultibotExcecao, relatarGruposOrfaos, sincronizarGruposComSockets, setupCliente, _estadoSockets, _grupoOnlyMe, _rotuloSocket, avisarOnlyMe, registrarEstadoSocket, _aoAuthSocket, _pareamentoEmCurso, parearSocketPeloPainel, adicionarSocketPeloPainel, atualizarContagemGruposNoPainel, removerSocketPeloPainel, definirFilaPeloPainel };
