import { dbGrupos, dbSockets, salvarGrupos } from '../core/db.js';

// VERSÃO DO PROTOCOLO WHATSAPP WEB — movida para zapo/lifecycle.js, que a
// entrega ao WaClient via a opção `version` (resolver invocado a cada
// connect). A recuperação automática do 405 agora é da própria lib
// (recoverFromClientTooOld), então _invalidarWAVersion saiu daqui.

// ============================================================================
// QUAIS sockets WhatsApp existem e quais sobem nesta execução.
//
// A lista de números conhecidos vive em data/sockets.json (o painel acrescenta
// ao parear um número novo). `SOCKETS` no ambiente é um FILTRO opcional sobre
// ela (um id que só exista no env também entra — é o caminho antigo de parear
// pelo terminal com PAREAR=1). Foi assim que o sock2 ficou de molho enquanto o
// número dele estava fora do ar, sem levar o sock3 junto:
//   PowerShell:  $env:SOCKETS='1,3'; npm start
//   CMD:         set SOCKETS=1,3 && npm start
//
// Número fora da lista não pareia, não conta como ativo e não entra na "visão
// completa" que a migração de grupos exige — sem isso a reconciliação ficaria
// travada para sempre esperando um número que não vai voltar. Os grupos dele
// continuam no banco com campeonatos e times intactos: quando o número volta e
// ainda está no grupo, sincronizarGruposComSockets() apaga a suspensão e mantém
// o dono; se ele tiver saído do grupo, migra para quem está lá dentro.
// ============================================================================
const _idsValidos = (lista) => [...new Set(
    (lista || []).map(v => parseInt(String(v).trim(), 10)).filter(n => Number.isInteger(n) && n >= 1)
)].sort((a, b) => a - b);

const _idsDoEnv = process.env.SOCKETS ? _idsValidos(process.env.SOCKETS.split(',')) : null;
const SOCKETS_CONHECIDOS = _idsValidos([1, ...dbSockets.data.ids, ...(_idsDoEnv || [])]);

const SOCKETS_ATIVOS = _idsDoEnv ? [..._idsDoEnv] : [...SOCKETS_CONHECIDOS];
// Sock1 é o número principal (PV, admin e fallback de rota) — sempre sobe.
if (!SOCKETS_ATIVOS.includes(1)) SOCKETS_ATIVOS.unshift(1);
const socketAtivo = (id) => SOCKETS_ATIVOS.includes(id);
const socketsFora = () => SOCKETS_CONHECIDOS.filter(id => !socketAtivo(id));

const SOCKETS_COM_FILA = new Set(_idsValidos(dbSockets.data.fila));
const usaFilaConversas = (id) => SOCKETS_COM_FILA.has(id);

const caminhoSqliteDoSocket = (id) => `./data/whatsapp_${id}.sqlite`;

// Referências de envio rápido (sem typing delay) e dos adaptadores, indexadas
// por socketId — a quantidade de números não é fixa.
const _rawSend = { text: {}, image: {}, video: {} };
const _clients = {};   // socketId -> adapter
// Flags de reconexão e watchdog agora vivem em zapo/lifecycle.js.

// Roteamento: retorna o adapter correto para o JID informado.
// Grupos (@g.us) → socket definido em dbGrupos.data.grupos[jid].socketId (default 1).
// Demais JIDs (PV, admin) → sempre socket 1.
// Fallback: o dono do grupo, depois o principal (1), depois qualquer outro que
// exista — em ordem de id.
const _ordemParaJid = (jid) => {
    const dono = jid && jid.endsWith('@g.us') ? (dbGrupos.data.grupos?.[jid]?.socketId ?? 1) : 1;
    return [dono, 1, ...Object.keys(_clients).map(Number).sort((a, b) => a - b)];
};
const _primeiroDe = (mapa, jid) => {
    for (const id of _ordemParaJid(jid)) if (mapa[id]) return mapa[id];
    return null;
};
const getClientForGroup = (jid) => _primeiroDe(_clients, jid);
const getRawSendForGroup = (jid) => _primeiroDe(_rawSend.text, jid);
const getRawSendImageForGroup = (jid) => _primeiroDe(_rawSend.image, jid);
const getRawSendVideoForGroup = (jid) => _primeiroDe(_rawSend.video, jid);

