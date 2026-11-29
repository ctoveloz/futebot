import { addPvMessage } from '../dashboard/estado.js';
import { listarGruposDoBot, listarSockets, sairDoGrupo, sairDosGruposInativos } from './admin.js';
import { COMMANDS, MESSAGES, _desmarcarComando, _normalizarComando, ehComando } from './comandos.js';
import { handleGroupMessage } from './grupo.js';
import { dbGrupos, dbHorarios, grupoBloqueado, salvarGrupos } from '../core/db.js';
import { claimGlobalSlot, enqueueCommand } from '../core/filas.js';
import { SUPER_ADMIN, isSuperAdmin } from '../core/identidade.js';
import { delay, getRandomDelay, typingDelay } from '../core/util.js';
import { traduzirTime } from '../dados/futebol.js';
import { _TODOS_RITMO, _assinaturaTodos, _embaralhar, _entre, _entreHumano, _min, _reivindicarTodos } from '../features/broadcast.js';
import { ehPalpiteComando } from '../features/palpites.js';
import { formatTeamName } from '../flashscore/placar.js';
import { ehChuteForca, ehComandoForca } from '../jogos/forca.js';
import { interacaoDesligada } from '../jogos/interacao.js';
import { ehComandoPenalti, ehComandoXp, ehRespostaPenalti } from '../jogos/penalti.js';
import { ehComandoQuiz, ehRespostaConviteQuiz, ehRespostaPerguntaQuiz } from '../jogos/quiz.js';
import { _ehRateLimit, extrairGroupId, listarGruposDoCliente } from '../whatsapp/grupos.js';
import { atualizarAtividade, atualizarContagemGruposNoPainel, sincronizarGruposComSockets } from '../whatsapp/setup.js';
import { _clients, getClientForGroup, getRawSendForGroup, getRawSendImageForGroup, getRawSendVideoForGroup, suspenderSeSemAcesso } from '../whatsapp/sockets.js';

// !todos-parar: todo broadcast iniciado ANTES deste instante para na próxima
// volta do loop (nos 3 números, já que a memória é uma só).
let _todosAbortarTs = 0;

// Anti-spam dos pedidos de "levar o bot pro grupo" feitos no privado: cada
// pedido vira uma mensagem para o SUPER_ADMIN, então um desconhecido mandando
// links em sequência inundaria o dono. Vale para todos os números do bot.
const PEDIDOS_MAX = 3;
const PEDIDOS_JANELA_MS = 24 * 60 * 60 * 1000;
const _pedidosPorContato = new Map(); // contato -> [timestamps]
const podePedirGrupo = (contato) => {
    const agora = Date.now();
    const recentes = (_pedidosPorContato.get(contato) || []).filter((t) => agora - t < PEDIDOS_JANELA_MS);
    if (recentes.length >= PEDIDOS_MAX) { _pedidosPorContato.set(contato, recentes); return false; }
    recentes.push(agora);
    _pedidosPorContato.set(contato, recentes);
    return true;
};

