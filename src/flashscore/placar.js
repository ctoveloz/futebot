import { addAlert } from '../dashboard/estado.js';
import { dbGrupos, grupoBloqueado, salvarGrupos } from '../core/db.js';
import { SUPER_ADMIN } from '../core/identidade.js';
import { getRandomDelay, jitterEntreGrupos } from '../core/util.js';
import { traduzirTime } from '../dados/futebol.js';
import { campeonatoDisplay } from '../features/copa.js';
import { resolverPalpitesJogo } from '../features/palpites.js';
import { campeonatoMatch, grupoSegueCampeonato, grupoSegueTimes } from '../features/seguir.js';
import { campeonatosPinned } from './estado.js';
import { aguardarSocketDoGrupo, ehErroDeConexao, ehErroSemAcesso, getClientForGroup, getRawSendForGroup, suspenderSeSemAcesso } from '../whatsapp/sockets.js';

// Function to extract game data with stable IDs - ADAPTADO PARA FLASHSCORE
async function extrairDadosDosJogos(page) {
    try {
        // Verifica se está no FlashScore antes de executar
        if (!page.url().includes('flashscore.com')) {
            return [];
        }

        const jogos = await page.evaluate(() => {
            const jogosExtraidos = [];

            // PASSO 1: Extrair campeonatos "pinned"
            const pinnedLeagues = new Set();
            const pinnedItems = document.querySelectorAll('#my-leagues-list .leftMenu__item');

            pinnedItems.forEach(item => {
                const titleAttr = item.getAttribute('title');
                if (titleAttr) {
                    const parts = titleAttr.split(': ');
                    if (parts.length === 2) {
                        const country = parts[0].trim();
                        const leagueName = parts[1].trim();
                        pinnedLeagues.add(`${leagueName}|${country}`);
                    }
                }
            });

            // Variável para rastrear o campeonato atual
            let currentLeague = '';
            let currentCategory = '';

            // Percorre todos os elementos da página para pegar jogos E headers de campeonato
            const allElements = document.querySelectorAll('.headerLeague__wrapper, .event__match[data-event-row="true"]');

            allElements.forEach((element) => {
                try {
                    // Se é um header de campeonato, atualiza o campeonato atual
                    if (element.classList.contains('headerLeague__wrapper')) {
                        const leagueName = element.querySelector('.headerLeague__title-text');
                        const categoryName = element.querySelector('.headerLeague__category-text');

                        if (leagueName) currentLeague = leagueName.textContent.trim();
                        if (categoryName) currentCategory = categoryName.textContent.trim();
                        return;
                    }

                    // Se é um jogo, processa
                    if (element.classList.contains('event__match')) {
                        const gameId = element.getAttribute('id');

                        const isLive = element.classList.contains('event__match--live');
                        const isScheduled = element.classList.contains('event__match--scheduled');

                        if (!isLive && !isScheduled) return;

                        const timeCasa = element.querySelector('.event__homeParticipant [class*="wcl-name"]')?.textContent.trim();
                        const timeVisitante = element.querySelector('.event__awayParticipant [class*="wcl-name"]')?.textContent.trim();

                        if (!timeCasa || !timeVisitante) return;

                        let placarCasa = '-', placarVisitante = '-';
                        let goalHighlight = false, homeScoreHighlighted = false, awayScoreHighlighted = false;
                        if (isLive) {
                            const homeScoreEl = element.querySelector('[data-side="1"][data-testid="wcl-tableScore"]');
                            const awayScoreEl = element.querySelector('[data-side="2"][data-testid="wcl-tableScore"]');
                            placarCasa = homeScoreEl?.textContent.trim() || '0';
                            placarVisitante = awayScoreEl?.textContent.trim() || '0';
                            goalHighlight = element.classList.contains('highlighted');
                            homeScoreHighlighted = homeScoreEl?.getAttribute('data-highlighted') === 'true';
                            awayScoreHighlighted = awayScoreEl?.getAttribute('data-highlighted') === 'true';
                        }

                        let minuto = '';
                        if (isLive) {
                            const minutoElement = element.querySelector('.event__stage--block');
                            minuto = minutoElement ? minutoElement.textContent.trim().replace(/\s/g, '').replace(/&nbsp;/g, '') : '';
                        } else if (isScheduled) {
                            const horarioElement = element.querySelector('.event__time');
                            minuto = horarioElement ? horarioElement.textContent.trim() : '';
                        }

                        const imgCasa = element.querySelector('.event__homeParticipant img');
                        const imgVisitante = element.querySelector('.event__awayParticipant img');

                        let idImgCasa = '', idImgVisitante = '';

                        if (imgCasa && imgCasa.src) {
                            const altCasa = imgCasa.getAttribute('alt');
                            idImgCasa = altCasa ? altCasa.replace(/\s/g, '-').toLowerCase() : timeCasa.replace(/\s/g, '-').toLowerCase();
                        }

                        if (imgVisitante && imgVisitante.src) {
                            const altVisitante = imgVisitante.getAttribute('alt');
                            idImgVisitante = altVisitante ? altVisitante.replace(/\s/g, '-').toLowerCase() : timeVisitante.replace(/\s/g, '-').toLowerCase();
                        }

                        if (!idImgCasa) idImgCasa = timeCasa.replace(/\s/g, '-').toLowerCase();
                        if (!idImgVisitante) idImgVisitante = timeVisitante.replace(/\s/g, '-').toLowerCase();

                        const campeonato = currentLeague || 'Campeonato não identificado';
                        const pais = currentCategory || 'País não identificado';

                        // FILTRO: Verifica se o jogo pertence a um campeonato PINNED
                        const campeonatoMatch = (camp1, camp2) => {
                            const extrairPrincipal = (nome) => nome.split('-')[0].split('–')[0].trim();
                            return extrairPrincipal(camp1).toLowerCase() === extrairPrincipal(camp2).toLowerCase();
                        };

                        let pertencePinned = false;
                        for (const pinned of pinnedLeagues) {
                            const [pinnedLeague, pinnedCountry] = pinned.split('|');
                            // País comparado sem distinção de caixa: o menu lateral pode
                            // trazer "World" e o header "WORLD" (Copa do Mundo). Sem isso,
                            // os jogos da Copa seriam descartados do monitor ao vivo.
                            if (pinnedCountry.toLowerCase() === pais.toLowerCase() && campeonatoMatch(pinnedLeague, campeonato)) {
                                pertencePinned = true;
                                break;
                            }
                        }

                        if (!pertencePinned) return;

                        jogosExtraidos.push({
                            id: gameId,
                            timeCasa,
                            timeVisitante,
                            placarCasa,
                            placarVisitante,
                            idImgCasa,
                            idImgVisitante,
                            minuto,
                            campeonato,
                            pais,
                            horario: minuto,
                            isLive,
                            isScheduled,
                            goalHighlight,
                            homeScoreHighlighted,
                            awayScoreHighlighted
                        });
                    }
                } catch (error) {
                    // Silencia erros individuais de elementos
                }
            });

            return {
                jogos: jogosExtraidos,
                pinned: Array.from(pinnedLeagues)
            };
        });

        // Atualiza a variável global com os campeonatos pinned
        campeonatosPinned.splice(0, Infinity, ...(jogos.pinned || []));

        return jogos.jogos;
    } catch (error) {
        console.error('Erro ao extrair dados dos jogos:', error);
        // Notifica o administrador sobre o erro
        getClientForGroup(null)?.sendText(SUPER_ADMIN, `Erro ao extrair jogos: ${error.message}`).catch(() => {});
        return [];
    }
}