// Erros de CONEXÃO: o socket daquele número caiu, a mensagem não saiu, mas o
// grupo está intacto. Não é motivo para suspender — e vale esperar o watchdog
// religar e tentar outra vez: perder um alerta de gol por causa de uma queda de
// alguns segundos é o pior desfecho possível.
// Casa a mensagem crua ("client is not connected") e a versão embrulhada pelo
// zapo ("... iq failed (…: websocket is not connected)") — mesma armadilha que
// matou a checagem de erro de acesso logo abaixo.
const ERRO_CONEXAO = /\b(client|websocket|comms) is not connected\b/i;
const ehErroDeConexao = (err) => ERRO_CONEXAO.test(err?.message || err || '');

// Erros de ACESSO: o número não está mais dentro do grupo (saiu, foi removido,
// grupo apagado). Aqui o grupo é suspenso — dados preservados, reativa sozinho
// quando um número do bot voltar a participar.
//
// ⚠️ O zapo EMBRULHA o motivo do servidor: o que chega é
// "group.metadata iq failed (403: forbidden)", não "forbidden" seco como no
// tempo do Baileys. Todo `err.message === 'forbidden'` espalhado pelo arquivo
// parou de casar na migração — a suspensão automática estava morta e o bot
// reencaminhava para os mesmos grupos inalcançáveis em todo alerta, ainda por
// cima avisando o super admin toda vez.
const ERRO_SEM_ACESSO = /\b(forbidden|item-not-found|not-authorized)\b|\((?:401|403|404):/i;
const ehErroSemAcesso = (err) => ERRO_SEM_ACESSO.test(err?.message || err || '');

// Suspende o grupo por erro de acesso num envio — mas só se quem levou o 403
// foi o DONO do grupo. Com o dono ainda não registrado (boot, número recriado)
// a rota cai no sock1, que não está no grupo: o 403 é do número, não do grupo.
// Sem esta trava, um boot em que o Sock3 subia atrasado suspendia a base
// inteira dele em silêncio (pré-jogo e gols sumiam só naquele número).
const suspenderSeSemAcesso = async (groupId, err) => {
    const g = dbGrupos?.data?.grupos?.[groupId];
    if (!g || g.suspenso || !ehErroSemAcesso(err)) return;
    const dono = g.socketId ?? 1;
    if (!_rawSend.text[dono]) {
        console.warn(`⚠️ ${groupId}: acesso negado veio de outro número (Sock${dono} não está no ar) — não suspende`);
        return;
    }
    g.suspenso = true;
    g.suspensoMotivo = `envio pelo Sock${dono}: ${err?.message || err}`;
    await salvarGrupos();
    console.log(`⏸️ Grupo suspenso (${err?.message || err}): ${groupId}`);
};

// Espera o socket que atende ESTE grupo voltar a ficar conectado (até msMax).
// Adapter sem getSockReadyState (versão antiga) conta como conectado.
const aguardarSocketDoGrupo = async (groupId, msMax = 20000) => {
    const inicio = Date.now();
    while (Date.now() - inicio < msMax) {
        await new Promise(r => setTimeout(r, 1000));
        const c = getClientForGroup(groupId);
        if ((c?.getSockReadyState?.() ?? 1) === 1) return true;
    }
    return false;
};

export { _idsValidos, _idsDoEnv, SOCKETS_CONHECIDOS, SOCKETS_ATIVOS, socketAtivo, socketsFora, SOCKETS_COM_FILA, usaFilaConversas, caminhoSqliteDoSocket, _rawSend, _clients, _ordemParaJid, _primeiroDe, getClientForGroup, getRawSendForGroup, getRawSendImageForGroup, getRawSendVideoForGroup, ERRO_CONEXAO, ehErroDeConexao, ERRO_SEM_ACESSO, ehErroSemAcesso, suspenderSeSemAcesso, aguardarSocketDoGrupo };
