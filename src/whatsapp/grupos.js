import { dbGrupos } from '../core/db.js';
import { gracefulShutdown } from '../core/shutdown.js';

// Apresentação ao entrar num grupo. Além de dizer o que o bot faz, aponta o
// PRIMEIRO passo dos admins: sem campeonato/time cadastrado o grupo não recebe
// alerta nenhum, e a versão antiga só mandava "digite !menu" — o grupo ficava
// mudo até alguém achar o !add-camp sozinho.
const WELCOME_MESSAGE =
    `⊷「 🤖 Futebot 」⊷\n\n` +
    `Fala, galera! Cheguei para acompanhar o futebol com vocês aqui no grupo.\n\n` +
    `*O que eu faço:*\n` +
    `⚽ *INFO PRÉ-JOGO* antes da bola rolar, dos campeonatos e times que o grupo seguir\n` +
    `🔔 Gol em tempo real, com placar atualizado\n` +
    `🎯 Bolão de placar: responda o INFO PRÉ-JOGO com *!2x1*, receba o resultado no fim e dispute o *!ranking*\n` +
    `🕹️ Diversão entre partidas: *!quiz*, *!forca* e *.penalti* valem XP\n\n` +
    `*Para começar (administradores):*\n` +
    `1️⃣ *!campeonatos* — veja a lista e cadastre com *!add-camp <número>*\n` +
    `2️⃣ *!times* — siga o time do coração com *!add-time <número>*\n\n` +
    `Sem isso eu fico quieto. Todos os comandos: *!menu*`;
const recentWelcomeSent = new Map();

const extrairGroupId = (groupRef) => {
    if (!groupRef) return null;
    if (typeof groupRef === 'string' && groupRef.includes('@g.us')) return groupRef;
    if (typeof groupRef === 'object') {
        if (typeof groupRef.chatId === 'string' && groupRef.chatId.includes('@g.us')) return groupRef.chatId;
        if (typeof groupRef.id === 'string' && groupRef.id.includes('@g.us')) return groupRef.id;
        if (groupRef.id && typeof groupRef.id._serialized === 'string' && groupRef.id._serialized.includes('@g.us')) {
            return groupRef.id._serialized;
        }
        if (typeof groupRef._serialized === 'string' && groupRef._serialized.includes('@g.us')) return groupRef._serialized;
    }
    return null;
};

const enviarWelcomeMessage = async (client, groupId, origem = 'desconhecida') => {
    if (!groupId) return;

    const agora = Date.now();
    const ultimoEnvio = recentWelcomeSent.get(groupId) || 0;

    // Evita duplicidade quando dois fluxos disparam em sequência (ex.: join por link + onAddedToGroup)
    if (agora - ultimoEnvio < 15000) {
        console.log(`ℹ️ WelcomeMessage já enviada recentemente para ${groupId} (${origem})`);
        return;
    }

    try {
        await client.sendText(groupId, WELCOME_MESSAGE);
        recentWelcomeSent.set(groupId, agora);
        console.log(`✅ WelcomeMessage enviada para ${groupId} (${origem})`);
    } catch (error) {
        console.error(`❌ Erro ao enviar WelcomeMessage para ${groupId} (${origem}): ${error.message}`);
    }
};

let lastGroupListErrorLog = 0;

// Lista vazia MARCADA como falha de listagem. Sem essa marca, "a chamada morreu"
// e "este número não está em nenhum grupo" chegam idênticos a quem consome —
// e foi exatamente isso que fez a reconciliação migrar grupo por engano quando
// o getAllGroups levou 429: a lista vazia do Sock1 passou por "saiu de todos os
// grupos". Array normal: todo `for..of` existente continua funcionando.
const _listaFalhou = () => Object.assign([], { falhou: true });