// Função para formatar os nomes dos times
function formatTeamName(teamName) {
    return teamName.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ /g, '-');
}

const sentMessages = {}; // Store last sent messages
const jogosPendentesFim = {}; // Armazena jogos que podem ter finalizado (primeira confirmação)
const pendingAnulados = {}; // Armazena quedas de placar não-zero aguardando confirmação (gol anulado)

// Envia mensagem para uma lista de grupos, processando os sockets em paralelo.
// Dentro de cada socket os grupos são enviados sequencialmente com delay anti-spam.
// Ao final, se houver falhas, notifica o SUPER_ADMIN com um resumo.
async function enviarEmBlocos(groupIds, message, contexto = '', dbGrupos = null) {
    const falhas = [];
    const DELAY_ENTRE_GRUPOS = 1500;

    // Separa grupos por socket para processar em paralelo.
    // Buckets dinâmicos: suporta qualquer socketId (1, 2, 3, ...), não só 1 e 2.
    const gruposPorSocket = {};
    for (const groupId of groupIds) {
        const socketId = dbGrupos?.data?.grupos?.[groupId]?.socketId ?? 1;
        (gruposPorSocket[socketId] ||= []).push(groupId);
    }

    const enviarFilaSocket = async (lista) => {
        // Uma vez constatado que o número desta fila não volta, os grupos
        // seguintes não repetem a espera: 6 grupos num socket morto custariam
        // 2 min de broadcast parado à toa (as outras filas rodam em paralelo,
        // mas esta seguraria os alertas dela por nada).
        let socketDesistiu = false;

        for (const groupId of lista) {
            if (grupoBloqueado(groupId)) continue;

            // Socket DONO do grupo — vai no log e no resumo do admin. Sem ele,
            // "client is not connected" não dizia QUAL número está fora do ar.
            const socketId = dbGrupos?.data?.grupos?.[groupId]?.socketId ?? 1;
            let jaEsperouReconexao = false;

            while (true) {
                const clientG = getClientForGroup(groupId);
                const rawSend = getRawSendForGroup(groupId) || clientG.sendText.bind(clientG);

                try {
                    try { await clientG.simulateTyping(groupId, true); } catch {}
                    // 500ms cravado em todo envio é uma assinatura tão fixa
                    // quanto o delay entre grupos — reusa a mesma curva das
                    // respostas (400–1500ms).
                    await new Promise(r => setTimeout(r, getRandomDelay()));
                    try { await clientG.simulateTyping(groupId, false); } catch {}
                    await rawSend(groupId, message);
                    // Envio bem-sucedido: remove suspensão caso existisse
                    if (dbGrupos?.data?.grupos?.[groupId]?.suspenso) {
                        delete dbGrupos.data.grupos[groupId].suspenso;
                        await salvarGrupos();
                        console.log(`✅ Grupo reativado automaticamente: ${groupId}`);
                    }
                } catch (err) {
                    // O dono do grupo no banco pode não ser quem tentou enviar:
                    // socket fora do ar faz a rota cair no sock1. Sem os dois no
                    // log, "[Sock2] falhou" dava a entender que o número que nem
                    // subiu ainda estava sendo usado.
                    const socketEnvio = clientG?._socketId ?? socketId;
                    const rotulo = socketEnvio === socketId
                        ? `Sock${socketId}`
                        : `Sock${socketId}→enviado pelo Sock${socketEnvio}`;

                    // Queda de socket: espera o watchdog religar e tenta UMA vez.
                    // Se o número morreu de vez (401 sem snapshot, número perdido),
                    // a espera vence e cai na falha normal abaixo.
                    if (ehErroDeConexao(err) && !jaEsperouReconexao && !socketDesistiu) {
                        jaEsperouReconexao = true;
                        console.warn(`🔌 [${rotulo}] Socket fora do ar no envio para ${groupId} — aguardando reconexão...`);
                        if (await aguardarSocketDoGrupo(groupId)) {
                            console.log(`🔁 [${rotulo}] Reconectou — reenviando para ${groupId}`);
                            continue;
                        }
                        socketDesistiu = true;
                        console.error(`🛑 [${rotulo}] Não reconectou a tempo — desistindo deste número neste envio.`);
                    }

                    console.error(`❌ [${rotulo}] Falha ao enviar para grupo ${groupId}: ${err.message}`);
                    falhas.push({ groupId, erro: err.message, socketId, socketEnvio });

                    // Suspende o grupo em vez de deletar — dados preservados, reativa sozinho quando o bot voltar.
                    // Erro de conexão NUNCA suspende: o problema é o número, não o grupo.
                    await suspenderSeSemAcesso(groupId, err);
                }
                break;
            }
            await new Promise(r => setTimeout(r, jitterEntreGrupos(DELAY_ENTRE_GRUPOS)));
        }
    };

    // Todos os sockets enviam simultaneamente, cada um em sequência dentro do seu número
    await Promise.all(
        Object.values(gruposPorSocket).map(enviarFilaSocket)
    );

    // Falha de acesso já virou suspensão automática — não precisa acordar o admin.
    const falhasRelevantes = falhas.filter(f => !ehErroSemAcesso(f.erro));

    if (falhasRelevantes.length > 0) {
        const linhasFalhas = falhasRelevantes.slice(0, 10).map(f => {
            const rota = f.socketEnvio && f.socketEnvio !== f.socketId
                ? `sock ${f.socketId}→${f.socketEnvio}`
                : `sock ${f.socketId ?? '?'}`;
            return `• \`${f.groupId}\` (${rota})\n  _${f.erro}_`;
        });
        if (falhasRelevantes.length > 10) linhasFalhas.push(`_...e mais ${falhasRelevantes.length - 10} grupos_`);

        const resumo = [
            `⚠️ *Falha ao enviar notificações*`,
            contexto ? `📌 ${contexto}` : null,
            ``,
            `*${falhasRelevantes.length}/${groupIds.length} grupos falharam:*`,
            ...linhasFalhas,
        ].filter(l => l !== null).join('\n');

        try {
            await getClientForGroup(null).sendText(SUPER_ADMIN, resumo);
        } catch (e) {
            console.error(`❌ Não foi possível notificar SUPER_ADMIN sobre falhas: ${e.message}`);
        }
    }
}