const start = async (client, page, atualizarAtividade) => {
    const userStates = new Map(); // Armazena o estado da conversa de cada usuário
    const PRIVATE_SESSION_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutos sem interação
    // ── Textos do PV ─────────────────────────────────────────────────────────
    // Toda tela segue o mesmo desenho: título com emoji, corpo curto, rodapé
    // dizendo como voltar. "0" (ou menu/voltar) funciona em QUALQUER passo —
    // ninguém fica preso no meio de um fluxo.
    const RODAPE_VOLTAR = '\n\n↩️ _Envie *0* para voltar ao menu._';
    const GRUPO_OFICIAL_LINK = process.env.GRUPO_OFICIAL_LINK || ''; // vazio = opção some do menu

    // Cumprimenta pelo primeiro nome quando o pushname parece um nome de
    // verdade (só letras) — evita "Salve, 🔥⚽💰!".
    const primeiroNome = (message) => {
        const bruto = (message.notifyName || message.sender?.pushname || message.sender?.name || '').trim();
        const primeiro = bruto.split(/\s+/)[0] || '';
        if (!/^[A-Za-zÀ-ÿ]{2,20}$/.test(primeiro)) return null;
        return primeiro[0].toUpperCase() + primeiro.slice(1).toLowerCase();
    };

    const menuPrivado = (message, { expirou = false } = {}) => {
        const nome = primeiroNome(message);
        return (
            (expirou ? '⏱️ _Sua conversa anterior expirou — vamos recomeçar._\n\n' : '') +
            `⚽ *FuteBOT*\n` +
            `Salve${nome ? `, ${nome}` : ''}! 👋 Eu cuido do futebol no seu grupo: gol, pré-jogo, palpites e ranking, tudo automático.\n\n` +
            `*O que você precisa hoje?*\n\n` +
            `1️⃣ *Levar o FuteBOT pro meu grupo*\n` +
            `_Grátis_\n\n` +
            (GRUPO_OFICIAL_LINK ? `2️⃣ *Entrar no grupo oficial*\n\n` : '') +
            `👉 _Responda com o número da opção. A qualquer momento, *0* volta a este menu._`
        );
    };

    const setUserState = (userId, step, data = {}) => {
        userStates.set(userId, { step, data, lastInteraction: Date.now() });
    };

    const getValidUserState = (userId) => {
        const state = userStates.get(userId);
        if (!state) return { step: 'initial', data: {}, expired: false };

        const lastInteraction = state.lastInteraction || 0;
        const expired = (Date.now() - lastInteraction) > PRIVATE_SESSION_TIMEOUT_MS;
        if (expired) {
            userStates.delete(userId);
            return { step: 'initial', data: {}, expired: true };
        }

        return { step: state.step || 'initial', data: state.data || {}, expired: false };
    };

    const formatPhoneParts = (rawPhone) => {
        const digits = String(rawPhone || '').replace(/\D/g, '');
        if (!digits) return { digits: '', spaced: '' };

        if (digits.length >= 12 && digits.startsWith('55')) {
            const country = digits.slice(0, 2);
            const ddd = digits.slice(2, 4);
            const number = digits.slice(4);
            return { digits, spaced: `${country} ${ddd} ${number}` };
        }

        return { digits, spaced: digits.split('').join(' ') };
    };

    client.onMessage(async message => {
      try {
        // Atualiza atividade sempre que recebe uma mensagem
        if (atualizarAtividade) {
            atualizarAtividade();
        }

        // Filtro antecipado para mensagens de grupo:
        // ignora tudo que não começa com '!' e não é resposta numérica ao !info.
        // Evita processar mídia, stickers, reações e conversas normais (50 msg/s).
        if (message.isGroupMsg) {
            // Desmarca o comando UMA vez, no corpo da própria mensagem: tudo que
            // vem depois (dispatch e o slice que lê o argumento de "!add-camp 3")
            // passa a enxergar o comando limpo, sem crase/asterisco colados.
            message.body = _desmarcarComando(message.body);
            const body = message.body || '';

            // Se o grupo estava suspenso e chegou qualquer mensagem dele, significa que o bot
            // voltou ao grupo — remove a suspensão automaticamente sem precisar de intervenção manual.
            if (dbGrupos?.data?.grupos?.[message.from]?.suspenso) {
                delete dbGrupos.data.grupos[message.from].suspenso;
                await salvarGrupos();
                console.log(`✅ Grupo reativado automaticamente (mensagem recebida): ${message.from}`);
            }

            const isInfoReply = message.quotedMsg && /^\d+$/.test(body.trim());
            // ⚠️ Comparar com o corpo normalizado, não com o cru: "`!menu`" (copiado
            // da WelcomeMessage) começa com crase, era descartado aqui e nunca
            // chegava no dispatch de comandos.
            const bodyCmd = _normalizarComando(body);
            // Aceita comandos com prefixo ! ou palpites com prefixo . (ex.: .2x1, .placar 2x1)
            // ".penalti" não começa com "!" e a resposta do goleiro é um número
            // solto, sem citação — ambos morreriam neste filtro sem estas duas
            // cláusulas, e o bot ficaria mudo sem deixar nada no log.
            if (!bodyCmd.startsWith('!') && !isInfoReply && !ehPalpiteComando(body)
                && !ehComandoPenalti(body) && !ehRespostaPenalti(message)
                && !ehComandoXp(body)
                && !ehComandoQuiz(body) && !ehRespostaConviteQuiz(message)
                && !ehRespostaPerguntaQuiz(message)
                && !ehComandoForca(body) && !ehChuteForca(message)) return;
            // Registra comando no dashboard
            const cmdMatch = bodyCmd.match(/^([!.]\S+)/);
            if (cmdMatch && client._pendingCommands) {
                const groupName = message.chat?.name || message.from;
                client._pendingCommands.set(message.from, { command: cmdMatch[1], groupName });
            }
            // Rastro mínimo de comando recebido. Sem esta linha, "o bot não
            // respondeu" é indistinguível de "a mensagem nunca chegou" — foi
            // exatamente o que travou o diagnóstico do !menu em grupo novo.
            if (cmdMatch) {
                console.log(`📥 [Sock${client._socketId || 1}] Comando "${cmdMatch[1]}" de ${message.author || message.from} em ${message.chat?.formattedTitle || message.from}`);
            }
        } else {
            // Mensagem privada — registra no dashboard (ignora admin e mensagens do próprio bot)
            const from = message.from || '';
            if (!from.endsWith('@g.us') && message.body) {
                const sender = message.sender?.pushname || message.sender?.formattedName || from.replace('@c.us', '');
                addPvMessage(sender, message.body.slice(0, 200));
            }
        }

        // !todos-parar — aborta o broadcast em andamento nos 3 números.
        if (isSuperAdmin(message) && /^!todos-parar\b/i.test(message.body?.trim() || '')) {
            _todosAbortarTs = Date.now();
            // Só o socket 1 responde, senão chegam 3 confirmações.
            if ((client._socketId || 1) === 1) {
                client.sendText(SUPER_ADMIN, '🛑 [!todos] Parando: cada número interrompe no próximo grupo da fila.').catch(() => {});
            }
            return;
        }

        // Comando !todos (e !todos-teste) — deve ser verificado antes de qualquer outra coisa (PV ou grupo)
        if (isSuperAdmin(message) && message.body?.startsWith('!todos')) {
            // !todos-teste: idêntico ao !todos, mas envia só para o grupo de teste
            const isTeste = message.body.startsWith('!todos-teste');
            const TODOS_TESTE_GROUP = process.env.TEST_GROUP_ID || '';
            if (isTeste && !TODOS_TESTE_GROUP) {
                await client.reply(message.from, '⚠️ Defina TEST_GROUP_ID no .env para usar o !todos-teste.', message.id.toString());
                return;
            }
            const comando = isTeste ? '!todos-teste' : '!todos';
            const LOG = comando;
            const messageToSend = message.body.slice(comando.length).replace(/^[\s\n]*/, '').trim();
            // _conteudo (não _raw.message): em grupo com mensagens temporárias
            // a mídia vem sob ephemeralMessage e o !todos com imagem virava texto.
            const imageMsg = message._conteudo?.imageMessage;
            const videoMsg = message._conteudo?.videoMessage;
            const hasImage = !!imageMsg;
            const hasVideo = !!videoMsg;
            // Caption embutida na mídia também vale como texto a enviar
            const caption = (imageMsg?.caption || videoMsg?.caption || '').trim();
            const textoFinal = messageToSend || caption;

            // Precisa de texto OU mídia (imagem/vídeo)
            if (!textoFinal && !hasImage && !hasVideo) return;

            // Dispara em background para não travar o handler durante as longas pausas
            (async () => {
                try {
                    // Baixa o buffer da mídia (imagem ou vídeo) uma única vez antes do loop
                    let mediaBuffer = null;
                    const mediaTipo = hasVideo ? 'video' : (hasImage ? 'image' : null);
                    if (hasImage || hasVideo) {
                        mediaBuffer = await client.baixarMidia(message);
                    }

                    // Cada sock envia apenas para os grupos atribuídos a ele (socketId)
                    const mySocketId = client._socketId || 1;

                    let allGroupIds;
                    let fantasmasQtd = 0; // grupos do banco em que o bot não está (fora do envio)
                    if (isTeste) {
                        // Teste: só o socket 1 processa (evita envio triplicado nos 3 bots)
                        // e envia exclusivamente para o grupo de teste, sem exigir registro.
                        if (mySocketId !== 1) return;
                        allGroupIds = [TODOS_TESTE_GROUP];
                    } else {
                        allGroupIds = Object.keys(dbGrupos.data.grupos).filter(groupId => {
                            const g = dbGrupos.data.grupos[groupId];
                            if (grupoBloqueado(groupId)) return false;
                            if ((g.socketId ?? 1) !== mySocketId) return false;
                            const temCampeonatos = Array.isArray(g.campeonatos) && g.campeonatos.length > 0;
                            const temTimes = g.times && Object.keys(g.times).length > 0;
                            const temSerieA = Array.isArray(g.timesSerieA) && g.timesSerieA.length > 0;
                            return temCampeonatos || temTimes || temSerieA;
                        });

                        // Cruza com a lista REAL do WhatsApp: o banco pode achar que
                        // o grupo é deste número e o bot já ter saído/sido removido.
                        // Sem isto o broadcast gastava uma vaga de 1–3 min por grupo
                        // fantasma e ainda levava 403. Se a listagem falhar (429),
                        // segue com o banco — melhor um fantasma que broadcast nenhum.
                        try {
                            const reais = await listarGruposDoCliente(client, { fresco: true });
                            if (!reais.falhou) {
                                const presentes = new Set(reais.map(c => extrairGroupId(c?.id || c?.chatId || c)).filter(Boolean));
                                const antes = allGroupIds.length;
                                const fantasmas = allGroupIds.filter(gid => !presentes.has(gid));
                                fantasmasQtd = fantasmas.length;
                                allGroupIds = allGroupIds.filter(gid => presentes.has(gid));
                                if (fantasmas.length) {
                                    // Marca no banco: o sync faria isso em até 30 min; aqui já
                                    // aproveitamos a lista fresca e deixamos o próximo !todos limpo.
                                    for (const gid of fantasmas) {
                                        const g = dbGrupos.data.grupos[gid];
                                        if (g && !g.suspenso) { g.suspenso = true; g.saiuEm = g.saiuEm || new Date().toISOString(); g.suspensoMotivo = 'bot não está no grupo (!todos)'; }
                                    }
                                    await salvarGrupos();
                                    atualizarContagemGruposNoPainel();
                                    console.log(`👻 [${LOG}] Sock${mySocketId}: ${fantasmas.length} grupo(s) do banco em que o bot não está — suspensos e fora do envio (${antes} → ${allGroupIds.length}).`);
                                }
                            }
                        } catch (e) {
                            console.warn(`⚠️ [${LOG}] Não consegui cruzar com a lista real do Sock${mySocketId}: ${e.message}`);
                        }
                    }

                    if (allGroupIds.length === 0) {
                        await client.sendText(SUPER_ADMIN, `⚠️ [${LOG}] Nenhum grupo com campeonatos ou times registrados encontrado.`);
                        return;
                    }

                    const tipo = hasVideo ? '🎬 vídeo' : (hasImage ? '🖼️ imagem' : '📝 texto');
                    const R = _TODOS_RITMO;
                    const iniciadoEm = Date.now();
                    const abortado = () => _todosAbortarTs > iniciadoEm;
                    const hora = new Date().getHours();
                    const avisoHora = (hora >= 0 && hora < 7)
                        ? `\n🌙 *Madrugada*: pouca gente online — envio em massa nesse horário chama mais atenção. Se quiser cancelar: !todos-parar`
                        : '';

                    // Ordem embaralhada: a sequência não se repete entre broadcasts.
                    allGroupIds = isTeste ? allGroupIds : _embaralhar(allGroupIds);

                    // Cada número começa em um momento diferente.
                    const escalonamento = isTeste ? 0 : (mySocketId - 1) * _entre(...R.escalonamentoPorSocketMs);
                    const estimativaMin = Math.round(
                        (escalonamento + allGroupIds.length * (R.pausaMinMs + R.pausaMaxMs) / 2 +
                         Math.floor(allGroupIds.length / ((R.cafeCadaMin + R.cafeCadaMax) / 2)) * (R.cafeMinMs + R.cafeMaxMs) / 2) / 60000);

                    await client.sendText(SUPER_ADMIN,
                        isTeste
                            ? `🧪 [${LOG}] Enviando ${tipo} apenas para o grupo de teste.`
                            : `📢 [${LOG}] Número ${mySocketId}: ${tipo} para *${allGroupIds.length}* grupos com campeonato/time.\n` +
                              (fantasmasQtd ? `👻 ${fantasmasQtd} grupo(s) do banco em que o bot não está mais ficaram de fora (suspensos).\n` : '') +
                              `⏳ Pausas de 1–3 min, com intervalo maior a cada ~10 grupos. Previsão: ~${estimativaMin} min.\n` +
                              (escalonamento ? `🕐 Começa em ${_min(escalonamento)} min (escalonado).\n` : '') +
                              `📊 Aviso a cada ${R.relatarACada} grupos. Para abortar: *!todos-parar*` + avisoHora
                    );
                    if (escalonamento) await new Promise(r => setTimeout(r, escalonamento));

                    // Assinatura deste broadcast — usada para dedup entre os 3 sockets
                    const assinatura = _assinaturaTodos(textoFinal, mediaBuffer, mediaTipo || 'media');

                    let enviados = 0;
                    let pulados = 0;
                    let falhas = 0;
                    let rateLimits = 0;
                    let desdeUltimoCafe = 0;
                    let proximoCafe = _entre(R.cafeCadaMin, R.cafeCadaMax);
                    const falhasNomes = [];

                    for (let i = 0; i < allGroupIds.length; i++) {
                        if (abortado()) {
                            console.log(`🛑 [${LOG}] Abortado pelo admin em ${enviados}/${allGroupIds.length}`);
                            break;
                        }
                        const groupId = allGroupIds[i];
                        const nomeGrupo = dbGrupos.data.grupos[groupId]?.nome || groupId;

                        // Dedup: se outro socket já reivindicou este grupo para este
                        // conteúdo, pula sem enviar e sem pausar (garante 1 envio/grupo).
                        if (!_reivindicarTodos(assinatura, groupId)) {
                            pulados++;
                            console.log(`↩️ [${LOG}] ${nomeGrupo} já enviado por outro socket — pulando`);
                            continue;
                        }

                        const alvo = getClientForGroup(groupId);
                        let ok = false;
                        try {
                            // Entra na fila global de envio — garante que não colide com alertas de gol/fim/placar
                            await claimGlobalSlot();
                            // Presença "digitando" proporcional ao texto, como o
                            // client.sendText normal faz — o raw pulava isso.
                            try { await alvo.simulateTyping(groupId, true); } catch {}
                            await typingDelay(textoFinal);
                            try { await alvo.simulateTyping(groupId, false); } catch {}

                            if (hasVideo && mediaBuffer) {
                                const rawSendVid = getRawSendVideoForGroup(groupId) || alvo.sendVideo.bind(alvo);
                                await rawSendVid(groupId, mediaBuffer, textoFinal);
                            } else if (hasImage && mediaBuffer) {
                                const rawSendImg = getRawSendImageForGroup(groupId) || alvo.sendImage.bind(alvo);
                                await rawSendImg(groupId, mediaBuffer, textoFinal);
                            } else {
                                const rawSend = getRawSendForGroup(groupId) || alvo.sendText.bind(alvo);
                                await rawSend(groupId, textoFinal);
                            }
                            ok = true;
                            enviados++;
                            desdeUltimoCafe++;
                            console.log(`📢 [${LOG}] Enviado para ${nomeGrupo} (${enviados}/${allGroupIds.length})`);
                        } catch (error) {
                            falhas++;
                            falhasNomes.push(`${nomeGrupo}: ${error.message}`);
                            console.error(`❌ [${LOG}] Erro ao enviar para ${nomeGrupo}:`, error.message);

                            // Servidor limitando: é o aviso que vem ANTES do banimento.
                            // Parar de bater na porta por um bom tempo — e desistir
                            // se insistir.
                            if (_ehRateLimit(error.message)) {
                                rateLimits++;
                                if (rateLimits >= R.maxRateLimits) {
                                    await client.sendText(SUPER_ADMIN,
                                        `🚫 [${LOG}] Número ${mySocketId}: ${rateLimits} limitações do servidor — *abortando* o restante (${allGroupIds.length - i - 1} grupos) para não arriscar a conta.`).catch(() => {});
                                    break;
                                }
                                const espera = _entre(...R.backoffRateLimitMs);
                                await client.sendText(SUPER_ADMIN,
                                    `⚠️ [${LOG}] Número ${mySocketId}: servidor limitou (${error.message}). Pausando ${_min(espera)} min antes de continuar.`).catch(() => {});
                                await new Promise(r => setTimeout(r, espera));
                            }
                        }

                        // Progresso ao admin em lotes — um PV a cada grupo dobrava o
                        // volume do número e criava um padrão grupo→PV→grupo→PV.
                        if (ok && enviados % R.relatarACada === 0) {
                            await client.sendText(SUPER_ADMIN, `📊 [${LOG}] Número ${mySocketId}: ${enviados}/${allGroupIds.length} enviados${falhas ? `, ${falhas} falha(s)` : ''}.`).catch(() => {});
                        }

                        if (i < allGroupIds.length - 1 && !abortado()) {
                            let pausaMs = _entreHumano(R.pausaMinMs, R.pausaMaxMs);
                            if (desdeUltimoCafe >= proximoCafe) {
                                pausaMs += _entre(R.cafeMinMs, R.cafeMaxMs);
                                desdeUltimoCafe = 0;
                                proximoCafe = _entre(R.cafeCadaMin, R.cafeCadaMax);
                                console.log(`☕ [${LOG}] Pausa longa: ${_min(pausaMs)} min`);
                            } else {
                                console.log(`⏳ [${LOG}] Aguardando ${_min(pausaMs)} min antes do próximo...`);
                            }
                            await new Promise(resolve => setTimeout(resolve, pausaMs));
                        }
                    }

                    const restantes = allGroupIds.length - enviados - pulados - falhas;
                    console.log(`✅ [${LOG}] Concluído: ${enviados}/${allGroupIds.length} grupos (${pulados} pulados por dedup, ${falhas} falhas, ${restantes} não enviados)`);
                    await client.sendText(SUPER_ADMIN,
                        `${abortado() ? '🛑' : '✅'} [${LOG}] Número ${mySocketId} ${abortado() ? 'interrompido' : 'concluído'}: *${enviados}/${allGroupIds.length}* grupos.` +
                        (pulados > 0 ? `\n↩️ ${pulados} já enviados por outro número (dedup).` : '') +
                        (falhas > 0 ? `\n❌ ${falhas} falha(s):\n${falhasNomes.slice(0, 10).map(f => '• ' + f).join('\n')}${falhas > 10 ? `\n…e mais ${falhas - 10}` : ''}` : '') +
                        (restantes > 0 ? `\n⏭️ ${restantes} não enviados.` : '')
                    );
                } catch (error) {
                    console.error(`❌ [${LOG}] Erro geral:`, error.message);
                    await client.sendText(SUPER_ADMIN, `❌ [${LOG}] Erro geral: ${error.message}`);
                }
            })();

            return;
        }

        // Comando !multibot — super admin: detecta e RESOLVE grupos com mais de um número
        // do bot (mantém o número com menos grupos, os outros saem).
        if (isSuperAdmin(message) && message.body?.trim() === '!multibot') {
            (async () => {
                try {
                    await client.sendText(SUPER_ADMIN, '🔎 Verificando e resolvendo grupos com mais de um número do bot...');
                    const resolvidos = await sincronizarGruposComSockets('comando');
                    if (resolvidos.length === 0) {
                        await client.sendText(SUPER_ADMIN, '✅ Nenhum grupo com mais de 1 número do bot. Tudo certo!');
                    }
                } catch (e) {
                    await client.sendText(SUPER_ADMIN, `❌ Erro ao verificar: ${e.message}`);
                }
            })();
            return;
        }

        // Comando !sockets — super admin: quantos grupos cada socket (número) tem e
        // quantos estão ATIVOS (com campeonatos cadastrados). Funciona em grupo e PV.
        if (isSuperAdmin(message) && message.body?.trim().toLowerCase() === '!sockets') {
            (async () => {
                try { await listarSockets(client, message); }
                catch (e) { await client.reply(message.from, `❌ Erro ao listar sockets: ${e.message}`, message.id.toString()); }
            })();
            return;
        }

        // Comando !grupos — super admin: lista numerada de TODOS os grupos em que
        // ESTE número está, com campeonatos/times de cada um. Funciona em PV e grupo.
        if (isSuperAdmin(message) && message.body?.trim().toLowerCase() === '!grupos') {
            (async () => {
                try { await listarGruposDoBot(client, message); }
                catch (e) { await client.reply(message.from, `❌ Erro ao listar grupos: ${e.message}`, message.id.toString()); }
            })();
            return;
        }

        // Comando !sair-inativos [ok] — super admin: sai de todos os grupos deste
        // socket sem nenhum campeonato e sem nenhum time cadastrado.
        // Vem ANTES do !sair <n> só por clareza de leitura; os padrões não colidem
        // (o !sair <n> exige espaço + dígitos depois de "!sair").
        if (isSuperAdmin(message)) {
            const mInativos = message.body?.trim().match(/^!sair-inativos\s*(ok|ja|já|sim|confirmar)?$/i);
            if (mInativos) {
                (async () => {
                    try { await sairDosGruposInativos(client, message, !!mInativos[1]); }
                    catch (e) { await client.reply(message.from, `❌ Erro ao sair dos grupos inativos: ${e.message}`, message.id.toString()); }
                })();
                return;
            }
        }

        // Comando !sair <n> [ok] — super admin: sai do grupo de número <n> da
        // última listagem do !grupos deste socket.
        if (isSuperAdmin(message)) {
            const mSair = message.body?.trim().match(/^!sair\s+(\d+)\s*(ok|ja|já|sim|confirmar)?$/i);
            if (mSair) {
                (async () => {
                    try { await sairDoGrupo(client, message, parseInt(mSair[1], 10), !!mSair[2]); }
                    catch (e) { await client.reply(message.from, `❌ Erro ao sair do grupo: ${e.message}`, message.id.toString()); }
                })();
                return;
            }
        }

        if (ehComando(message.body, COMMANDS.MENU) && message.isGroupMsg) {
            enqueueCommand(message.from, async () => {
                await client.simulateTyping(message.from, true);
                await client.reply(message.from, MESSAGES.MENU_HEADER + getMenuOptions(), message.id.toString());
            });
        } else if (message.isGroupMsg) {
            handleGroupMessage(client, message);
        } else if (!message.isGroupMsg) {
            // Ignora status/stories — chegam como PV mas o remetente é status@broadcast
            if ((message.from || '').endsWith('@broadcast')) return;

            // Sistema de conversação em PV
            if (!message.body || !message.body.trim()) return; // ignora mensagens sem texto (mídia, sistema, etc.)
            const { step: userStep, expired: userExpired } = getValidUserState(message.from);

            // ── Navegação global ─────────────────────────────────────────────
            // "0", "menu", "voltar"... levam ao menu de QUALQUER passo.
            const txt = message.body.trim();
            const pediuMenu = ['0', 'menu', 'voltar', 'inicio', 'início', 'cancelar', 'sair'].includes(txt.toLowerCase());
            const responder = (texto) => client.reply(message.from, texto, message.id.toString());
            const mostrarMenu = async (opts) => {
                await responder(menuPrivado(message, opts));
                setUserState(message.from, 'awaiting_option');
            };
            const dadosContato = () => {
                const nome = message.notifyName || message.sender?.pushname || message.sender?.name || 'Sem nome';
                const phoneRaw = message.sender?.id?._serialized || message.sender?.id || message.from || '';
                return { nome, phoneRaw, ...formatPhoneParts(phoneRaw) };
            };

            if (userStep === 'initial' || pediuMenu) {
                await mostrarMenu({ expirou: userExpired && !pediuMenu });
                return;
            }

            if (userStep === 'awaiting_option') {
                if (txt === '1') {
                    // ── 1. FuteBOT no grupo ──────────────────────────────────
                    await responder(
                        `🤖 *FuteBOT no seu grupo*\n\n` +
                        `*Como funciona:*\n` +
                        `⚽ Alertas de gol e pré-jogo, palpites, ranking e joguinhos — sem você fazer nada\n\n` +
                        `👉 *Me envie o link de convite do grupo* e eu entro por lá.\n` +
                        `_Pra pegar o link: abra o grupo → toque no nome → *Convidar via link* → *Copiar link*._` +
                        RODAPE_VOLTAR
                    );
                    setUserState(message.from, 'awaiting_group_link');
                } else if (txt === '2' && GRUPO_OFICIAL_LINK) {
                    // ── 2. Grupo oficial ─────────────────────────────────────
                    await responder(
                        `🏟️ *Grupo oficial do FuteBOT*\n` +
                        `Resenha, campeonatos e a galera que acompanha os jogos com a gente.\n\n` +
                        `Entre por aqui:\n` +
                        GRUPO_OFICIAL_LINK +
                        RODAPE_VOLTAR
                    );
                    setUserState(message.from, 'awaiting_option'); // tela final: um número já escolhe a próxima opção
                } else {
                    await responder(`🤔 Não entendi. Responda com *1*${GRUPO_OFICIAL_LINK ? ' ou *2*' : ''} — ou *0* pra ver o menu de novo.`);
                    setUserState(message.from, 'awaiting_option');
                }
            } else if (userStep === 'awaiting_group_link') {
                const groupLink = txt;
                if (groupLink.includes('chat.whatsapp.com/') && !podePedirGrupo(message.from)) {
                    await responder(
                        `⏳ *Você já enviou ${PEDIDOS_MAX} pedidos nas últimas 24 horas.*\n` +
                        `Eles já chegaram para a equipe — aguarde o retorno antes de mandar outro.` +
                        RODAPE_VOLTAR
                    );
                    setUserState(message.from, 'awaiting_option');
                } else if (groupLink.includes('chat.whatsapp.com/')) {
                    const { nome: nomeUsuario, phoneRaw, digits } = dadosContato();

                    // Preview do convite: nome e tamanho do grupo para o admin decidir.
                    let convite = null;
                    try { convite = await client.infoConvite(groupLink); }
                    catch (e) { console.warn(`⚠️ infoConvite falhou para ${groupLink}: ${e.message}`); }

                    try {
                        await client.sendText(
                            SUPER_ADMIN,
                            `🤖 *Solicitação de adição ao grupo*\n\n` +
                            `👤 Nome: ${nomeUsuario}\n` +
                            `📱 Número: ${phoneRaw}\n` +
                            `🔗 Link direto: https://wa.me/${digits}\n` +
                            `🏟️ Link do grupo: ${groupLink}\n` +
                            (convite?.nome ? `🏷️ Grupo: ${convite.nome}${convite.membros != null ? ` (${convite.membros} membros)` : ''}\n` : '')
                        );
                    } catch (notifyError) {
                        console.error('❌ Erro ao notificar o admin:', notifyError.message || notifyError);
                    }

                    await responder(
                        `✅ *Solicitação recebida!*\n` +
                        (convite?.nome ? `Grupo: *${convite.nome}*\n` : '') +
                        `\nVou avisar a equipe e o FuteBOT entra no grupo em breve.` +
                        RODAPE_VOLTAR
                    );
                    setUserState(message.from, 'awaiting_option'); // tela final: um número já escolhe a próxima opção
                } else {
                    await responder(
                        `❌ *Esse não é um link de grupo do WhatsApp.*\n` +
                        `Ele começa com https://chat.whatsapp.com/\n\n` +
                        `_Pra pegar o link: abra o grupo → toque no nome → *Convidar via link* → *Copiar link*._` +
                        RODAPE_VOLTAR
                    );
                    setUserState(message.from, 'awaiting_group_link');
                }
            }
        }
        // Adiciona nova verificação para contato específico
      } catch (err) {
        console.error('❌ Erro não tratado no onMessage:', err.message || err);
      }
    });


    // Limpar chats a cada 3 dias (259200000 ms) - DESATIVADO
    // setInterval(() => clearChats(client), 259200000);

    compareTeamsAndLog(client);
};

