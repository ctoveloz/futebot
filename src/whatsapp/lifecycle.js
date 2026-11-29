// ============================================================================
// lifecycle.js — criação, reconexão e watchdog do WaClient
// ----------------------------------------------------------------------------
// Substitui, do bot: _obterAuthState, _adotarSock, _encerrarSock,
// _perfilConexao, getWAVersion, _tentarReconectarInterno, _startWatchdog e
// inicializarWhatsApp.
//
// Os três comportamentos duramente conquistados na versão Baileys estão
// preservados de propósito — cada um custou uma queda em produção:
//
//   1. UM cliente vivo por número. Dois sockets na mesma credencial é o que
//      gera 440 → disputa → 401 definitivo.
//   2. Backoff longo e progressivo em bloqueio de servidor, SEM derrubar o
//      processo: toda tentativa nova reinicia a contagem do bloqueio, e o
//      restart do PM2 só voltaria a martelar a porta.
//   3. Número secundário que não conecta não derruba os que funcionam.
//
// E um requisito NOVO, descoberto na fase 2: o Zapo apaga as credenciais do
// store quando o servidor manda 401. O Baileys não fazia isso — é por causa
// disso que a tolerância a 401 seguidos existia. Ver `logoutStoreClear`.
// ============================================================================

import { copyFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createStore, WaClient } from 'zapo-js';
import { createSqliteStore } from '@zapo-js/store-sqlite';
import { wamPlugin } from '@zapo-js/wam';
import { criarClientAdapter, semearLidsDoStore } from './adapter.js';
import { dbg, etapa, loggerDaLib } from './debug.js';

// ── Versão do WhatsApp ───────────────────────────────────────────────────────
// `fetchLatestBaileysVersion()` não resolvia: lia um número cravado no master
// da lib, que ficava parado entre releases e vencia junto. A fonte primária é a
// lista do wppconnect, atualizada a cada build novo.
// Ordem: env (escape hatch sem deploy) → wppconnect → pino testado.
const _WA_VERSION_FALLBACK = '2.3000.1044006379';
const _WA_VERSION_URL =
    'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json';

let _versaoCache = null;