// Filtra grupos e dispara o envio do alerta de gol (reutilizado pelo caminho rápido via highlight)
function _dispararAlertaGol(dbGrupos, jogo, messageText, scoreKey) {
    const currentPlacarCasa = parseInt(jogo.placarCasa, 10);
    const currentPlacarVisitante = parseInt(jogo.placarVisitante, 10);
    const currentTime = Date.now();

    const groupIds = Object.keys(dbGrupos.data.grupos).filter(groupId => {
        const grupoInfo = dbGrupos.data.grupos[groupId];
        // enviarEmBlocos também pula bloqueados, mas filtrar aqui evita registrar
        // em sentMessages um placar que nunca foi enviado.
        if (grupoBloqueado(groupId)) return false;
        if (!grupoSegueCampeonato(grupoInfo, jogo.campeonato, jogo.pais) &&
            !grupoSegueTimes(grupoInfo, jogo.timeCasa, jogo.timeVisitante)) return false;

        const teamKey = `${jogo.id}-${groupId}`;
        if (!sentMessages[teamKey]) {
            sentMessages[teamKey] = { lastSent: 0, messages: new Set(), lastScore: { casa: 0, visitante: 0 } };
        }

        const lastScore = sentMessages[teamKey].lastScore;
        const isNewScore = (currentPlacarCasa !== lastScore.casa) || (currentPlacarVisitante !== lastScore.visitante);
        if (!isNewScore && (currentTime - sentMessages[teamKey].lastSent <= 60000)) {
            console.log(`🚫 Notificação duplicada bloqueada para grupo ${groupId}: Placar ${scoreKey} já foi enviado`);
            return false;
        }
        sentMessages[teamKey].messages.add(scoreKey);
        sentMessages[teamKey].lastSent = currentTime;
        sentMessages[teamKey].lastScore = { casa: currentPlacarCasa, visitante: currentPlacarVisitante };
        if (sentMessages[teamKey].messages.size > 20) {
            const arr = Array.from(sentMessages[teamKey].messages);
            sentMessages[teamKey].messages = new Set(arr.slice(-10));
        }
        return true;
    });

    if (groupIds.length === 0) return;
    console.log(`📤 Enviando notificação de gol para ${groupIds.length} grupos`);
    addAlert('gol', `${jogo.timeCasa} ${jogo.placarCasa}x${jogo.placarVisitante} ${jogo.timeVisitante} — ${groupIds.length} grupos`);
    enviarEmBlocos(groupIds, messageText, `⚽ Gol: ${jogo.timeCasa} ${jogo.placarCasa}x${jogo.placarVisitante} ${jogo.timeVisitante}`, dbGrupos);
}