const compareTeamsAndLog = async (client) => {
    const horarios = dbHorarios.data.horarios;
    const grupos = dbGrupos.data.grupos;

    horarios.forEach(jogo => {
        if (jogo.id !== undefined) {
            const {
                timeCasa,
                timeVisitante,
                horario: jogoHorario,
                campeonato: jogoCampeonato,
                arbitro: jogoArbitro,
                cartoesVermelho: jogoCartaoVermelho,
                cartoesAmarelo: jogoCartaoAmarelo,
                oddCasa: jogoOddCasa,
                oddEmpate: jogoOddEmpate,
                oddVisitante: jogoOddVisitante,
                assistir: jogoAssistir
            } = jogo;

            // Pega o horário da partida e calcula o horário de envio (uma hora antes)
            const [jogoHora, jogoMinuto] = jogoHorario.split(':').map(Number);
            const envioHorario = new Date();
            envioHorario.setHours(jogoHora - 1, jogoMinuto, 0, 0); // Uma hora antes de jogoHorario

            const now = new Date();
            let delay = envioHorario - now;

            if (delay < 0) {
                // Horário de envio já passou
                return;
            }

            setTimeout(async () => {
                // Coleta todas as mensagens antes de enviar
                const envios = [];
                Object.keys(grupos).forEach(groupId => {
                    if (grupoBloqueado(groupId)) return;
                    const times = grupos[groupId].times;
                    Object.keys(times).forEach(timeId => {
                        const time = times[timeId];
                        if (formatTeamName(time.nome) === formatTeamName(timeCasa) || formatTeamName(time.nome) === formatTeamName(timeVisitante)) {
                            let matchMessage = `Partida acompanhada começa em breve: _*${traduzirTime(timeCasa)} X ${traduzirTime(timeVisitante)}*_\n\n*Horário:* _${jogoHorario}_`;
                            if (jogoCampeonato) matchMessage += `\n*Campeonato:* _${jogoCampeonato}_`;
                            if (jogoArbitro) matchMessage += `\n*Arbitro:* _${jogoArbitro}_`;
                            if (jogoCartaoVermelho !== undefined && jogoCartaoAmarelo !== undefined) matchMessage += `\n*Média Cartões:* 🟥 ${jogoCartaoVermelho} 🟨 ${jogoCartaoAmarelo}`;
                            if (jogoOddCasa !== undefined && jogoOddEmpate !== undefined && jogoOddVisitante !== undefined) matchMessage += `\n*Odd (Bet365):* _${traduzirTime(timeCasa)}:_ ${jogoOddCasa} _Empate:_ ${jogoOddEmpate} _${traduzirTime(timeVisitante)}:_ ${jogoOddVisitante}`;
                            if (jogoAssistir) matchMessage += `\n*Onde Assistir:* _${jogoAssistir}_`;
                            envios.push({ groupId, matchMessage });
                        }
                    });
                });

                // Separa por socket e envia em paralelo, sequencial dentro de cada número.
                // Buckets dinâmicos: suporta qualquer socketId (1, 2, 3, ...), não só 1 e 2.
                const enviosPorSocket = {};
                for (const envio of envios) {
                    const socketId = grupos[envio.groupId]?.socketId ?? 1;
                    (enviosPorSocket[socketId] ||= []).push(envio);
                }
                const enviarFilaPreJogo = async (lista) => {
                    for (const { groupId, matchMessage } of lista) {
                        if (grupoBloqueado(groupId)) continue;
                        try {
                            const clientG = getClientForGroup(groupId);
                            const rawSend = getRawSendForGroup(groupId) || clientG.sendText.bind(clientG);
                            await rawSend(groupId, matchMessage);
                        } catch (error) {
                            console.error(`Erro ao enviar info pré-jogo para grupo ${groupId}:`, error.message);
                            await suspenderSeSemAcesso(groupId, error);
                        }
                        await new Promise(r => setTimeout(r, getRandomDelay()));
                    }
                };
                await Promise.all(
                    Object.values(enviosPorSocket).map(enviarFilaPreJogo)
                );
            }, delay);
        }
    });
};


