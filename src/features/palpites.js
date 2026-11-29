import { addAlert } from '../dashboard/estado.js';
import { dbGrupos, dbPalpites, dbRodadas, grupoBloqueado } from '../core/db.js';
import { withPalpitesMutex } from '../core/filas.js';
import { canonicalRankingId, consolidarRankingsEPersistir, consolidarRankingsNoDisco, mesclarRankingPorIdentidade } from '../core/identidade.js';
import { getRandomDelay } from '../core/util.js';
import { reverterTime, traduzirTime } from '../dados/futebol.js';
import { COPA_CONFIG, ensureRodadaHoje, jogoEhCopa, jogoKeyCopa, normNomeTime } from './copa.js';
import { grupoSegueCampeonato } from './seguir.js';
import { getJogosHoje, invalidarCacheJogos } from '../flashscore/estado.js';
import { enviarEmBlocos } from '../flashscore/placar.js';
import { getClientForGroup, getRawSendForGroup } from '../whatsapp/sockets.js';

// ============================================================================
// SISTEMA DE PALPITES DE PLACAR
// ============================================================================

// Reconhece TODAS as variações do comando de palpite num único lugar.
//   Prefixo:  ! ou .
//   Palavra "placar": opcional
//   Separador: x ou a (qualquer caixa)
//   Espaços livres em qualquer posição.
// Exemplos aceitos:
//   !placar 2x1 · .placar 2 a 1 · !PLACAR 3X0
//   !2x1 · !2a1 · .2x1 · .2a1
//   ! 1a2 · . 2 x 1
// Normaliza o corpo ANTES de detectar/parsear um palpite. Resolve as causas mais
// comuns de "às vezes não conta o !2x1 / !1a2" (intermitente, depende do teclado):
//  • NFKC: teclados PT-BR trocam "1a" pelo indicador ordinal "1ª" e às vezes usam
//    dígitos de largura fixa. O NFKC desfaz isso (ª→a, º→o, ２→2, etc.).
//  • Remove caracteres invisíveis (zero-width / NBSP) que celulares colam no texto.
// Em "!placar 2x1" a palavra quebra o contexto de autocorreção, por isso essa forma
// quase nunca falha — já as formas curtas (!2x1, !1a2) são as que sofrem.
const normalizarPalpiteBody = (body) => (body || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
    .trim();

// Separador entre os dois placares: x / a / × (sinal de multiplicação) / * / : / - .
// Cobre o que aparece por autocorreção ou costume do usuário (2x1, 2a1, 2×1, 2:1, 2-1).
const PALPITE_REGEX = /^[!.]\s*(?:placar\s*)?(\d+)\s*[xa×*:\-]\s*(\d+)\b/i;

// true se o corpo da mensagem é um comando de palpite em qualquer forma aceita
const ehPalpiteComando = (body) => PALPITE_REGEX.test(normalizarPalpiteBody(body));

// Extrai { casa, visitante } do comando de palpite, ou null se não casar
const parsePalpite = (body) => {
    const m = normalizarPalpiteBody(body).match(PALPITE_REGEX);
    if (!m) return null;
    return { casa: parseInt(m[1], 10), visitante: parseInt(m[2], 10) };
};

const registrarPalpite = async (client, message) => {
    try {
        // Verifica se é resposta a uma mensagem
        if (!message.quotedMsg) {
            await client.reply(message.from, `⊷「 🎯 Palpite 」⊷\n\n❌ Responda a mensagem de *INFO PRÉ-JOGO* com:\n- !placar 2x1`, message.id.toString());
            return;
        }

        // Verifica se a mensagem citada é uma INFO PRÉ-JOGO do bot
        const quotedBody = message.quotedMsg.body || '';
        if (!quotedBody.includes('INFO PRÉ-JOGO')) {
            await client.reply(message.from, `⊷「 🎯 Palpite 」⊷\n\n❌ Responda a uma mensagem de *INFO PRÉ-JOGO* do bot.`, message.id.toString());
            return;
        }

        // Extrai o placar do comando — aceita !placar 2x1, .placar 2 a 1, !2x1, .2a1, ! 1a2, etc.
        const palpite = parsePalpite(message.body);
        if (!palpite) {
            await client.reply(message.from, `⊷「 🎯 Palpite 」⊷\n\n❌ Formato inválido.\n- Use: *!placar 2x1* ou *!2x1*`, message.id.toString());
            return;
        }

        const placarCasa = palpite.casa;
        const placarVisitante = palpite.visitante;

        // Extrai os times da mensagem citada
        const teamMatch = quotedBody.match(/_(.+?)\s+x\s+(.+?)_/);
        if (!teamMatch) {
            await client.reply(message.from, '❌ Não foi possível identificar os times na mensagem.', message.id.toString());
            return;
        }

        // Reverte eventual tradução PT-BR → EN: a mensagem exibe o nome traduzido,
        // mas a busca do jogo e a chave de palpite usam sempre o nome em inglês.
        const timeCasa = reverterTime(teamMatch[1].trim());
        const timeVisitante = reverterTime(teamMatch[2].trim());

        // Busca o jogo via cache (evita leitura de disco a cada !placar)
        let jogoHoje = (await getJogosHoje()).find(j =>
            j.timeCasa === timeCasa && j.timeVisitante === timeVisitante
        );

        // Se não encontrou no cache, invalida e tenta novamente com leitura fresca do disco
        if (!jogoHoje) {
            invalidarCacheJogos();
            jogoHoje = (await getJogosHoje()).find(j =>
                j.timeCasa === timeCasa && j.timeVisitante === timeVisitante
            );
        }

        if (!jogoHoje) {
            console.warn(`⚠️ Jogo não encontrado para palpite: "${timeCasa}" x "${timeVisitante}"`);
            await client.reply(message.from, `⊷「 🎯 Palpite 」⊷\n\n❌ Partida não encontrada, talvez já esteja finalizada.`, message.id.toString());
            return;
        }

        // Verifica se o jogo já começou
        const agora = new Date();
        const [horaJogo, minutoJogo] = jogoHoje.horario.split(':').map(Number);
        const dataJogo = new Date();
        dataJogo.setHours(horaJogo, minutoJogo, 0, 0);

        if (agora >= dataJogo) {
            await client.reply(message.from, `⊷「 🎯 Palpite 」⊷\n\n❌ A partida já começou!\n- Palpites só são aceitos antes do apito inicial.`, message.id.toString());
            return;
        }

        // Coleta os dados antes de entrar no mutex
        const groupId = message.from;
        const userId = message.author;
        // notifyName pode vir como caractere invisível (braille-blank U+2800, zero-width,
        // NBSP) — alguns usuários usam isso como "nome". Nesse caso o "👤 ⠀" fica quebrado;
        // caímos pro número do autor pra a confirmação ficar legível.
        const nomeVisivel = (message.notifyName || '').replace(/[⠀​-‍﻿ \s]/g, '');
        const numeroAutor = (typeof userId === 'string' ? userId.split('@')[0].replace(/[^0-9]/g, '') : '');
        const nomeUsuario = nomeVisivel ? message.notifyName.trim() : (numeroAutor || 'Desconhecido');
        const jogoKey = `${timeCasa}_x_${timeVisitante}_${jogoHoje.horario}`;

        // Registra o palpite dentro do mutex global para evitar race condition
        // entre grupos processando !placar ao mesmo tempo no mesmo arquivo JSON
        // Nota: dbPalpites.read() removido — todo write passa por este mesmo mutex
        // neste mesmo processo, então o db.data em memória é sempre o estado atual.
        let totalPalpites = 0;
        let jaTinhaPalpite = false; // true se o usuário já havia palpitado neste jogo (edição)
        await withPalpitesMutex(async () => {

            if (!dbPalpites.data.palpites[groupId]) {
                dbPalpites.data.palpites[groupId] = {};
            }

            if (!dbPalpites.data.palpites[groupId][jogoKey]) {
                dbPalpites.data.palpites[groupId][jogoKey] = {
                    timeCasa,
                    timeVisitante,
                    horario: jogoHoje.horario,
                    campeonato: jogoHoje.campeonato,
                    pais: jogoHoje.pais,
                    palpites: {},
                    resolvido: false,
                    resultadoFinal: null
                };
            }

            // Detecta se é um palpite novo (não conta recontagem em cima de troca de placar)
            const palpiteJaExistia = !!dbPalpites.data.palpites[groupId][jogoKey].palpites[userId];
            jaTinhaPalpite = palpiteJaExistia;

            // Salva (sobrescreve se já existia palpite do mesmo usuário)
            dbPalpites.data.palpites[groupId][jogoKey].palpites[userId] = {
                nome: nomeUsuario,
                placarCasa,
                placarVisitante,
                timestamp: Date.now()
            };

            await dbPalpites.write();
            totalPalpites = Object.keys(dbPalpites.data.palpites[groupId][jogoKey].palpites).length;

            // Contabiliza na rodada da Copa (todos os grupos): total de palpites + grupos participantes
            if (jogoEhCopa(jogoHoje.campeonato)) {
                const rodada = ensureRodadaHoje();
                if (!palpiteJaExistia) rodada.totalPalpites++;
                if (!rodada.gruposParticipantes) rodada.gruposParticipantes = {};
                rodada.gruposParticipantes[groupId] = true; // idempotente (Set de grupos)
                await dbRodadas.write();
            }
        });

        // Neste ponto o palpite JÁ está salvo de forma durável (write dentro do mutex).
        // Logamos o sucesso ANTES da confirmação para que o log reflita o que foi
        // realmente gravado — mesmo que o reply abaixo falhe por rate limit do WhatsApp.
        console.log(`🎯 Palpite registrado: ${nomeUsuario} → ${timeCasa} ${placarCasa}x${placarVisitante} ${timeVisitante} (grupo: ${groupId})`);

        // Confirmação é best-effort: o palpite não pode falhar, mas a resposta no grupo
        // pode (rate limit / blip de conexão). Se falhar, NÃO tratamos como erro nem
        // pedimos para repetir — apenas avisamos no log. Uma retentativa curta cobre blips.
        const textoConfirmacao = `⊷「 🎯 Palpite ${jaTinhaPalpite ? 'Editado' : 'Registrado'} 」⊷\n\n${traduzirTime(timeCasa)} *${placarCasa}* x *${placarVisitante}* ${traduzirTime(timeVisitante)}\n\n- 👤 ${nomeUsuario}\n- 📊 ${totalPalpites} palpite(s) no grupo`;
        try {
            await client.reply(message.from, textoConfirmacao, message.id.toString());
        } catch (replyErr) {
            await new Promise(r => setTimeout(r, 800));
            try {
                await client.reply(message.from, textoConfirmacao, message.id.toString());
            } catch (replyErr2) {
                console.warn(`⚠️ Palpite SALVO, mas confirmação no grupo falhou (${nomeUsuario}, grupo ${groupId}): ${replyErr2.message}`);
            }
        }

    } catch (error) {
        console.error('❌ Erro ao registrar palpite:', error);
        try { await client.reply(message.from, '❌ Erro ao registrar palpite. Tente novamente.', message.id.toString()); } catch {}
    }
};

async function resolverPalpitesJogo(jogoFinalizado) {
    try {
        const placarFinalCasa = parseInt(jogoFinalizado.placarCasa, 10);
        const placarFinalVisitante = parseInt(jogoFinalizado.placarVisitante, 10);

        // Coleta mensagens a enviar fora do mutex (envio de rede não deve bloquear o mutex)
        const mensagensParaEnviar = [];

        // Se o jogo finalizado é da Copa, registra na rodada do dia
        const ehCopaJogo = jogoEhCopa(jogoFinalizado.campeonato);
        let rodadaCopa = null;

        await withPalpitesMutex(async () => {
            // Antes de creditar: palpite gravado como @lid cujo número já se
            // conhece passa para a chave do número, e o ponto vai para a
            // entrada certa em vez de abrir/alimentar uma duplicata.
            consolidarRankingsNoDisco();

            if (ehCopaJogo) {
                rodadaCopa = ensureRodadaHoje();
                // Marca este jogo como finalizado na rodada (controle do "último jogo do dia")
                rodadaCopa.jogosFinalizados[jogoKeyCopa(jogoFinalizado.timeCasa, jogoFinalizado.timeVisitante)] = true;
                const campId = `${jogoFinalizado.campeonato}|${jogoFinalizado.pais || ''}`;
                if (!rodadaCopa.campeonatos.includes(campId)) rodadaCopa.campeonatos.push(campId);
            }

            // Acumuladores da estatística POR JOGO (somados em todos os grupos deste jogo)
            let jogoStatPalpites = 0;
            let jogoStatAcertos = 0;
            const jogoStatGrupos = new Set();
            const jogoStatPlacares = {}; // "2x1" -> quantos palpitaram esse placar

            // Itera sobre todos os grupos
            for (const groupId of Object.keys(dbPalpites.data.palpites)) {
                // Busca o jogo neste grupo (match pelos nomes dos times, normalizado:
                // sem acento/caixa/espaços extras). O nome do palpite vem da agenda
                // (banco `hoje`) e o do jogo finalizado vem da página ao vivo — normalizar
                // evita que pequenas divergências de formatação deixem de contabilizar.
                const casaFin = normNomeTime(jogoFinalizado.timeCasa);
                const visitFin = normNomeTime(jogoFinalizado.timeVisitante);
                let jogoKey = null;
                for (const key of Object.keys(dbPalpites.data.palpites[groupId])) {
                    const jogoData = dbPalpites.data.palpites[groupId][key];
                    if (normNomeTime(jogoData.timeCasa) === casaFin &&
                        normNomeTime(jogoData.timeVisitante) === visitFin &&
                        !jogoData.resolvido) {
                        jogoKey = key;
                        break;
                    }
                }

                if (!jogoKey) continue;

                const jogoPalpites = dbPalpites.data.palpites[groupId][jogoKey];
                const palpites = jogoPalpites.palpites;

                if (!palpites || Object.keys(palpites).length === 0) continue;

                // Inicializa ranking do grupo se não existir
                if (!dbPalpites.data.ranking[groupId]) {
                    dbPalpites.data.ranking[groupId] = {};
                }

                // Ranking exclusivo da Copa — só acumula se o jogo for do campeonato configurado
                const ehCopa = jogoEhCopa(jogoPalpites.campeonato);
                if (ehCopa && !dbPalpites.data.rankingCopa[groupId]) {
                    dbPalpites.data.rankingCopa[groupId] = {};
                }

                const acertaram = [];

                // Verifica cada palpite
                for (const [userId, palpite] of Object.entries(palpites)) {
                    // Distribuição de placares deste jogo (para o "placar mais palpitado")
                    const chavePlacar = `${palpite.placarCasa}x${palpite.placarVisitante}`;
                    jogoStatPlacares[chavePlacar] = (jogoStatPlacares[chavePlacar] || 0) + 1;

                    if (!dbPalpites.data.ranking[groupId][userId]) {
                        dbPalpites.data.ranking[groupId][userId] = {
                            nome: palpite.nome,
                            acertos: 0,
                            tentativas: 0
                        };
                    }

                    dbPalpites.data.ranking[groupId][userId].nome = palpite.nome;
                    dbPalpites.data.ranking[groupId][userId].tentativas++;

                    // Espelha a contagem no ranking da Copa quando aplicável
                    if (ehCopa) {
                        if (!dbPalpites.data.rankingCopa[groupId][userId]) {
                            dbPalpites.data.rankingCopa[groupId][userId] = {
                                nome: palpite.nome,
                                acertos: 0,
                                tentativas: 0
                            };
                        }
                        dbPalpites.data.rankingCopa[groupId][userId].nome = palpite.nome;
                        dbPalpites.data.rankingCopa[groupId][userId].tentativas++;
                    }

                    if (palpite.placarCasa === placarFinalCasa && palpite.placarVisitante === placarFinalVisitante) {
                        dbPalpites.data.ranking[groupId][userId].acertos++;
                        if (ehCopa) dbPalpites.data.rankingCopa[groupId][userId].acertos++;
                        acertaram.push(palpite.nome);

                        // Acumula o acerto na rodada da Copa (estatística do dia)
                        if (ehCopa && rodadaCopa) {
                            if (!rodadaCopa.grupos[groupId]) {
                                rodadaCopa.grupos[groupId] = {
                                    nome: dbGrupos.data.grupos[groupId]?.nome || null,
                                    usuarios: {}
                                };
                            }
                            if (!rodadaCopa.grupos[groupId].usuarios[userId]) {
                                rodadaCopa.grupos[groupId].usuarios[userId] = { nome: palpite.nome, acertos: 0 };
                            }
                            rodadaCopa.grupos[groupId].usuarios[userId].nome = palpite.nome;
                            rodadaCopa.grupos[groupId].usuarios[userId].acertos++;
                        }
                    }
                }

                // Acumula a estatística deste jogo (somando todos os grupos)
                jogoStatPalpites += Object.keys(palpites).length;
                jogoStatAcertos += acertaram.length;
                jogoStatGrupos.add(groupId);

                // Marca como resolvido
                jogoPalpites.resolvido = true;
                jogoPalpites.resultadoFinal = { casa: placarFinalCasa, visitante: placarFinalVisitante };

                // Prepara mensagem (não envia dentro do mutex)
                const totalPalpites = Object.keys(palpites).length;
                let mensagemResultado = `⊷「 🏁 Resultado dos Palpites 」⊷\n\n`;
                mensagemResultado += `${traduzirTime(jogoPalpites.timeCasa)} *${placarFinalCasa}* x *${placarFinalVisitante}* ${traduzirTime(jogoPalpites.timeVisitante)}\n\n`;

                if (acertaram.length > 0) {
                    mensagemResultado += `🏆 *Acertaram:*\n`;
                    acertaram.forEach(nome => { mensagemResultado += `- ${nome}\n`; });
                } else {
                    mensagemResultado += `😅 Ninguém acertou o placar exato!\n`;
                }

                mensagemResultado += `\n- 📊 ${totalPalpites} palpite(s)`;
                mensagemResultado += `\n- 🏆 !ranking para ver o placar geral`;

                mensagensParaEnviar.push({ groupId, mensagemResultado });
            }

            // Guarda a estatística DESTE jogo na rodada (para a seção "por partida")
            if (ehCopaJogo && rodadaCopa) {
                if (!rodadaCopa.jogos) rodadaCopa.jogos = {};
                const jkJogo = jogoKeyCopa(jogoFinalizado.timeCasa, jogoFinalizado.timeVisitante);

                // BLINDAGEM CONTRA RE-RESOLUÇÃO (bug dos jogos de madrugada / 1h da manhã):
                // se resolverPalpitesJogo rodar uma 2ª vez para o mesmo jogo (restart do bot,
                // reload do PM2, jogo finalizado re-detectado após a janela de descanso, etc.),
                // todos os grupos já estão `resolvido` e este passe contabiliza 0 palpites /
                // 0 grupos. Sem esta guarda, o overwrite abaixo ZERARIA a estatística boa que
                // o 1º passe já tinha gravado (sintoma: "Holanda 2 x 2 Japão — 0 palpites").
                // Só (re)grava quando ESTE passe realmente contabilizou algo, ou quando ainda
                // não existe estatística para o jogo (1º registro, mesmo que legitimamente 0).
                const jaExiste = !!rodadaCopa.jogos[jkJogo];
                if (jogoStatGrupos.size > 0 || !jaExiste) {
                    // Placar mais palpitado: chave com maior contagem na distribuição
                    let placarTop = '', placarTopQtd = 0;
                    for (const [placar, qtd] of Object.entries(jogoStatPlacares)) {
                        if (qtd > placarTopQtd) { placarTop = placar; placarTopQtd = qtd; }
                    }
                    rodadaCopa.jogos[jkJogo] = {
                        timeCasa: jogoFinalizado.timeCasa,
                        timeVisitante: jogoFinalizado.timeVisitante,
                        placarCasa: placarFinalCasa,
                        placarVisitante: placarFinalVisitante,
                        palpites: jogoStatPalpites,
                        acertos: jogoStatAcertos,
                        grupos: jogoStatGrupos.size,
                        placarMaisPalpitado: placarTop,      // ex.: "2x1"
                        placarMaisPalpitadoQtd: placarTopQtd, // quantos palpitaram esse placar
                    };
                    // Garante que os grupos que palpitaram neste jogo entrem na contagem de
                    // "grupos participantes" da rodada — mesmo que o palpite tenha sido
                    // registrado num dia lógico diferente (jogo de madrugada na virada).
                    if (!rodadaCopa.gruposParticipantes) rodadaCopa.gruposParticipantes = {};
                    for (const gId of jogoStatGrupos) rodadaCopa.gruposParticipantes[gId] = true;
                }
            }

            await dbPalpites.write();

            // Se for jogo da Copa, verifica se foi o último jogo da rodada do dia.
            // "Último" = não há mais jogos da Copa na agenda de hoje sem terem finalizado.
            if (ehCopaJogo && rodadaCopa && !rodadaCopa.enviada) {
                try {
                    const agoraMs = Date.now();
                    const jogosHojeCopa = (await getJogosHoje()).filter(j => jogoEhCopa(j.campeonato));
                    const restantes = jogosHojeCopa.filter(j => {
                        // Já finalizado? não conta como restante
                        if (rodadaCopa.jogosFinalizados[jogoKeyCopa(j.timeCasa, j.timeVisitante)]) return false;
                        // Jogo cujo horário já passou de >4h sem finalizar (cancelado/adiado/erro)
                        // não deve travar o disparo indefinidamente.
                        const [h, m] = (j.horario || '').split(':').map(Number);
                        if (!isNaN(h)) {
                            const kickoff = new Date();
                            kickoff.setHours(h, m || 0, 0, 0);
                            if (agoraMs - kickoff.getTime() > 4 * 60 * 60 * 1000) return false;
                        }
                        return true;
                    });

                    if (restantes.length === 0) {
                        // Último jogo do dia: agenda a estatística para daqui a X minutos
                        rodadaCopa.enviarEm = Date.now() + COPA_CONFIG.minutosEstatistica * 60 * 1000;
                        console.log(`📊 Última partida da rodada ${rodadaCopa.numero} finalizada. Estatística agendada para +${COPA_CONFIG.minutosEstatistica}min.`);
                    } else {
                        // Ainda há jogos da Copa hoje: cancela qualquer disparo pendente
                        rodadaCopa.enviarEm = null;
                    }
                } catch (e) {
                    console.error('❌ Erro ao avaliar último jogo da rodada da Copa:', e.message);
                }
            }

            if (ehCopaJogo) await dbRodadas.write();
        });

        // Envia as mensagens sequencialmente com delay entre cada grupo
        if (mensagensParaEnviar.length > 0) {
            addAlert('palpite', `Resultado de palpites — ${mensagensParaEnviar.length} grupos`);
            for (const { groupId, mensagemResultado } of mensagensParaEnviar) {
                try {
                    const rawSend = getRawSendForGroup(groupId) || getClientForGroup(groupId).sendText.bind(getClientForGroup(groupId));
                    await rawSend(groupId, mensagemResultado);
                    console.log(`🎯 Resultado dos palpites enviado para grupo ${groupId}`);
                } catch (sendError) {
                    console.error(`❌ Erro ao enviar resultado de palpites para grupo ${groupId}:`, sendError);
                }
                await new Promise(r => setTimeout(r, getRandomDelay()));
            }
        }

    } catch (error) {
        console.error('❌ Erro ao resolver palpites:', error);
    }
}

const mostrarRanking = async (client, message) => {
    try {
        const groupId = message.from;

        const rankingGrupoRaw = dbPalpites.data.ranking[groupId];

        if (!rankingGrupoRaw || Object.keys(rankingGrupoRaw).length === 0) {
            await client.reply(message.from, `⊷「 🏆 Ranking 」⊷\n\n❌ Nenhum palpite registrado ainda.\n- Responda um *INFO PRÉ-JOGO* com !placar 2x1`, message.id.toString());
            return;
        }

        // Resolve os LIDs presentes (tabela de contatos do store) e consolida entradas
        // @lid + número da mesma pessoa (não altera o disco).
        await client.resolverLidsParaJid(Object.keys(rankingGrupoRaw).filter(k => k.endsWith('@lid')));
        await consolidarRankingsEPersistir();
        const rankingGrupo = mesclarRankingPorIdentidade(dbPalpites.data.ranking[groupId] || rankingGrupoRaw);

        // Ordena por acertos (desc), depois por tentativas (asc)
        const ranking = Object.entries(rankingGrupo)
            .map(([userId, data]) => ({ userId, ...data }))
            .sort((a, b) => {
                if (b.acertos !== a.acertos) return b.acertos - a.acertos;
                return a.tentativas - b.tentativas;
            })
            .slice(0, 20); // Top 20

        let mensagem = `⊷「 🏆 Ranking de Palpites 」⊷\n\n`;

        ranking.forEach((user) => {
            mensagem += `${user.nome} (${user.acertos})\n`;
        });

        await client.reply(message.from, mensagem, message.id.toString());

    } catch (error) {
        console.error('❌ Erro ao mostrar ranking:', error);
        await client.reply(message.from, '❌ Erro ao exibir ranking. Tente novamente.', message.id.toString());
    }
};

const mostrarRankingGeral = async (client, message) => {
    try {
        const rankingTodos = dbPalpites.data.ranking;

        if (!rankingTodos || Object.keys(rankingTodos).length === 0) {
            await client.reply(message.from, `⊷「 🏆 Ranking Geral 」⊷\n\n❌ Nenhum palpite registrado ainda.`, message.id.toString());
            return;
        }

        // Soma os acertos de todos os usuários de cada grupo
        const rankingGrupos = (await Promise.all(
            Object.entries(rankingTodos).map(async ([groupId, usuarios]) => {
                const totalAcertos = Object.values(usuarios).reduce((sum, u) => sum + (u.acertos || 0), 0);
                let nomeGrupo = dbGrupos.data.grupos[groupId]?.nome;
                if (!nomeGrupo) {
                    try {
                        const clientDoGrupo = getClientForGroup(groupId);
                        const chat = await clientDoGrupo.getChatById(groupId);
                        const candidato = chat.formattedTitle || chat.name || null;
                        // Descarta se for apenas o JID (grupo sem nome em cache)
                        nomeGrupo = (candidato && !candidato.includes('@')) ? candidato : null;
                    } catch (_) {
                        nomeGrupo = null;
                    }
                }
                return { nomeGrupo, totalAcertos };
            })
        ))
            .filter(g => g.totalAcertos > 0 && g.nomeGrupo)
            .sort((a, b) => b.totalAcertos - a.totalAcertos)
            .slice(0, 20);

        if (rankingGrupos.length === 0) {
            await client.reply(message.from, `⊷「 🏆 Ranking Geral 」⊷\n\n❌ Nenhum acerto registrado ainda.`, message.id.toString());
            return;
        }

        let mensagem = `⊷「 🏆 Ranking Geral 」⊷\n\n`;
        rankingGrupos.forEach(g => {
            mensagem += `${g.nomeGrupo} (${g.totalAcertos})\n`;
        });

        await client.reply(message.from, mensagem, message.id.toString());

    } catch (error) {
        console.error('❌ Erro ao mostrar ranking geral:', error);
        await client.reply(message.from, '❌ Erro ao exibir ranking geral. Tente novamente.', message.id.toString());
    }
};

// Resolve o nome de exibição de um grupo (cache do banco → título do chat)
const resolverNomeGrupo = async (groupId) => {
    let nomeGrupo = dbGrupos.data.grupos[groupId]?.nome;
    if (!nomeGrupo) {
        try {
            const clientDoGrupo = getClientForGroup(groupId);
            const chat = await clientDoGrupo.getChatById(groupId);
            const candidato = chat.formattedTitle || chat.name || null;
            nomeGrupo = (candidato && !candidato.includes('@')) ? candidato : null;
        } catch (_) {
            nomeGrupo = null;
        }
    }
    return nomeGrupo;
};

// Agrupa itens por contagem de acertos (desc) em colocações e monta os "cards"
// de cada lugar. `getLinhas` define o conteúdo de cada entrada da colocação.
const montarLugaresCopa = (itens, getContagem, getLinhas, tituloBold) => {
    const SEP = '------------------------------------------';
    const medalhas = { 1: '🥇', 2: '🥈', 3: '🥉' };

    // Colocações = contagens distintas, da maior para a menor (limitadas)
    const contagens = [...new Set(itens.map(getContagem))]
        .sort((a, b) => b - a)
        .slice(0, COPA_CONFIG.maxLugares);

    let saida = '';
    contagens.forEach((contagem, idx) => {
        const pos = idx + 1;
        const rotuloBase = `${medalhas[pos] || ''}${pos}º Lugar`;
        // Título da colocação sempre em negrito, incluindo a contagem — ex.: *🥇1º Lugar (12)*
        const rotulo = `*${rotuloBase} (${contagem})*`;

        const entradas = itens
            .filter(item => getContagem(item) === contagem)
            .map(getLinhas);

        saida += `╭⊷ ${rotulo}⊷\n`;
        saida += entradas.join(`\n${SEP}\n`);
        saida += `\n╰────────────────\n`;
    });
    return saida;
};

// Renderiza a mensagem do !rank-copa a partir de um rankingCopa + nomes de grupos
// já resolvidos. `grupoAtual`/`meuUserId` = quem deu o comando (para "Membros deste
// grupo" e "Sua Posição"). Retorna a string pronta, ou null se não há acertos.
// Função pura (sem I/O) — reutilizada pelo comando real e pela prévia de teste.
const renderRankingCopa = (rankingCopa, nomesGrupos, grupoAtual, meuUserId) => {
    // Melhores Individuais — cada usuário (com seu grupo) que acertou na Copa
    const individuais = [];
    // Melhores Grupos — soma dos acertos da Copa por grupo
    const grupos = [];

    for (const [groupId, usuarios] of Object.entries(rankingCopa)) {
        const nomeGrupo = nomesGrupos[groupId];
        if (!nomeGrupo) continue;

        let totalGrupo = 0;
        for (const data of Object.values(usuarios)) {
            const acertos = data.acertos || 0;
            totalGrupo += acertos;
            if (acertos > 0) {
                individuais.push({ nome: data.nome, grupo: nomeGrupo, acertos });
            }
        }
        if (totalGrupo > 0) grupos.push({ grupo: nomeGrupo, total: totalGrupo });
    }

    if (individuais.length === 0 && grupos.length === 0) return null;

    // Ordena para que as colocações fiquem da maior para a menor
    individuais.sort((a, b) => b.acertos - a.acertos);
    grupos.sort((a, b) => b.total - a.total);

    // Ranking dos membros do grupo onde o comando foi enviado (aparece primeiro)
    const membrosGrupo = Object.values(rankingCopa[grupoAtual] || {})
        .filter(u => (u.acertos || 0) > 0)
        .sort((a, b) => b.acertos - a.acertos);

    // Posição pessoal de quem deu o comando (aparece no topo, antes de tudo).
    // Posição = ranking de competição padrão: 1 + (quantos têm MAIS acertos).
    const meusAcertos = rankingCopa[grupoAtual]?.[meuUserId]?.acertos || 0;
    let blocoPosicao = '';
    if (meuUserId) {
        if (meusAcertos > 0) {
            // No grupo: só os membros deste grupo
            const acimaNoGrupo = Object.values(rankingCopa[grupoAtual] || {})
                .filter(u => (u.acertos || 0) > meusAcertos).length;
            // Geral: todos os usuários de todos os grupos
            let acimaNoGeral = 0;
            for (const usuarios of Object.values(rankingCopa)) {
                for (const u of Object.values(usuarios)) {
                    if ((u.acertos || 0) > meusAcertos) acimaNoGeral++;
                }
            }
            blocoPosicao = `📍 *Você está em:*\n` +
                           `*${acimaNoGrupo + 1}º* no grupo\n` +
                           `*${acimaNoGeral + 1}º* no ranking geral\n\n`;
        } else {
            blocoPosicao = `📍 _Você ainda não acertou nenhum placar na Copa._\n\n`;
        }
    }

    // Divisor de seção
    const DIV = '━━━━━━━━━━━━━━━━━━';
    const secao = (t) => `${DIV}\n🏆 ${t}\n${DIV}\n\n`;

    let mensagem = `🏆 *RANKING ${COPA_CONFIG.nome.toUpperCase()}* 🏆\n\n`;
    mensagem += blocoPosicao;

    if (membrosGrupo.length > 0) {
        mensagem += secao('Classificação do Grupo');
        mensagem += montarLugaresCopa(membrosGrupo, (u) => u.acertos, (u) => `${u.nome}`, false);
        mensagem += `\n`;
    }

    mensagem += secao('Classificação Geral Individual');
    mensagem += montarLugaresCopa(individuais, (item) => item.acertos, (item) => `${item.nome}\n_${item.grupo}_`, false);
    mensagem += `\n`;

    mensagem += secao('Classificação Geral Grupos');
    mensagem += montarLugaresCopa(grupos, (item) => item.total, (item) => `*${item.grupo}*`, true);

    return mensagem.trimEnd();
};

const mostrarRankingCopa = async (client, message) => {
    try {
        const rankingCopaRaw = dbPalpites.data.rankingCopa || {};

        if (!rankingCopaRaw || Object.keys(rankingCopaRaw).length === 0) {
            await client.reply(message.from, `*${COPA_CONFIG.titulo}*\n\n❌ Nenhum acerto registrado ainda para a Copa.`, message.id.toString());
            return;
        }

        // Resolve os LIDs presentes (tabela de contatos do store) antes de consolidar.
        const lidsCopa = [];
        for (const us of Object.values(rankingCopaRaw)) {
            for (const k of Object.keys(us)) if (k.endsWith('@lid')) lidsCopa.push(k);
        }
        await client.resolverLidsParaJid(lidsCopa);
        await consolidarRankingsEPersistir();

        // Consolida o que ainda restou separado (LIDs sem par conhecido) só para exibição.
        const rankingCopa = Object.fromEntries(
            Object.entries(dbPalpites.data.rankingCopa || rankingCopaRaw).map(([gid, us]) => [gid, mesclarRankingPorIdentidade(us)])
        );

        // Resolve os nomes dos grupos uma única vez
        const nomesGrupos = {};
        await Promise.all(Object.keys(rankingCopa).map(async (groupId) => {
            nomesGrupos[groupId] = await resolverNomeGrupo(groupId);
        }));

        const mensagem = renderRankingCopa(rankingCopa, nomesGrupos, message.from, canonicalRankingId(message.author));
        if (!mensagem) {
            await client.reply(message.from, `*${COPA_CONFIG.titulo}*\n\n❌ Nenhum acerto registrado ainda para a Copa.`, message.id.toString());
            return;
        }

        await client.reply(message.from, mensagem, message.id.toString());

    } catch (error) {
        console.error('❌ Erro ao mostrar ranking da Copa:', error);
        await client.reply(message.from, '❌ Erro ao exibir ranking da Copa. Tente novamente.', message.id.toString());
    }
};

// Monta o TEXTO da estatística agregada de uma rodada da Copa (função pura).
// Só números — não cita nomes de grupos nem de usuários. Reusada pelo envio
// automático e pelo comando !estat.
const renderEstatisticaRodada = (rodada) => {
    // Métricas agregadas
    let totalAcertos = 0;
    let acertadores = 0; // pessoas que cravaram ao menos um placar na rodada
    for (const g of Object.values(rodada.grupos || {})) {
        // Consolida @lid + número da mesma pessoa para não contar acertador 2x.
        for (const u of Object.values(mesclarRankingPorIdentidade(g.usuarios))) {
            const ac = u.acertos || 0;
            totalAcertos += ac;
            if (ac > 0) acertadores++;
        }
    }
    // Soma a partir da estatística POR JOGO (fonte autoritativa pós-resolução). Usamos o
    // MAIOR entre o contador de registro e a soma por jogo: assim a estatística nunca
    // subconta um jogo de madrugada cujos palpites foram registrados num dia lógico
    // diferente do dia em que o jogo foi resolvido (não bate no contador `totalPalpites`).
    let somaPalpitesJogos = 0, somaAcertosJogos = 0;
    for (const j of Object.values(rodada.jogos || {})) {
        somaPalpitesJogos += (j.palpites || 0);
        somaAcertosJogos += (j.acertos || 0);
    }
    const totalPalpites = Math.max(rodada.totalPalpites || 0, somaPalpitesJogos);
    totalAcertos = Math.max(totalAcertos, somaAcertosJogos);
    const gruposParticipantes = Object.keys(rodada.gruposParticipantes || {}).length;
    const jogos = Object.keys(rodada.jogosFinalizados || {}).length;
    const aproveitamento = totalPalpites > 0 ? Math.round((totalAcertos / totalPalpites) * 100) : 0;
    const mediaPorGrupo = gruposParticipantes > 0 ? (totalPalpites / gruposParticipantes).toFixed(1) : '0';

    let msg =
        `🏆 *${COPA_CONFIG.nome}*\n` +
        `*Rodada ${rodada.numero}*\n\n` +
        `⚽ Jogos da rodada: *${jogos}*\n` +
        `🎯 Total de palpites: *${totalPalpites}*\n` +
        `✅ Total de acertos: *${totalAcertos}*\n` +
        `🧑 Acertadores: *${acertadores}*\n` +
        `👥 Grupos participantes: *${gruposParticipantes}*\n` +
        `📊 Aproveitamento: *${aproveitamento}%*\n` +
        `📈 Média de palpites por grupo: *${mediaPorGrupo}*`;

    // Seção por partida (só números — sem nomes de grupos/usuários)
    const jogosLista = Object.values(rodada.jogos || {});
    if (jogosLista.length > 0) {
        msg += `\n\n━━━━━━━━━━━━━━━━━━\n📋 *Estatística por partida*\n━━━━━━━━━━━━━━━━━━`;
        for (const j of jogosLista) {
            const casa = traduzirTime(j.timeCasa);
            const visit = traduzirTime(j.timeVisitante);
            const aprov = (j.palpites || 0) > 0 ? Math.round((j.acertos || 0) / j.palpites * 100) : 0;
            msg += `\n\n⚽ *${casa} ${j.placarCasa} x ${j.placarVisitante} ${visit}*\n`;
            msg += `🎯 Palpites: *${j.palpites || 0}*\n`;
            msg += `✅ Acertos: *${j.acertos || 0}*\n`;
            msg += `👥 Grupos participantes: *${j.grupos || 0}*\n`;
            msg += `📊 Aproveitamento: *${aprov}%*`;
            if (j.placarMaisPalpitado) {
                const pmp = j.placarMaisPalpitado.replace('x', ' x ');
                msg += `\n🔮 Placar mais palpitado: *${pmp}* (${j.placarMaisPalpitadoQtd || 0}x)`;
            }
        }
    }
    return msg;
};

// Monta e ENVIA a estatística agregada de uma rodada para os grupos participantes
// (envio automático ~5min após o último jogo do dia). A mesma mensagem vai a todos.
const enviarEstatisticaRodada = async (rodada) => {
    const msg = renderEstatisticaRodada(rodada);

    // Grupos-alvo: os que seguem a Copa + os que participaram da rodada
    const camposCopa = (rodada.campeonatos || []).map(c => {
        const [camp, pais] = c.split('|');
        return { camp, pais };
    });
    const gruposAlvo = new Set([
        ...Object.keys(rodada.grupos || {}),
        ...Object.keys(rodada.gruposParticipantes || {}),
    ]);
    for (const groupId of Object.keys(dbGrupos.data.grupos)) {
        const grupoInfo = dbGrupos.data.grupos[groupId];
        if (grupoBloqueado(groupId)) continue;
        if (camposCopa.some(({ camp, pais }) => grupoSegueCampeonato(grupoInfo, camp, pais))) {
            gruposAlvo.add(groupId);
        }
    }

    // Envia com o MESMO sistema anti-spam dos gols/FIM (enviarEmBlocos):
    // separa por socket, paralelo ENTRE números mas sequencial DENTRO de cada número,
    // com simulateTyping + 1,5s entre grupos, e suspende grupos que falharem.
    // Nunca dispara tudo de uma vez — protege o número contra ban.
    const lista = [...gruposAlvo];
    console.log(`📊 Enviando estatística da rodada ${rodada.numero} para ${lista.length} grupos (anti-spam)`);
    await enviarEmBlocos(lista, msg, `📊 Estatística rodada ${rodada.numero}`, dbGrupos);
};

// Comando !estat — mostra a estatística da última rodada FECHADA da Copa (sob demanda).
// Pega a rodada mais recente que JÁ TEVE jogos finalizados. Assim, mesmo que hoje já
// exista uma rodada nova em andamento (com palpites mas sem resultados), o comando
// continua mostrando a última rodada COM resultados (ex.: a de ontem).
const mostrarEstatisticaRodada = async (client, message) => {
    try {
        const rodadas = Object.values(dbRodadas.data.rodadas || {});
        const comResultado = rodadas.filter(r => Object.keys(r.jogosFinalizados || {}).length > 0);
        const rodada = comResultado.sort((a, b) => (b.numero || 0) - (a.numero || 0))[0];

        if (!rodada) {
            await client.reply(message.from, `📊 *Estatística da Copa*\n\n❌ Ainda não há estatística de rodada disponível.`, message.id.toString());
            return;
        }

        // Resolve LIDs dos usuários da rodada p/ não contar a mesma pessoa 2x.
        const lidsRodada = [];
        for (const g of Object.values(rodada.grupos || {})) {
            for (const k of Object.keys(g.usuarios || {})) if (k.endsWith('@lid')) lidsRodada.push(k);
        }
        await client.resolverLidsParaJid(lidsRodada);

        await client.reply(message.from, renderEstatisticaRodada(rodada), message.id.toString());
    } catch (error) {
        console.error('❌ Erro ao mostrar estatística da rodada:', error);
        await client.reply(message.from, '❌ Erro ao exibir a estatística. Tente novamente.', message.id.toString());
    }
};

// Verifica periodicamente se há rodada com estatística agendada e já vencida.
// Restart-safe: o disparo é baseado no timestamp `enviarEm` persistido no banco.
async function verificarRodadasParaEnviar() {
    try {
        const agora = Date.now();
        const rodadasParaEnviar = [];

        await withPalpitesMutex(async () => {
            for (const num of Object.keys(dbRodadas.data.rodadas)) {
                const rodada = dbRodadas.data.rodadas[num];
                if (!rodada.enviada && rodada.enviarEm && agora >= rodada.enviarEm) {
                    // Marca como enviada ANTES de disparar para evitar envio duplicado
                    rodada.enviada = true;
                    rodada.enviarEm = null;
                    rodadasParaEnviar.push(JSON.parse(JSON.stringify(rodada)));
                }
            }
            if (rodadasParaEnviar.length > 0) await dbRodadas.write();
        });

        for (const rodada of rodadasParaEnviar) {
            // Só envia se a rodada teve alguma atividade
            if (rodada.totalPalpites > 0 || Object.keys(rodada.grupos).length > 0) {
                addAlert('palpite', `Estatística da rodada ${rodada.numero} da Copa`);
                await enviarEstatisticaRodada(rodada);
            }
        }
    } catch (e) {
        console.error('❌ Erro ao verificar rodadas para enviar:', e.message);
    }
}

// ============================================================================
// LIMPEZA DE PALPITES ANTIGOS
// Remove entradas resolvidas com mais de 1 dia — o ranking NÃO é afetado
// pois fica em dbPalpites.data.ranking (acumulado separadamente)
// ============================================================================
// Prazo de validade de um jogo no banco de palpites, por situação.
//  • Resolvido: 24h. O ranking já contabilizou, a entrada é só histórico.
//  • NÃO resolvido: 3 dias. Um jogo fica sem resolver quando o bot estava fora
//    no fim da partida, o scraper não achou o placar ou a partida foi adiada —
//    e nesse caso ele NUNCA vai resolver sozinho.
//
// Até aqui a limpeza fazia `if (!jogo.resolvido) continue`, isto é: jogo não
// resolvido era imortal. Em produção isso acumulou 758 entradas mortas contra
// 315 vivas — ~70% do arquivo, arrastado em cada gravação de cada !placar de
// cada grupo. Era esse o motivo de o banco de palpites ter chegado a 1,26 MB.
const PALPITE_TTL_RESOLVIDO_MS = 24 * 60 * 60 * 1000;
const PALPITE_TTL_PENDENTE_MS = 3 * 24 * 60 * 60 * 1000;

// Assinatura do ranking: acertos e tentativas de todo mundo, em todos os grupos.
// O ranking é o único dado do bot que não se reconstrói — são meses de acúmulo,
// e ele mora no MESMO arquivo que os palpites descartáveis. A limpeza não
// encosta nele hoje; esta assinatura existe para que, se alguma edição futura
// encostar, a corrupção apareça no log na hora em vez de ser descoberta semanas
// depois, quando nenhum backup diário alcança mais.
const assinaturaRanking = () => {
    const partes = [];
    for (const raiz of [dbPalpites.data.ranking, dbPalpites.data.rankingCopa]) {
        for (const [groupId, usuarios] of Object.entries(raiz || {})) {
            for (const [userId, u] of Object.entries(usuarios || {})) {
                partes.push(`${groupId}|${userId}|${u.acertos || 0}|${u.tentativas || 0}`);
            }
        }
    }
    return partes.sort().join('\n');
};

async function limparPalpitesAntigos() {
    try {
        const agora = Date.now();
        let removidosResolvidos = 0;
        let removidosPendentes = 0;

        await withPalpitesMutex(async () => {
            const palpites = dbPalpites.data.palpites;

            // Cópia de segurança em memória + assinatura, tiradas ANTES de
            // qualquer delete. Custam alguns KB uma vez por dia.
            const assinaturaAntes = assinaturaRanking();
            const rankingAntes = structuredClone(dbPalpites.data.ranking || {});
            const rankingCopaAntes = structuredClone(dbPalpites.data.rankingCopa || {});

            for (const groupId of Object.keys(palpites)) {
                for (const jogoKey of Object.keys(palpites[groupId])) {
                    const jogo = palpites[groupId][jogoKey];

                    // Usa o timestamp mais recente entre os palpites do jogo como referência
                    const timestamps = Object.values(jogo.palpites || {}).map(p => p.timestamp || 0);
                    const maisRecente = timestamps.length > 0 ? Math.max(...timestamps) : 0;

                    const ttl = jogo.resolvido ? PALPITE_TTL_RESOLVIDO_MS : PALPITE_TTL_PENDENTE_MS;
                    if (maisRecente >= agora - ttl) continue;

                    delete palpites[groupId][jogoKey];
                    if (jogo.resolvido) removidosResolvidos++; else removidosPendentes++;
                }

                // Remove o grupo se ficou sem jogos
                if (Object.keys(palpites[groupId]).length === 0) {
                    delete palpites[groupId];
                }
            }

            // Trava: nenhuma limpeza pode alterar o ranking. Se alterou, é bug —
            // restaura da cópia e grava o estado íntegro, em vez de persistir a
            // perda ou abortar deixando a corrupção viva na memória (o próximo
            // !placar a gravaria do mesmo jeito).
            if (assinaturaRanking() !== assinaturaAntes) {
                dbPalpites.data.ranking = rankingAntes;
                dbPalpites.data.rankingCopa = rankingCopaAntes;
                console.error(
                    '🚨 LIMPEZA DE PALPITES ALTEROU O RANKING — restaurado da cópia em memória. ' +
                    'Isto é um bug: a limpeza só pode mexer em dbPalpites.data.palpites.'
                );
            }

            if (removidosResolvidos + removidosPendentes > 0) await dbPalpites.write();
        });

        console.log(
            `🧹 Limpeza de palpites: ${removidosResolvidos + removidosPendentes} jogo(s) removido(s) ` +
            `(${removidosResolvidos} resolvidos, ${removidosPendentes} nunca resolvidos)`
        );
    } catch (err) {
        console.error('❌ Erro na limpeza de palpites:', err.message);
    }
}

export { normalizarPalpiteBody, PALPITE_REGEX, ehPalpiteComando, parsePalpite, registrarPalpite, resolverPalpitesJogo, mostrarRanking, mostrarRankingGeral, resolverNomeGrupo, montarLugaresCopa, renderRankingCopa, mostrarRankingCopa, renderEstatisticaRodada, enviarEstatisticaRodada, mostrarEstatisticaRodada, verificarRodadasParaEnviar, PALPITE_TTL_RESOLVIDO_MS, PALPITE_TTL_PENDENTE_MS, assinaturaRanking, limparPalpitesAntigos };