function verificarPlacarAlterado(dbGrupos, jogo, jogoAnterior) {
    const currentPlacarCasa = parseInt(jogo.placarCasa, 10);
    const previousPlacarCasa = parseInt(jogoAnterior.placarCasa, 10);
    const currentPlacarVisitante = parseInt(jogo.placarVisitante, 10);
    const previousPlacarVisitante = parseInt(jogoAnterior.placarVisitante, 10);

    // Detecção imediata via highlight do FlashScore: quando o DOM marca o gol
    // com data-highlighted="true" no placar, confia nesse score sem esperar estabilizar.
    if (jogo.goalHighlight) {
        if (jogo.homeScoreHighlighted && currentPlacarCasa > previousPlacarCasa) {
            const msg = `⚽ *_Goool!!!_*\n${traduzirTime(jogo.timeCasa)} *${jogo.placarCasa}* X ${jogo.placarVisitante} ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`;
            console.log(`⚡ Gol detectado via highlight (imediato): ${jogo.timeCasa} ${jogo.placarCasa}x${jogo.placarVisitante}`);
            Object.keys(pendingAnulados).forEach(k => { if (k.startsWith(jogo.id)) delete pendingAnulados[k]; });
            _dispararAlertaGol(dbGrupos, jogo, msg, `${currentPlacarCasa}-${currentPlacarVisitante}`);
            return;
        }
        if (jogo.awayScoreHighlighted && currentPlacarVisitante > previousPlacarVisitante) {
            const msg = `⚽ *_Goool!!!_*\n${traduzirTime(jogo.timeCasa)} ${jogo.placarCasa} X *${jogo.placarVisitante}* ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`;
            console.log(`⚡ Gol detectado via highlight (imediato): ${jogo.timeCasa} ${jogo.placarCasa}x${jogo.placarVisitante}`);
            Object.keys(pendingAnulados).forEach(k => { if (k.startsWith(jogo.id)) delete pendingAnulados[k]; });
            _dispararAlertaGol(dbGrupos, jogo, msg, `${currentPlacarCasa}-${currentPlacarVisitante}`);
            return;
        }
    }

    // Tratamento de quedas de placar
    if (currentPlacarCasa < previousPlacarCasa || currentPlacarVisitante < previousPlacarVisitante) {
        const casaDrop = previousPlacarCasa - currentPlacarCasa;
        const visitanteDrop = previousPlacarVisitante - currentPlacarVisitante;

        // Ruído clássico: queda > 1 em qualquer lado — DOM re-renderizando
        if (casaDrop > 1 || visitanteDrop > 1) {
            console.log(`🔍 Queda de placar ignorada (ruído scraper): ${jogo.timeCasa} ${previousPlacarCasa}x${previousPlacarVisitante} → ${currentPlacarCasa}x${currentPlacarVisitante}`);
            return;
        }

        // Queda de exatamente 1: inicia pending com timestamp (jogosAnteriores já aceita o novo score)
        const pendKey = jogo.id;
        if (!pendingAnulados[pendKey]) {
            pendingAnulados[pendKey] = {
                casaDrop, visitanteDrop,
                newCasa: currentPlacarCasa, newVis: currentPlacarVisitante,
                timestamp: Date.now()
            };
            console.log(`⚠️ Possível gol anulado (aguardando 15s): ${jogo.timeCasa} ${previousPlacarCasa}x${previousPlacarVisitante} → ${currentPlacarCasa}x${currentPlacarVisitante}`);
        }
        return;
    }

    // Placar igual ou subiu — verifica se há pending de anulado a confirmar
    const pendKey = jogo.id;
    if (pendingAnulados[pendKey]) {
        const pending = pendingAnulados[pendKey];
        if (currentPlacarCasa === pending.newCasa && currentPlacarVisitante === pending.newVis) {
            // Score continua no mesmo nível — verifica tempo
            if (Date.now() - pending.timestamp >= 15000) {
                delete pendingAnulados[pendKey];
                const anulMsg = pending.casaDrop > 0
                    ? `❌ *_Gol Anulado!_*\n${traduzirTime(jogo.timeCasa)} *${jogo.placarCasa}* X ${jogo.placarVisitante} ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`
                    : `❌ *_Gol Anulado!_*\n${traduzirTime(jogo.timeCasa)} ${jogo.placarCasa} X *${jogo.placarVisitante}* ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`;
                console.log(`❌ Gol anulado confirmado (15s): ${jogo.timeCasa} ${currentPlacarCasa}x${currentPlacarVisitante}`);
                _dispararAlertaGol(dbGrupos, jogo, anulMsg, `anulado-${currentPlacarCasa}-${currentPlacarVisitante}`);
                return;
            }
            // Ainda aguardando os 15s
            return;
        } else {
            // Score mudou para outro valor (novo gol ou recuperação) — cancela pending
            delete pendingAnulados[pendKey];
        }
    }

    let messageText = null;
    if (currentPlacarCasa > previousPlacarCasa) {
        messageText = `⚽ *_Goool!!!_*\n${traduzirTime(jogo.timeCasa)} *${jogo.placarCasa}* X ${jogo.placarVisitante} ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`;
    } else if (currentPlacarVisitante > previousPlacarVisitante) {
        messageText = `⚽ *_Goool!!!_*\n${traduzirTime(jogo.timeCasa)} ${jogo.placarCasa} X *${jogo.placarVisitante}* ${traduzirTime(jogo.timeVisitante)}\n_${campeonatoDisplay(jogo.campeonato, jogo.pais)}_`;
    }

    if (!messageText) return;

    _dispararAlertaGol(dbGrupos, jogo, messageText, `${currentPlacarCasa}-${currentPlacarVisitante}`);
}