// Limpa as conversas dos grupos NOS APARELHOS DO BOT (app-state: só o
// telefone/dispositivos do número veem; ninguém no grupo é afetado). Serve
// para o celular do bot não acumular meses de mensagens e mídia.
//
// Cada número limpa os PRÓPRIOS grupos: a mutação é do app-state daquela
// conta, então mandar o Sock1 limpar um grupo em que só o Sock3 está não faz
// nada. A versão antiga rodava só no client1 — os grupos dos outros números
// nunca eram limpos. O `client` recebido continua aceito (compatibilidade
// com os chamadores), mas a varredura cobre todos os sockets conectados.
const clearChats = async (_clientIgnorado) => {
    try {
        await dbGrupos.read();
        const gruposDB = Object.entries(dbGrupos.data.grupos || {});

        const sockets = Object.entries(_clients)
            .map(([id, c]) => ({ id: Number(id), client: c }))
            .filter(({ client }) => client && (client.getSockReadyState?.() ?? 1) === 1)
            .sort((a, b) => a.id - b.id);
        if (!sockets.length) { console.warn('🧹 clearChats: nenhum socket conectado.'); return; }

        let totalOk = 0, totalFail = 0;
        for (const { id, client } of sockets) {
            // Grupos deste número: os que o banco atribui a ele + os que o
            // próprio socket já viu (chats em cache), sem duplicata.
            const doBanco = gruposDB.filter(([, g]) => (g?.socketId ?? 1) === id).map(([gid]) => gid);
            let vistos = [];
            try {
                vistos = (await client.getAllChatIds()).filter(cid => typeof cid === 'string' && cid.endsWith('@g.us'));
            } catch (e) {
                console.warn(`⚠️ [Sock${id}] getAllChatIds falhou, usando só o banco: ${e.message}`);
            }
            const grupos = [...new Set([...doBanco, ...vistos])];
            if (!grupos.length) continue;

            console.log(`🧹 [Sock${id}] Limpando ${grupos.length} grupos...`);
            let ok = 0, fail = 0;
            for (const groupId of grupos) {
                try {
                    await client.clearChat(groupId);
                    ok++;
                } catch (err) {
                    console.warn(`⚠️ [Sock${id}] Falha ao limpar ${groupId}: ${err.message}`);
                    fail++;
                }
                // Cada clearChat é uma rodada de sync do app-state: espaça.
                await new Promise(r => setTimeout(r, 400));
            }
            console.log(`✅ [Sock${id}] clearChats: ${ok} ok, ${fail} falhas`);
            totalOk += ok; totalFail += fail;
        }
        console.log(`✅ clearChats concluído: ${totalOk} ok, ${totalFail} falhas em ${sockets.length} socket(s)`);
    } catch (error) {
        console.error(`Erro ao limpar as conversas: ${error.message}`);
    }
};