// ============================================================================
// group.list — UMA fila para o processo inteiro.
//
// O servidor do WhatsApp limita essa chamada, e o bot tem N números (4 hoje,
// e a tendência é crescer). Escalonar "por socket" não escala: cada número
// novo é mais uma combinação para alinhar. Então a regra é global:
//
//  • Só UMA chamada group.list por vez no processo, com um espaçamento mínimo
//    entre duas chamadas reais — não importa de qual socket. Mais sockets só
//    significa fila mais longa, nunca colisão.
//  • Lista com menos de GROUP_LIST_CACHE_MS é reaproveitada sem ir à rede
//    (fallback de 15 min e sync de 30 min pedem a mesma coisa; não precisa
//    perguntar duas vezes). `{ fresco: true }` força a chamada real.
//  • Socket DESCONECTADO (número caiu e aguarda reconexão manual) não entra na
//    fila nem tenta rede: devolve a última lista dele, ou "falhou". Sem isso
//    um número morto seguraria os vivos esperando timeout.
//  • Depois de um 429, o processo inteiro respeita um período de calma antes
//    da próxima chamada real — se o servidor limitou um número, o próximo da
//    fila não vai passar batido.
//  • O 429 só vira erro (painel) quando esgota as tentativas; antes disso é o
//    caminho normal e fica em aviso.
// ============================================================================
const _ehRateLimit = (msg = '') => /\brate-overlimit\b|\(429:/i.test(msg);
const _ESPERAS_RATE_LIMIT = [5000, 15000, 30000];
const GROUP_LIST_ESPACO_MS = 12 * 1000;      // mínimo entre duas chamadas reais (qualquer socket)
const GROUP_LIST_CACHE_MS = 3 * 60 * 1000;   // lista mais nova que isto é reaproveitada

let _groupListFila = Promise.resolve();      // mutex: encadeia as chamadas reais
let _groupListUltimaEm = 0;                  // quando foi a última chamada real
let _groupListCalmaAte = 0;                  // após 429: ninguém chama antes disto

const _dormir = (ms) => new Promise(r => setTimeout(r, ms));
const _socketConectado = (client) => (client?.getSockReadyState?.() ?? 1) === 1;

// Chamada real, já dentro da fila: respeita espaçamento/calma e faz os retries.
const _listarGruposNaFila = async (client) => {
    const sid = client?._socketId ?? 1;
    for (let tentativa = 0; ; tentativa++) {
        // Espera a vez de verdade: distância da última chamada e calma pós-429.
        const proximoEm = Math.max(_groupListUltimaEm + GROUP_LIST_ESPACO_MS, _groupListCalmaAte);
        const espera = proximoEm - Date.now();
        if (espera > 0) await _dormir(espera + Math.floor(Math.random() * 1500));

        // Caiu enquanto esperava na fila: não gasta a chamada.
        if (!_socketConectado(client)) return client?._gruposCache?.lista ?? _listaFalhou();

        _groupListUltimaEm = Date.now();
        let r = await _listarGruposUmaVez(client);
        // Lista vazia de um número que o banco diz ser dono de grupos não é
        // "saiu de tudo": já vimos o queryAllGroups do Sock3 voltar [] com o
        // número respondendo comandos em grupo, e o sync suspendeu 35 grupos.
        if (!r.falhou && r.length === 0 &&
            Object.values(dbGrupos.data.grupos || {}).some(g => (g?.socketId ?? 1) === sid)) {
            console.warn(`⚠️ [Sock${sid}] group.list voltou vazio, mas o banco tem grupos deste número — tratando como falha.`);
            r = _listaFalhou();
        }
        if (!r.falhou) {
            client._gruposCache = { em: Date.now(), lista: r };
            return r;
        }
        if (!r.rateLimit) return r;

        if (tentativa >= _ESPERAS_RATE_LIMIT.length) {
            // Só AQUI é erro de verdade: esgotou as tentativas.
            console.error(`❌ [Sock${sid}] group.list continuou limitado (429) após ${tentativa} novas tentativas — seguindo com o cache/banco.`);
            _groupListCalmaAte = Date.now() + 60 * 1000;
            return client?._gruposCache?.lista ?? r;
        }
        const pausa = _ESPERAS_RATE_LIMIT[tentativa];
        _groupListCalmaAte = Date.now() + pausa;   // vale para TODOS os sockets
        console.warn(`⏳ [Sock${sid}] group.list limitado (429) — nova tentativa em ${Math.round(pausa / 1000)}s (fila global em calma).`);
    }
};

const listarGruposDoCliente = (client, { fresco = false } = {}) => {
    const cache = client?._gruposCache;
    if (!fresco && cache && Date.now() - cache.em < GROUP_LIST_CACHE_MS) return Promise.resolve(cache.lista);
    // Número fora do ar: nem entra na fila. Última lista dele, ou "falhou"
    // (marcada — nunca "zero grupos").
    if (!_socketConectado(client)) return Promise.resolve(cache?.lista ?? _listaFalhou());

    const exec = () => _listarGruposNaFila(client);
    const p = _groupListFila.then(exec, exec);
    _groupListFila = p.then(() => {}, () => {});
    return p;
};

const _listarGruposUmaVez = async (client) => {
    let getAllGroupsFailed = false;
    let rateLimit = false;
    try {
        if (typeof client.getAllGroups === 'function') {
            const groups = await client.getAllGroups();
            if (Array.isArray(groups)) {
                return groups;
            }
        }
    } catch (error) {
        getAllGroupsFailed = true;
        rateLimit = _ehRateLimit(error.message);
        const agora = Date.now();
        // 429 não entra como erro aqui: é esperado com vários números e o
        // chamador (listarGruposDoCliente) tenta de novo — ele é quem loga
        // erro se as tentativas se esgotarem. Os demais motivos seguem como erro.
        if (!rateLimit && agora - lastGroupListErrorLog > 60000) {
            lastGroupListErrorLog = agora;
            console.error(`❌ Erro ao listar grupos via getAllGroups: ${error.message}`);
        }
        // Runtime.callFunctionOn timed out = sessão Chromium morta. Nada mais vai funcionar
        // (sendText/reply ficam pendurados, claimGlobalSlot trava). Shutdown gracioso para
        // o PM2 reiniciar preservando a sessão MD.
        if (error.message && error.message.includes('Runtime.callFunctionOn timed out')) {
            console.error('💀 Sessão do Chromium morta — encerrando para PM2 reiniciar');
            gracefulShutdown('Runtime.callFunctionOn timeout');
            return _listaFalhou();
        }
        // Outros timeouts: lista vazia, mas MARCADA — não é "zero grupos".
        if (error.message && error.message.includes('timed out')) return _listaFalhou();
    }

    if (getAllGroupsFailed) {
        try {
            const chats = await client.getAllChats();
            if (!Array.isArray(chats)) {
                return Object.assign(_listaFalhou(), { rateLimit });
            }
            // getAllChats só conhece os chats vistos NESTA sessão — logo após o
            // boot, quase nada. Serve para semear, mas é parcial: marcada como
            // falha para o sync não suspender o que ficou de fora (e para o
            // retry de 429 continuar valendo).
            return Object.assign(chats.filter(chat => chat && chat.isGroup), { falhou: true, rateLimit });
        } catch (error) {
            const agora = Date.now();
            if (agora - lastGroupListErrorLog > 60000) {
                lastGroupListErrorLog = agora;
                console.error(`❌ Erro ao listar grupos via getAllChats: ${error.message}`);
            }
            return Object.assign(_listaFalhou(), { rateLimit: rateLimit || _ehRateLimit(error.message) });
        }
    }

    // getAllGroups não existe ou devolveu algo que não é array: também é falha,
    // não "zero grupos".
    return _listaFalhou();
};

export { WELCOME_MESSAGE, recentWelcomeSent, extrairGroupId, enviarWelcomeMessage, lastGroupListErrorLog, _listaFalhou, _ehRateLimit, _ESPERAS_RATE_LIMIT, GROUP_LIST_ESPACO_MS, GROUP_LIST_CACHE_MS, _groupListFila, _groupListUltimaEm, _groupListCalmaAte, _dormir, _socketConectado, _listarGruposNaFila, listarGruposDoCliente, _listarGruposUmaVez };