/**
 * Função para verificar jogos finalizados e enviar notificação
 * Usa sistema de 2 confirmações para garantir que o jogo realmente terminou
 */
async function verificarJogosFinalizados(dbGrupos, jogosAtuais, jogosAnteriores) {
    // Helper: verifica se um jogo desapareceu de forma natural (≥ 90 minutos jogados ou fase pós-normal)
    const jogoFinalizouNaturalmente = (jogo) => {
        const minutoStr = (jogo.minuto || '').toLowerCase();
        // Fases pós-90min: pênaltis, prorrogação, etc.
        if (/penalt|pen\b|aet|extra.?time|prorroga/i.test(minutoStr)) return true;
        const minutoMatch = jogo.minuto ? jogo.minuto.match(/(\d+)/) : null;
        const minuto = minutoMatch ? parseInt(minutoMatch[1]) : 0;
        return minuto >= 90;
    };

    const jogosDesaparecidos = jogosAnteriores.filter(ja => !jogosAtuais.find(j => j.id === ja.id));

    // PROTEÇÃO CRÍTICA: Se a lista atual está vazia mas havia jogos antes,
    // só aborta se algum jogo desapareceu ANTES dos 90 minutos (indica problema no scraper).
    // Se todos os jogos têm ≥ 90 min, é o fim natural da última partida do dia.
    if (jogosAtuais.length === 0 && jogosAnteriores.length > 0) {
        const algumSemTempo = jogosDesaparecidos.some(j => !jogoFinalizouNaturalmente(j));
        if (algumSemTempo) {
            console.log(`⚠️ Lista de jogos vazia e há jogos com <90min. Provável falha no scraper. Limpando pendentes.`);
            Object.keys(jogosPendentesFim).forEach(jogoId => {
                delete jogosPendentesFim[jogoId];
            });
            return;
        }
        // Todos os jogos têm ≥ 90 min: são as últimas partidas do dia finalizando
        console.log(`⏬ Lista de jogos vazia mas ${jogosDesaparecidos.length} jogo(s) com ≥90min - processando fim natural`);
        // Continua para processar normalmente abaixo
    }

    // PROTEÇÃO ADICIONAL: Se muitos jogos desapareceram de uma vez (>3),
    // só aborta se algum deles tiver < 90 minutos (real problema de scraper).
    // Se todos têm ≥ 90 min, podem ter terminado naturalmente.
    if (jogosDesaparecidos.length > 3) {
        const algumSemTempo = jogosDesaparecidos.some(j => !jogoFinalizouNaturalmente(j));
        if (algumSemTempo) {
            console.log(`⚠️ ${jogosDesaparecidos.length} jogos desapareceram e alguns com <90min. Limpando pendentes.`);
            Object.keys(jogosPendentesFim).forEach(jogoId => {
                delete jogosPendentesFim[jogoId];
            });
            return;
        }
        console.log(`⏬ ${jogosDesaparecidos.length} jogos desapareceram mas todos com ≥90min - processando normalmente`);
    }

    // PARTE 1: Verifica jogos que desapareceram da lista (primeira confirmação)
    jogosAnteriores.forEach(jogoAnterior => {
        const jogoAtual = jogosAtuais.find(j => j.id === jogoAnterior.id);

        // Se o jogo não está mais na lista atual (elemento .fgUtAL desapareceu)
        if (!jogoAtual) {
            const jogoId = jogoAnterior.id;

            // PROTEÇÃO: Só considera finalizado se passou dos 90 minutos ou fase pós-normal (pênaltis, prorrogação)
            if (!jogoFinalizouNaturalmente(jogoAnterior)) {
                console.log(`⚠️ ${jogoAnterior.timeCasa} x ${jogoAnterior.timeVisitante} desapareceu em ${jogoAnterior.minuto} (< 90min) - ignorando`);
                return; // Não adiciona aos pendentes
            }

            // Primeira confirmação: adiciona à lista de pendentes
            if (!jogosPendentesFim[jogoId]) {
                jogosPendentesFim[jogoId] = {
                    jogo: jogoAnterior,
                    timestamp: Date.now(),
                    confirmacoes: 1
                };
                console.log(`⏳ Primeira confirmação de fim (${jogoAnterior.minuto}): ${jogoAnterior.timeCasa} ${jogoAnterior.placarCasa} x ${jogoAnterior.placarVisitante} ${jogoAnterior.timeVisitante}`);
            }
        } else {
            // Se o jogo voltou a aparecer (estava em pendente mas continua ativo), remove dos pendentes
            if (jogosPendentesFim[jogoAnterior.id]) {
                console.log(`🔄 Jogo ${jogoAnterior.timeCasa} x ${jogoAnterior.timeVisitante} voltou a aparecer, removendo dos pendentes`);
                delete jogosPendentesFim[jogoAnterior.id];
            }
        }
    });

    // PARTE 2: Verifica jogos pendentes que ainda não estão na lista atual (segunda confirmação)
    for (const jogoId of Object.keys(jogosPendentesFim)) {
        const jogoAtual = jogosAtuais.find(j => j.id === jogoId);

        // Se o jogo pendente ainda não apareceu na lista atual
        if (!jogoAtual) {
            const pendente = jogosPendentesFim[jogoId];
            pendente.confirmacoes++;

            console.log(`✅ Segunda confirmação de fim (${pendente.confirmacoes}): ${pendente.jogo.timeCasa} ${pendente.jogo.placarCasa} x ${pendente.jogo.placarVisitante} ${pendente.jogo.timeVisitante}`);

            if (pendente.confirmacoes >= 2) {
                // Remove ANTES dos awaits para evitar reprocessamento caso o intervalo dispare durante o envio
                delete jogosPendentesFim[jogoId];

                const foiPenaltis = /penalt|pen\b/i.test(pendente.jogo.minuto || '');
                const sufixo = foiPenaltis ? '\n✅ *Pênaltis*' : '';
                const messageFim = `🏴 *FIM*\n${traduzirTime(pendente.jogo.timeCasa)} ${pendente.jogo.placarCasa} x ${pendente.jogo.placarVisitante} ${traduzirTime(pendente.jogo.timeVisitante)}\n_${campeonatoDisplay(pendente.jogo.campeonato, pendente.jogo.pais)}_${sufixo}`;

                const gruposFim = Object.keys(dbGrupos.data.grupos).filter(groupId => {
                    const grupoInfo = dbGrupos.data.grupos[groupId];
                    if (grupoBloqueado(groupId)) return false;
                    return grupoSegueCampeonato(grupoInfo, pendente.jogo.campeonato, pendente.jogo.pais) ||
                           grupoSegueTimes(grupoInfo, pendente.jogo.timeCasa, pendente.jogo.timeVisitante);
                });
                console.log(`📤 Enviando notificação de fim para ${gruposFim.length} grupos em blocos de 5`);
                addAlert('fim', `${pendente.jogo.timeCasa} ${pendente.jogo.placarCasa}x${pendente.jogo.placarVisitante} ${pendente.jogo.timeVisitante} — ${gruposFim.length} grupos`);
                // Blindagem: um erro no envio do FIM NUNCA pode impedir a contabilização
                // dos palpites. (Bug histórico: o envio quebrava em grupos de socket 3 e
                // abortava o resolverPalpitesJogo, deixando os palpites sem contabilizar.)
                try {
                    await enviarEmBlocos(gruposFim, messageFim, `🏴 Fim: ${pendente.jogo.timeCasa} ${pendente.jogo.placarCasa}x${pendente.jogo.placarVisitante} ${pendente.jogo.timeVisitante}`, dbGrupos);
                } catch (e) {
                    console.error(`❌ Erro ao enviar FIM (contabilização continua mesmo assim): ${e.message}`);
                }

                // Resolver palpites do jogo finalizado (sempre roda, mesmo se o envio falhar)
                await resolverPalpitesJogo(pendente.jogo);
            }
        }
    }

    // Limpeza: remove jogos pendentes há mais de 5 minutos (evita acúmulo)
    const agora = Date.now();
    Object.keys(jogosPendentesFim).forEach(jogoId => {
        if (agora - jogosPendentesFim[jogoId].timestamp > 5 * 60 * 1000) {
            console.log(`🧹 Limpando jogo pendente antigo: ${jogoId}`);
            delete jogosPendentesFim[jogoId];
        }
    });
}

export { extrairDadosDosJogos, formatTeamName, sentMessages, jogosPendentesFim, pendingAnulados, enviarEmBlocos, _dispararAlertaGol, verificarPlacarAlterado, verificarJogosFinalizados };