const getMenuOptions = (groupId = null) => {
    const interacaoOn = !groupId || !interacaoDesligada(groupId);
    return (
        `⊷「 ⚽ Geral 」⊷\n` +
        `- !menu\n` +
        `- !campeonatos\n` +
        `- !times\n` +
        `- !info <time>\n` +
        `\n` +
        `⊷「 🎯 Palpites 」⊷\n` +
        `- !placar <placar>  _(ou !2x1 / .2a1 — responda ao INFO PRÉ-JOGO)_\n` +
        `- !ranking\n` +
        `- !rank-geral\n` +
        `- !rank-copa\n` +
        `- !estat  _(estatística da rodada da Copa)_\n` +
        `\n` +
        (interacaoOn
            ? `⊷「 🕹️ Interação 」⊷\n` +
              `- .penalti @fulano  _(o marcado responde 1, 2 ou 3)_\n` +
              `- !quiz @fulano  _(5 perguntas de futebol, quem acertar mais leva XP)_\n` +
              `- !forca  _(o grupo todo joga — chute com !forca a)_\n` +
              `- !xp  _(ranking de XP do grupo)_\n` +
              `_(um jogo por vez no grupo)_\n`
            : `⊷「 🕹️ Interação 」⊷\n` +
              `_desligada neste grupo pelo administrador_\n`) +
        `\n` +
        `⊷「 🔧 Administradores 」⊷\n` +
        `- !add-camp <número>\n` +
        `- !del-camp <número>\n` +
        `- !add-time <número>\n` +
        `- !del-time <número>\n` +
        `- !registrados\n` +
        `- !games on|off  _(liga/desliga os jogos de interação)_\n`
    );
};

export { _todosAbortarTs, start, compareTeamsAndLog, clearChats, getMenuOptions };