export async function getWAVersion() {
    if (_versaoCache) return _versaoCache;

    if (process.env.WA_VERSION) {
        _versaoCache = process.env.WA_VERSION;
        console.log(`📌 Versão WA fixada por WA_VERSION: ${_versaoCache}`);
        return _versaoCache;
    }
    try {
        // Timeout curto: se o GitHub estiver fora, o pino serve — não travar o boot.
        const r = await fetch(_WA_VERSION_URL, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const v = String((await r.json()).currentVersion).match(/^(\d+\.\d+\.\d+)/)?.[1];
        if (!v) throw new Error('currentVersion ilegível');
        console.log(`🔖 Versão WA em uso: ${v} (descoberta automática)`);
        _versaoCache = v;
        return v;
    } catch (e) {
        console.warn(`⚠️ Não deu para descobrir a versão do WA (${e.message}) — usando pino ${_WA_VERSION_FALLBACK}`);
        _versaoCache = _WA_VERSION_FALLBACK;
        return _WA_VERSION_FALLBACK;
    }
}

// Chamado ao levar 405: a próxima tentativa precisa perguntar de novo em vez de
// reusar a versão que acabou de ser recusada. Com recoverFromClientTooOld a lib
// já faz isso por dentro; mantemos para o caminho manual.
export const invalidarWAVersion = () => { _versaoCache = null; };

// ── Stores: um por número, criado UMA vez ────────────────────────────────────
// Equivale ao _obterAuthState. A regra de escritor único do Zapo é o mesmo
// problema que o Baileys tinha com dois useMultiFileAuthState na mesma pasta:
// dois escritores gravando por cima um do outro = 401 no próximo handshake.
// Guardamos a instância, não uma promessa, porque createStore é síncrono.
const _stores = new Map();

export function obterStore(caminhoSqlite) {
    if (!_stores.has(caminhoSqlite)) {
        dbg('store', 'criando store', { caminho: caminhoSqlite });
        _stores.set(caminhoSqlite, createStore({
            backends: { sqlite: createSqliteStore({ path: caminhoSqlite, driver: 'auto' }) },
            providers: {
                auth: 'sqlite', signal: 'sqlite', preKey: 'sqlite', session: 'sqlite',
                identity: 'sqlite', senderKey: 'sqlite', appState: 'sqlite',
                privacyToken: 'sqlite',
                // contacts guarda o par { jid, lid } — é o mapa LID↔número.
                contacts: 'sqlite',
                messages: 'none', threads: 'none',
            },
            cacheProviders: { deviceList: 'sqlite', groupMetadata: 'sqlite' },
        }));
    } else {
        dbg('store', 'reusando store existente', { caminho: caminhoSqlite });
    }
    return _stores.get(caminhoSqlite);
}

// ── Um cliente vivo por número ───────────────────────────────────────────────
const _clienteAtivo = {};

async function _encerrarCliente(c, motivo) {
    if (!c) return;
    // Tirar os listeners ANTES do disconnect: o evento de close disparado pelo
    // próprio disconnect cairia no reconectador e recriaria justamente o
    // cliente que queremos matar.
    try { c.removeAllListeners?.('connection'); } catch { /* ok */ }
    try { c.removeAllListeners?.('message'); } catch { /* ok */ }
    try { c.removeAllListeners?.('stanza_error'); } catch { /* ok */ }
    try { c.removeAllListeners?.('stream_failure'); } catch { /* ok */ }
    try { await c.disconnect(); } catch { /* já morto */ }
    if (motivo) console.log(`   ↳ cliente anterior encerrado (${motivo})`);
}

async function _adotarCliente(socketId, novo) {
    const antigo = _clienteAtivo[socketId];
    if (antigo && antigo !== novo) await _encerrarCliente(antigo, 'substituído por reconexão');
    _clienteAtivo[socketId] = novo;
}

// ── Classificação de desconexão ──────────────────────────────────────────────
// O Zapo devolve razões nomeadas em vez dos códigos numéricos do Baileys.
const DESLOGADO   = 'failure_not_authorized';      // era 401
const SUBSTITUIDA = 'stream_error_replaced';       // era 440
const MUITO_ANTIGO = 'failure_client_too_old';     // era 405
const INDISPONIVEL = 'failure_service_unavailable';// era 503
const BANIDO      = 'failure_banned';              // 406
const TRAVADO     = 'failure_locked';              // 403
const UA_INVALIDO = 'failure_bad_user_agent';      // 409

// ⚠️ O 402 ("banido temporariamente") só existe como CÓDIGO na tabela do Zapo
// (guides/errors#code-reference) — não há string de razão correspondente. Todo
// o roteamento daqui olhava só `e.reason`, então um 402 caía no ramo genérico e
// era reconectado em segundos: exatamente o padrão que transforma banimento
// temporário em 406 definitivo. Por isso `codigo` anda junto da razão agora.
const COD_BANIDO_TEMP = 402;

// Espera e tenta de novo. Toda tentativa nova reinicia a contagem do bloqueio,
// então a espera é longa e progressiva — e nesses casos NÃO derrubamos o
// processo.
const _BLOQUEIO = new Set([MUITO_ANTIGO, INDISPONIVEL]);
const _ehBloqueio = (razao, codigo) => _BLOQUEIO.has(razao) || codigo === COD_BANIDO_TEMP;

// Parar de vez. A doc manda "Parar" no 403/406 e "corrigir o fingerprint" no
// 409 — retentar não só não resolve como queima a conta. Mesmo assim NÃO
// chamamos aoFalharCritico: derrubar o processo faz o PM2 reerguer e voltar a
// martelar a porta, que é o oposto do remédio.
const _PERMANENTE = new Set([BANIDO, TRAVADO, UA_INVALIDO]);
const _ehPermanente = (razao) => _PERMANENTE.has(razao);

const _MOTIVO_PERMANENTE = {
    [BANIDO]:      'a conta foi BANIDA pelo WhatsApp (406).',
    [TRAVADO]:     'a conta está bloqueada/locked (403).',
    [UA_INVALIDO]: 'o servidor recusou o fingerprint do dispositivo (409) — revise deviceBrowser/deviceOs* em _novoCliente.',
};

function _avisarPermanente(socketId, razao, codigo) {
    console.error(
        `🛑 [Sock${socketId}] ${_MOTIVO_PERMANENTE[razao] ?? `falha fatal (${razao}).`}\n` +
        `   razao=${razao} codigo=${codigo ?? '?'}\n` +
        `   NÃO vou reconectar: cada tentativa nova só confirma o padrão para o servidor.\n` +
        `   Este número fica fora até intervenção manual. O processo segue vivo de propósito —\n` +
        `   um restart do PM2 aqui voltaria a bater na porta.`
    );
}

const _BACKOFF = [60000, 300000, 900000, 1800000, 3600000]; // 1, 5, 15, 30, 60 min
const _espera = (t) => _BACKOFF[Math.min(t - 1, _BACKOFF.length - 1)];

// Sem o Sock1 o bot não tem função; os demais são capacidade extra.
const _opcional = (socketId) => socketId !== 1;

const _deslogadosSeguidos = {};
const _MAX_DESLOGADOS = 3;

// ⚠️ Zerar o contador logo no 'open' o tornaria inútil: o 401 chega DEPOIS do
// handshake, então toda tentativa zeraria antes de falhar e o ciclo
// conecta → 401 → reconecta nunca atingiria o limite. Só zeramos quando a
// conexão se sustenta — que é o que "conectou de verdade" significa aqui.
const _ESTAVEL_MS = 60000;
const _timersEstabilidade = {};

function _agendarZerarDeslogados(socketId, adapter) {
    clearTimeout(_timersEstabilidade[socketId]);
    _timersEstabilidade[socketId] = setTimeout(() => {
        if (adapter.getSockReadyState?.() === 1) _deslogadosSeguidos[socketId] = 0;
    }, _ESTAVEL_MS);
    _timersEstabilidade[socketId].unref?.();
}

// ── Throttle: o aviso que vem ANTES do banimento ─────────────────────────────
// `stanza_error` é como o Zapo reporta uma requisição limitada pelo servidor sem
// derrubar a conexão (guides/errors#error-stanzas). Era o único canal em que o
// WhatsApp avisa que está achando o tráfego demais — e ninguém escutava, então
// um throttle em curso não aparecia em lugar nenhum do log.
const _throttles = {};
const _JANELA_THROTTLE_MS = 600000;   // 10 min
const _ALERTA_THROTTLE = 5;           // nesta janela, já é padrão e não ruído

function _ligarDiagnostico(client, socketId) {
    client.on('stanza_error', (e) => {
        const agora = Date.now();
        const j = (_throttles[socketId] ||= { desde: agora, n: 0 });
        if (agora - j.desde > _JANELA_THROTTLE_MS) { j.desde = agora; j.n = 0; }
        j.n++;

        console.warn(`⚠️ [Sock${socketId}] stanza recusada (code=${e.code}): ${e.text ?? '(sem texto)'}`);
        if (j.n === _ALERTA_THROTTLE) {
            console.error(
                `🐌 [Sock${socketId}] ${j.n} stanzas recusadas em menos de 10 min.\n` +
                `   Isso é o servidor limitando este número. Reduza o ritmo de envio\n` +
                `   (fan-out para grupos) ANTES que vire 402/406.`
            );
        }
    });

    client.on('stream_failure', (e) => {
        console.warn(
            `⚠️ [Sock${socketId}] stream failure: razao=${e.failureReason} codigo=${e.failureCode} ` +
            `msg=${e.failureMessage ?? '-'}`
        );
    });
}

// ── Construção do cliente ────────────────────────────────────────────────────
async function _novoCliente(store, sessionId, socketId = 1) {
    dbg('cliente', 'construindo WaClient', { sessionId, socketId });
    const client = new WaClient({
        store,
        sessionId,

        // Telemetria WAM (guides/wam): emite as batches `w:stats` que uma aba
        // real do WA Web manda depois do login. Não serve para observabilidade
        // nossa — é paridade de wire: sem ela a sessão headless se destaca de
        // uma aba real justamente por não emitir analytics nenhum.
        //
        // `syntheticUi` fica no padrão (ligado) de propósito: este bot LÊ e
        // RESPONDE mensagens em grupo, então "chat opens" combinam com o que
        // ele de fato faz. Um bot que só dispara `send` sem nunca abrir chat é
        // que deveria passar `syntheticUi: false`.
        //
        // Os gates channels/communities/business continuam `false` (padrão):
        // emitir evento de uma surface que a conta não tem é um tell pior do
        // que não emitir nada.
        plugins: [wamPlugin()],

        // Substitui o _perfilConexao. O par que Browsers.macOS('Chrome')
        // produzia no Baileys, agora declarativo.
        // ⚠️ O User-Agent que o _perfilConexao injetava via options.headers NÃO
        // tem equivalente aqui: WaAuthSocketOptions não expõe headers do
        // upgrade WebSocket. O DeviceProps abaixo é o que de fato importa no
        // pareamento; o header era cosmético na perna do ws.
        deviceBrowser: 'chrome',
        deviceOsDisplayName: 'Mac OS',
        deviceOsVersion: '14.4.1',

        version: getWAVersion,
        // Faz nativamente o que o _invalidarWAVersion fazia: no 405 busca a
        // versão atual, troca e retenta.
        recoverFromClientTooOld: true,

        // Cobre o caminho do logout explícito (client.logout()). NÃO cobre o
        // 401 do servidor — ver _snapshot() abaixo para o porquê.
        logoutStoreClear: { auth: false, appState: false, deviceList: false },

        markOnlineOnConnect: false,
        history: { enabled: false },   // o bot tem banco próprio em ./banco/
        keepAliveIntervalMs: 30000,
    },
    // Silencioso por padrão — equivalente ao pino({ level: 'silent' }) que o
    // Baileys recebia. Com ZAPO_LIB_LOG=debug o log interno da lib liga, que é
    // o que mostra handshake, stanzas e Signal quando algo dá errado.
    await loggerDaLib());

    _ligarDiagnostico(client, socketId);
    return client;
}

// Espera o 'open', ou rejeita com a razão da queda.
function _aguardarConexao(client, ms, rotulo) {
    return new Promise((resolve, reject) => {
        let pronto = false;
        const t = setTimeout(() => {
            if (pronto) return;
            pronto = true;
            client.off('connection', ao);
            reject(new Error(`Timeout ${rotulo}`));
        }, ms);

        // Listener nomeado e removido ao final: se ficasse pendurado,
        // continuaria correndo junto com o listener definitivo em toda queda
        // futura deste cliente.
        const ao = (e) => {
            dbg('conexao', `evento connection: ${e.status}`,
                { reason: e.reason, code: e.code, isLogout: e.isLogout, isNewLogin: e.isNewLogin });
            if (pronto) return;
            if (e.status === 'open') {
                pronto = true; clearTimeout(t); client.off('connection', ao); resolve();
            } else if (e.status === 'close') {
                pronto = true; clearTimeout(t); client.off('connection', ao);
                const err = new Error(`Conexão fechada (${e.reason})`);
                err.razao = e.reason;
                // O 402 não tem string de razão — sem carregar o código junto,
                // um banimento temporário chega aqui indistinguível de uma
                // queda qualquer.
                err.codigo = e.code;
                err.isLogout = e.isLogout;
                reject(err);
            }
        };
        client.on('connection', ao);
    });
}

// ── Snapshot do store: a defesa contra o 401 que apaga a credencial ──────────
// ⚠️ `logoutStoreClear` NÃO protege aqui, e isso é do código da lib, não
// suposição: em client/events/incoming.js, LOGOUT_FAILURE_REASONS = {401, 403,
// 406} leva a applyFailureAction(), que chama clearStoredCredentials()
// DIRETAMENTE — sem passar por clearStoredState(), que é o único lugar onde
// logoutStoreClear é consultado. Resultado comprovado na fase 2:
// auth_credentials 1 → 0 depois de um único 401 do servidor.
//
// O Baileys não fazia isso: a pasta sobrevivia ao 401 e a retentativa podia dar
// certo — que é exatamente por que _MAX_LOGGEDOUT_SEGUIDOS = 3 existia. Para
// manter esse comportamento, tiramos um snapshot antes de conectar e
// restauramos se o 401 vier. É um arquivo só: custa milissegundos.
const _sufixoSnapshot = '.snapshot';

// ⚠️ O store roda em WAL: existem `-wal` e `-shm` ao lado do arquivo, e um
// `cp` do .sqlite sozinho captura um estado ANTERIOR aos commits ainda no WAL —
// snapshot silenciosamente incompleto, que é pior que não ter nenhum. Usamos o
// backup online do SQLite, que produz um arquivo único e consistente.
async function _salvarSnapshot(caminho, socketId) {
    // Primeiro pareamento: o arquivo ainda não existe e não há o que proteger.
    // Sem esta guarda o boot abriria com um aviso alarmante e inútil.
    if (!existsSync(caminho)) {
        dbg('snapshot', 'store ainda não existe — nada a snapshotar (1º pareamento)');
        return false;
    }
    const fim = etapa('snapshot', 'salvando', { caminho });
    try {
        const { default: Database } = await import('better-sqlite3');
        const db = new Database(caminho, { readonly: true });
        try { await db.backup(caminho + _sufixoSnapshot); }
        finally { db.close(); }
        fim({ ok: true });
        return true;
    } catch (e) {
        console.warn(`⚠️ [Sock${socketId}] Não consegui snapshotar ${caminho} (${e.message}) — um 401 seria irrecuperável.`);
        return false;
    }
}

// Restaurar exige que NINGUÉM tenha o arquivo aberto: no Windows um handle vivo
// impede a sobrescrita. Por isso o store é destruído e esquecido antes.
// Os -wal/-shm remanescentes também vão embora: um WAL órfão do arquivo antigo
// seria reaplicado por cima do restaurado, desfazendo a restauração.
async function _restaurarSnapshot(caminho, socketId) {
    dbg('snapshot', 'restaurando', { caminho, socketId });
    await _esquecerStore(caminho);
    for (const sufixo of ['-wal', '-shm']) {
        await rm(caminho + sufixo, { force: true }).catch(() => {});
    }
    const ok = await copyFile(caminho + _sufixoSnapshot, caminho).then(() => true).catch(() => false);
    console.log(ok
        ? `♻️  [Sock${socketId}] Credencial restaurada do snapshot.`
        : `⚠️ [Sock${socketId}] Falha ao restaurar o snapshot de ${caminho}.`);
    return ok;
}

// Guarda uma cópia datada para investigação posterior (não é o snapshot de
// trabalho — esta ninguém sobrescreve).
async function _guardarCopia(caminho, socketId, motivo) {
    const carimbo = new Date().toISOString().replace(/[:.]/g, '-');
    const destino = `${caminho}.${motivo}-${carimbo}`;
    const ok = await copyFile(caminho + _sufixoSnapshot, destino).catch(() =>
        copyFile(caminho, destino)).then(() => true).catch(() => false);
    console.log(ok
        ? `📦 [Sock${socketId}] Cópia de segurança em ${destino}`
        : `⚠️ [Sock${socketId}] Não consegui copiar ${caminho}`);
    return ok;
}

// Fecha e esquece o store de um caminho — o espelho do _esquecerAuthState.
async function _esquecerStore(caminho) {
    const s = _stores.get(caminho);
    if (s) { try { await s.destroy?.(); } catch { /* já solto */ } }
    _stores.delete(caminho);
}

// ============================================================================
// Inicialização
// ============================================================================
export async function inicializarWhatsApp(opts) {
    const {
        caminhoSqlite,
        socketId = 1,
        sessionId = 'default',
        deps,                      // { limparInvisiveis, lidToJid }
        aoFalharCritico,           // gracefulShutdown do bot
        tentativa = 1,
        maxTentativas = 3,
        // Pareamento liberado por quem chama (painel) — além do PAREAR=1 do env.
        parear = false,
        // aoAuth({ tipo: 'qr'|'codigo'|'pareado'|'precisa_parear', ... }) — o
        // painel usa para desenhar o QR. aoEstado(estado, detalhe) — ver
        // _estado() abaixo; é o que alimenta o painel e o aviso no grupo.
        aoAuth,
        aoEstado,
    } = opts;

    const estado = (e, detalhe) => { try { aoEstado?.(e, detalhe); } catch { /* painel não derruba o bot */ } };
    // Todo caminho que desiste devolve null — e avisa o porquê antes.
    const fora = (motivo) => { estado('fora', motivo); return null; };

    console.log(`🔄 [Sock${socketId}] Tentativa ${tentativa}/${maxTentativas} de inicialização...`);
    estado('conectando', `tentativa ${tentativa}/${maxTentativas}`);

    // Snapshot ANTES de qualquer tráfego: se o servidor mandar 401, a lib apaga
    // a credencial e esta cópia é a única forma de tentar login de novo.
    await _salvarSnapshot(caminhoSqlite, socketId);

    const store = obterStore(caminhoSqlite);

    // Semeia o mapa LID→número a partir da tabela de contatos ANTES de conectar.
    // É o que substitui o lidMapping persistido do Baileys; sem isso o mapa
    // começa vazio a cada restart e o ranking conta @lid e número como duas
    // pessoas até o grupo ser consultado de novo.
    const fimSeed = etapa('lid', 'semeando mapa LID do store');
    const semeados = await semearLidsDoStore(caminhoSqlite, sessionId, deps.lidToJid);
    fimSeed({ pares: semeados, totalNoMapa: deps.lidToJid.size });
    if (semeados) console.log(`🔗 [Sock${socketId}] ${semeados} pares LID→número recuperados do store`);

    const client = await _novoCliente(store, sessionId, socketId);

    // Mata o cliente anterior AGORA, antes de qualquer tráfego do novo: dois
    // clientes vivos na mesma credencial é o que gera o 440 → 401.
    await _adotarCliente(socketId, client);
    dbg('cliente', 'adotado como ativo', { socketId });

    // ── Pareamento ───────────────────────────────────────────────────────────
    // O QR só é desenhado com PAREAR=1. Sem a trava, um store vazio (fase 1 não
    // executada) faz o bot pedir vínculo NOVO em vez de avisar que falta migrar
    // — e um segundo dispositivo no mesmo número disputa com a sessão antiga,
    // que é o caminho conhecido para 440 → 401.
    const podeParear = parear || process.env.PAREAR === '1';
    let precisaParear = false;
    let qrsDesenhados = 0;

    client.on('auth_qr', async ({ qr, ttlMs }) => {
        precisaParear = true;
        if (!podeParear) {
            console.error(
                `📱 [Sock${socketId}] O servidor pediu QR — este store não tem credencial válida.
` +
                `   Para parear de verdade (vincula um dispositivo NOVO): PAREAR=1 no ambiente\n` +
                `   ou "Gerar QR" no painel (http://localhost:${process.env.DASHBOARD_PORT || 3050}).`
            );
            aoAuth?.({ tipo: 'precisa_parear' });
            return;
        }
        // O painel recebe TODOS os QRs (cada um vale ~20s; o antigo morre junto).
        aoAuth?.({ tipo: 'qr', qr, ttlMs });
        estado('aguardando_qr', `QR ${qrsDesenhados + 1}`);
        // O QR é reemitido a cada ~20s enquanto ninguém parear. Desenhar todos
        // entope o log do PM2 a ponto de esconder os erros que interessam.
        qrsDesenhados++;
        if (qrsDesenhados <= 2) {
            console.log(`📱 [Sock${socketId}] Escaneie o QR Code abaixo com o WhatsApp (ou pelo painel):`);
            const { default: qrcode } = await import('qrcode-terminal');
            qrcode.generate(qr, { small: true });
        } else if (qrsDesenhados % 10 === 0) {
            console.log(`📱 [Sock${socketId}] QR renovado ${qrsDesenhados}x — ninguém pareou ainda.`);
        }
    });

    client.on('auth_pairing_code', ({ code }) => {
        console.log(`📱 [Sock${socketId}] Código de pareamento: ${code}`);
        aoAuth?.({ tipo: 'codigo', code });
    });

    client.on('auth_paired', ({ credentials }) => {
        console.log(`✅ [Sock${socketId}] Pareado como ${credentials?.meJid ?? '?'}`);
        // Sessão nova: o histórico de 401 da credencial antiga não vale mais.
        _deslogadosSeguidos[socketId] = 0;
        aoAuth?.({ tipo: 'pareado', meJid: credentials?.meJid ?? null });
    });

    client.on('auth_pairing_required', () => { precisaParear = true; });

    try {
        // Pareando pelo painel a pessoa ainda vai pegar o celular: 4 min em vez de 2.
        const timeoutMs = podeParear ? 240000 : 120000;
        const fimConn = etapa('conexao', 'connect() + handshake', { socketId, timeout: `${timeoutMs / 1000}s` });
        const conexao = _aguardarConexao(client, timeoutMs, `de autenticação (${timeoutMs / 60000} min)`);
        await client.connect();
        await conexao;
        fimConn({ ok: true });
    } catch (err) {
        await _encerrarCliente(client, `tentativa ${tentativa} falhou`);

        const razao = err.razao;
        const codigo = err.codigo;
        dbg('conexao', 'falha na inicialização', {
            socketId, razao: razao ?? '(sem razao)', codigo: codigo ?? '(sem codigo)',
            isLogout: err.isLogout, msg: err.message,
            permanente: _ehPermanente(razao), bloqueio: _ehBloqueio(razao, codigo),
            substituida: razao === SUBSTITUIDA, deslogado: razao === DESLOGADO,
        });

        // ── 403 / 406 / 409: parar. Retentar aqui é o que fecha o cerco ──────
        if (_ehPermanente(razao)) {
            _avisarPermanente(socketId, razao, codigo);
            await _guardarCopia(caminhoSqlite, socketId, razao);
            return fora(_MOTIVO_PERMANENTE[razao] ?? `falha fatal (${razao})`);
        }

        // ── Bloqueio de servidor: esperar, nunca martelar ────────────────────
        if (_ehBloqueio(razao, codigo)) {
            const ms = _espera(tentativa);
            const rotulo = codigo === COD_BANIDO_TEMP ? `banimento temporário (402)` : razao;
            console.error(
                `🚫 [Sock${socketId}] Servidor recusando (${rotulo}). Não é credencial corrompida —\n` +
                `   é bloqueio temporário. Aguardando ${Math.round(ms / 60000)} min antes de tentar de novo.\n` +
                `   Apagar o store PIORA: registro novo é limitado mais duro que login.`
            );
            invalidarWAVersion();
            estado('reconectando', `bloqueio (${rotulo}) — nova tentativa em ${Math.round(ms / 60000)} min`);
            await new Promise((r) => setTimeout(r, ms));
            return inicializarWhatsApp({ ...opts, tentativa: tentativa + 1 });
        }

        // ── 440: outra conexão assumiu o aparelho ────────────────────────────
        if (razao === SUBSTITUIDA) {
            console.error(
                `🚫 [Sock${socketId}] Conexão substituída — outro cliente assumiu este número.\n` +
                `   Não vou reconectar: insistir é o que vira logout definitivo.\n` +
                `   Confira se há um segundo processo usando ${caminhoSqlite} (pm2 list).`
            );
            return fora('conexão substituída por outro cliente (440)');
        }

        // ── 401 ──────────────────────────────────────────────────────────────
        if (razao === DESLOGADO || err.isLogout) {
            await _guardarCopia(caminhoSqlite, socketId, 'loggedout');
            _deslogadosSeguidos[socketId] = (_deslogadosSeguidos[socketId] || 0) + 1;

            if (_deslogadosSeguidos[socketId] > _MAX_DESLOGADOS) {
                console.error(
                    `🛑 [Sock${socketId}] ${_deslogadosSeguidos[socketId]} desconexões 401 seguidas — parando.\n` +
                    `   O número está sendo deslogado pelo servidor logo após conectar.\n` +
                    `   A credencial deste store não vale mais: cada tentativa restaurou o\n` +
                    `   snapshot e levou outro 401. Como o store nunca fica vazio, o servidor\n` +
                    `   NUNCA chega a pedir QR — é por isso que nenhum aparece no log.\n` +
                    `   Se este número foi resetado/religado, o caminho é re-parear:\n` +
                    `     1) pare o bot\n` +
                    `     2) apague ${caminhoSqlite} e os arquivos -wal, -shm e .snapshot\n` +
                    `     3) suba com PAREAR=1 e escaneie o QR\n` +
                    `   Cópias para investigação em ${caminhoSqlite}.loggedout-*`
                );
                if (!_opcional(socketId)) aoFalharCritico?.('loggedOut');
                return fora('deslogado pelo servidor (401) várias vezes — precisa de QR novo');
            }

            // A lib já apagou a credencial neste ponto. Restaurar o snapshot é
            // o que permite tentar LOGIN de novo em vez de cair em pareamento —
            // o equivalente ao que o Baileys dava de graça por não apagar nada.
            if (tentativa < maxTentativas) {
                const voltou = await _restaurarSnapshot(caminhoSqlite, socketId);
                if (voltou) {
                    console.log(`🔁 [Sock${socketId}] 401 — tentando login de novo com a credencial restaurada.`);
                    return inicializarWhatsApp({ ...opts, tentativa: tentativa + 1 });
                }
                console.error(
                    `🛑 [Sock${socketId}] Sem snapshot para restaurar — só re-pareamento resolve.\n` +
                    `   Apague ${caminhoSqlite} (com -wal, -shm e .snapshot) e suba com PAREAR=1.`);
            }
            if (_opcional(socketId)) {
                console.error(`💥 [Sock${socketId}] Número fica fora até o próximo restart; bot segue.`);
            } else {
                aoFalharCritico?.('loggedOut');
            }
            return fora('deslogado pelo servidor (401) — precisa de QR novo');
        }

        // ── Qualquer outra falha ─────────────────────────────────────────────
        console.warn(`⚠️ [Sock${socketId}] Tentativa ${tentativa}/${maxTentativas} falhou: ${err.message}`);
        if (tentativa < maxTentativas && !precisaParear) {
            return inicializarWhatsApp({ ...opts, tentativa: tentativa + 1 });
        }
        if (_opcional(socketId)) {
            console.error(`💥 [Sock${socketId}] Não subiu — este número fica fora, os demais seguem.`);
        } else {
            aoFalharCritico?.('inicializacao-falhou');
        }
        return fora(precisaParear
            ? (podeParear ? 'ninguém leu o QR a tempo — gere outro' : 'sem credencial — precisa de QR')
            : `não conectou: ${err.message}`);
    }

    console.log(`✅ [Sock${socketId}] WhatsApp conectado!`);
    estado('conectado');

    // Snapshot pós-conexão: num pareamento novo a credencial só passa a existir
    // agora, e sem esta cópia o primeiro 401 seria irrecuperável — o servidor
    // apaga a credencial e não haveria de onde restaurar.
    await _salvarSnapshot(caminhoSqlite, socketId);

    dbg('adapter', 'criando adapter', { socketId });
    const adapter = criarClientAdapter(client, { ...deps, sessionId, caminhoSqlite, store });
    adapter._socketId = socketId;
    _agendarZerarDeslogados(socketId, adapter);

    _ligarReconexao(adapter, { ...opts, store });
    iniciarWatchdog(adapter, { ...opts, store });

    return adapter;
}

// ============================================================================
// Reconexão
// ============================================================================
const _reconectando = {};
const _aguardandoBloqueio = {};
// Incrementa a cada zerarSessao(): um reconectar() ainda dormindo no backoff
// descobre na volta que a sessão que ele tentava reerguer já não existe.
const _geracao = {};

// Estado para o painel / aviso no grupo. Nunca deixa uma exceção do ouvinte
// interferir no ciclo de reconexão.
const _estado = (opts, e, detalhe) => { try { opts.aoEstado?.(e, detalhe); } catch { /* ok */ } };

function _ligarReconexao(adapter, opts) {
    const { socketId = 1 } = opts;
    const client = _clienteAtivo[socketId];
    if (!client) return;

    client.on('connection', (e) => {
        if (e.status !== 'close') return;
        if (opts.estaEncerrando?.()) return;
        if (_reconectando[socketId]) return;

        if (e.reason === SUBSTITUIDA) {
            console.error(
                `🚫 [Sock${socketId}] Conexão substituída — outro cliente assumiu este número.\n` +
                `   Não vou reconectar; insistir vira logout definitivo.`
            );
            _estado(opts, 'fora', 'conexão substituída por outro cliente (440)');
            return;
        }

        // ⚠️ O 401 chega DEPOIS do 'open' — o handshake completa e só então o
        // servidor recusa. Tratá-lo como queda comum aqui significa reconectar
        // em cima de um store cuja credencial a lib acabou de apagar: o próximo
        // handshake não tem o que apresentar e vira pedido de QR. Este ramo é o
        // que o caminho de inicialização não alcança.
        if (e.isLogout || e.reason === DESLOGADO) {
            _tratarDeslogadoPosConexao(adapter, opts).catch((err) =>
                console.error(`❌ [Sock${socketId}] Tratamento de 401 falhou: ${err.message}`));
            return;
        }

        // ⚠️ Antes, TODA queda que não fosse 440/401 caía direto no reconectar()
        // abaixo — inclusive um 403/406/409. O `_BLOQUEIO` só era consultado
        // DENTRO do loop de retentativa, então a primeira reconexão saía na
        // hora: um banimento em runtime virava reconexão imediata, que é
        // exatamente o comportamento que o servidor está esperando ver.
        if (_ehPermanente(e.reason)) {
            _avisarPermanente(socketId, e.reason, e.code);
            pararWatchdog(socketId);
            _estado(opts, 'fora', _MOTIVO_PERMANENTE[e.reason] ?? `falha fatal (${e.reason})`);
            return;
        }

        // 402 e afins: a primeira tentativa também espera. Sem isto, o backoff
        // progressivo do reconectar() começava depois de um soco imediato.
        if (_ehBloqueio(e.reason, e.code)) {
            if (_aguardandoBloqueio[socketId]) return;
            _aguardandoBloqueio[socketId] = true;
            const ms = _espera(1);
            const rotulo = e.code === COD_BANIDO_TEMP ? 'banimento temporário (402)' : e.reason;
            _estado(opts, 'reconectando', `bloqueio (${rotulo}) — tentativa em ${Math.round(ms / 60000)} min`);
            console.error(
                `🚫 [Sock${socketId}] Bloqueio em runtime (${rotulo}) — esperando ${Math.round(ms / 60000)} min\n` +
                `   ANTES da primeira tentativa. Reconectar na hora reinicia a contagem do bloqueio.`
            );
            pararWatchdog(socketId);
            invalidarWAVersion();
            setTimeout(() => {
                _aguardandoBloqueio[socketId] = false;
                if (opts.estaEncerrando?.()) return;
                reconectar(adapter, opts).catch((err) =>
                    console.error(`❌ [Sock${socketId}] Reconexão pós-bloqueio explodiu: ${err.message}`));
            }, ms).unref?.();
            return;
        }

        console.log(`🔌 [Sock${socketId}] Conexão perdida (${e.reason}) — reconectando...`);
        _estado(opts, 'reconectando', `conexão perdida (${e.reason ?? '?'})`);
        reconectar(adapter, opts).catch((err) =>
            console.error(`❌ [Sock${socketId}] Reconexão explodiu: ${err.message}`));
    });
}

// 401 depois de já estar conectado. A lib apagou a credencial; restauramos o
// snapshot e tentamos LOGIN de novo — nunca pareamento, que é o que queima
// tentativas quando a conta está recusando vinculação.
async function _tratarDeslogadoPosConexao(adapter, opts) {
    const { caminhoSqlite, socketId = 1 } = opts;
    dbg('401', 'tratando desconexão pós-open', {
        socketId, seguidos: (_deslogadosSeguidos[socketId] || 0) + 1, max: _MAX_DESLOGADOS });

    await _guardarCopia(caminhoSqlite, socketId, 'loggedout');
    _deslogadosSeguidos[socketId] = (_deslogadosSeguidos[socketId] || 0) + 1;

    if (_deslogadosSeguidos[socketId] > _MAX_DESLOGADOS) {
        console.error(
            `🛑 [Sock${socketId}] ${_deslogadosSeguidos[socketId]} desconexões 401 seguidas — parando.\n` +
            `   O número está sendo deslogado pelo servidor logo após conectar.\n` +
            `   A credencial deste store não vale mais: cada tentativa restaurou o\n` +
            `   snapshot e levou outro 401. Como o store nunca fica vazio, o servidor\n` +
            `   NUNCA chega a pedir QR — é por isso que nenhum aparece no log.\n` +
            `   Se este número foi resetado/religado, o caminho é re-parear:\n` +
            `     1) pare o bot\n` +
            `     2) apague ${caminhoSqlite} e os arquivos -wal, -shm e .snapshot\n` +
            `     3) suba com PAREAR=1 e escaneie o QR\n` +
            `   Cópias para investigação em ${caminhoSqlite}.loggedout-*`
        );
        pararWatchdog(socketId);
        if (!_opcional(socketId)) opts.aoFalharCritico?.('loggedOut');
        _estado(opts, 'fora', 'deslogado pelo servidor (401) várias vezes — precisa de QR novo');
        return;
    }

    _estado(opts, 'reconectando', 'deslogado (401) — tentando login com a credencial restaurada');
    const voltou = await _restaurarSnapshot(caminhoSqlite, socketId);
    if (!voltou) {
        console.error(
            `🛑 [Sock${socketId}] Sem snapshot — só re-pareamento resolve. Número fica fora.\n` +
            `   Apague ${caminhoSqlite} (com -wal, -shm e .snapshot) e suba com PAREAR=1.`);
        pararWatchdog(socketId);
        if (!_opcional(socketId)) opts.aoFalharCritico?.('loggedOut');
        _estado(opts, 'fora', 'deslogado pelo servidor (401) e sem snapshot — precisa de QR novo');
        return;
    }
    await reconectar(adapter, opts);
}

export async function reconectar(adapter, opts) {
    const { caminhoSqlite, socketId = 1, sessionId = 'default', deps, maxTentativas = 3 } = opts;
    if (_reconectando[socketId]) return;
    _reconectando[socketId] = true;
    const geracao = _geracao[socketId] || 0;

    try {
        for (let i = 1; i <= maxTentativas; i++) {
            dbg('reconexao', `tentativa ${i}/${maxTentativas}`, { socketId });
            if (opts.estaEncerrando?.()) return;
            if ((_geracao[socketId] || 0) !== geracao) return; // sessão zerada pelo painel
            const store = obterStore(caminhoSqlite);
            const client = await _novoCliente(store, sessionId, socketId);

            // Mesma regra da inicialização: matar o anterior ANTES de qualquer
            // tráfego do novo.
            await _adotarCliente(socketId, client);

            try {
                const conexao = _aguardarConexao(client, 30000, 'de reconexão');
                await client.connect();
                await conexao;

                // Reatribuir o client faz TODOS os métodos do adapter usarem o
                // novo, sem recriar o adapter nem reiniciar o start() do bot.
                dbg('reconexao', 'rebind do client no adapter', { socketId });
                adapter._rebindSock(client);
                console.log(`✅ [Sock${socketId}] Reconexão interna bem-sucedida!`);
                _agendarZerarDeslogados(socketId, adapter);
                _estado(opts, 'conectado', `reconectou na tentativa ${i}`);

                _reconectando[socketId] = false;
                _ligarReconexao(adapter, opts);
                iniciarWatchdog(adapter, opts);
                return;
            } catch (err) {
                // Tentativa que falhou por timeout deixa um cliente ainda em
                // handshake. Sem encerrar aqui, ele conclui sozinho segundos
                // depois e passa a disputar a credencial com a tentativa seguinte.
                await _encerrarCliente(client, `tentativa ${i} falhou`);

                if (err.razao === SUBSTITUIDA) {
                    console.error(`🚫 [Sock${socketId}] Substituída durante reconexão — desistindo.`);
                    _estado(opts, 'fora', 'conexão substituída por outro cliente (440)');
                    return;
                }
                if (_ehPermanente(err.razao)) {
                    _avisarPermanente(socketId, err.razao, err.codigo);
                    pararWatchdog(socketId);
                    await _guardarCopia(caminhoSqlite, socketId, err.razao);
                    _estado(opts, 'fora', _MOTIVO_PERMANENTE[err.razao] ?? `falha fatal (${err.razao})`);
                    return;
                }
                if (_ehBloqueio(err.razao, err.codigo)) {
                    const ms = _espera(i);
                    const rotulo = err.codigo === COD_BANIDO_TEMP ? 'banimento temporário (402)' : err.razao;
                    console.error(`🚫 [Sock${socketId}] Bloqueio (${rotulo}) — aguardando ${Math.round(ms / 60000)} min.`);
                    invalidarWAVersion();
                    _estado(opts, 'reconectando', `bloqueio (${rotulo}) — tentativa em ${Math.round(ms / 60000)} min`);
                    await new Promise((r) => setTimeout(r, ms));
                    continue;
                }
                console.warn(`⚠️ [Sock${socketId}] Reconexão ${i}/${maxTentativas} falhou: ${err.message}`);
                _estado(opts, 'reconectando', `tentativa ${i}/${maxTentativas} falhou: ${err.message}`);
            }
        }

        if (_opcional(socketId)) {
            console.error(`💥 [Sock${socketId}] Todas as reconexões falharam — este número fica fora, os demais seguem.`);
            _estado(opts, 'fora', 'todas as reconexões falharam');
            return;
        }
        console.error(`💥 [Sock${socketId}] Todas as reconexões falharam — encerrando...`);
        _estado(opts, 'fora', 'todas as reconexões falharam');
        opts.aoFalharCritico?.('reconexao-falhou');
    } finally {
        _reconectando[socketId] = false;
    }
}

// ============================================================================
// Watchdog — morte silenciosa
// ============================================================================
// Morte silenciosa = a conexão morre sem emitir o evento de close, o que
// impede o reconectador normal de agir.
const _watchdogs = {};

export function iniciarWatchdog(adapter, opts) {
    const { socketId = 1 } = opts;
    if (_watchdogs[socketId]) { clearInterval(_watchdogs[socketId]); }

    _watchdogs[socketId] = setInterval(() => {
        if (opts.estaEncerrando?.()) { pararWatchdog(socketId); return; }
        if (_reconectando[socketId]) return;

        // 1 = OPEN (o adapter traduz o estado do Zapo para o readyState que
        // este watchdog sempre esperou).
        const estado = adapter.getSockReadyState?.();
        dbg('watchdog', 'tique', { socketId, estado });
        if (estado !== undefined && estado !== 1) {
            console.warn(`⚠️ [Sock${socketId}] Watchdog: conexão morta silenciosamente (state=${estado}) — forçando reconexão...`);
            pararWatchdog(socketId);
            _estado(opts, 'reconectando', 'watchdog: conexão morta silenciosamente');
            reconectar(adapter, opts).catch(() => {});
        }
    }, 60000);
}

export function pararWatchdog(socketId) {
    if (_watchdogs[socketId]) { clearInterval(_watchdogs[socketId]); delete _watchdogs[socketId]; }
}

// ============================================================================
// Zerar a sessão de um número — o "Gerar QR" do painel
// ----------------------------------------------------------------------------
// Faz à mão o que o log de 401 mandava fazer parando o bot: encerra o cliente
// vivo, para o watchdog, solta o store (no Windows um handle aberto impede o
// unlink) e apaga o .sqlite com -wal, -shm e .snapshot. Uma cópia datada fica
// guardada antes, caso o pareamento novo dê errado e a antiga ainda sirva.
// Depois disso, inicializarWhatsApp({ parear: true }) parte de store vazio e o
// servidor pede QR.
// ============================================================================
export async function zerarSessao(caminhoSqlite, socketId) {
    dbg('sessao', 'zerando', { caminhoSqlite, socketId });
    _geracao[socketId] = (_geracao[socketId] || 0) + 1;
    pararWatchdog(socketId);
    _reconectando[socketId] = false;
    _aguardandoBloqueio[socketId] = false;
    _deslogadosSeguidos[socketId] = 0;
    clearTimeout(_timersEstabilidade[socketId]);

    const c = _clienteAtivo[socketId];
    if (c) { await _encerrarCliente(c, `zerar sessão Sock${socketId}`); delete _clienteAtivo[socketId]; }

    if (existsSync(caminhoSqlite)) await _guardarCopia(caminhoSqlite, socketId, 'antes-do-qr');
    await _esquecerStore(caminhoSqlite);
    for (const sufixo of ['', '-wal', '-shm', _sufixoSnapshot]) {
        await rm(caminhoSqlite + sufixo, { force: true }).catch(() => {});
    }
    console.log(`🧹 [Sock${socketId}] Sessão zerada — o próximo connect() pede QR.`);
}

// Tira um número do ar SEM apagar a credencial — o "Remover" do painel. A
// sessão fica no disco; se o id voltar para banco/sockets.json ele sobe sem QR.
export async function encerrarSocket(socketId) {
    _geracao[socketId] = (_geracao[socketId] || 0) + 1;
    pararWatchdog(socketId);
    _reconectando[socketId] = false;
    _aguardandoBloqueio[socketId] = false;
    clearTimeout(_timersEstabilidade[socketId]);
    const c = _clienteAtivo[socketId];
    if (c) { await _encerrarCliente(c, `removido pelo painel Sock${socketId}`); delete _clienteAtivo[socketId]; }
}

// ============================================================================
// Encerramento ordenado
// ============================================================================
export async function encerrarTudo() {
    dbg('shutdown', 'encerrando tudo', { clientes: Object.keys(_clienteAtivo).length, stores: _stores.size });
    for (const id of Object.keys(_watchdogs)) pararWatchdog(id);
    for (const [id, c] of Object.entries(_clienteAtivo)) {
        await _encerrarCliente(c, `shutdown Sock${id}`);
        delete _clienteAtivo[id];
    }
    // Soltar os stores libera o arquivo SQLite — importante no Windows, onde um
    // handle aberto impede o próximo processo de escrever. O método é
    // destroy(), não close().
    for (const store of _stores.values()) {
        try { await store.destroy?.(); } catch { /* já solto */ }
    }
    _stores.clear();
}
