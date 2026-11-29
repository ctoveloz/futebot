import { adicionarGrupoIlimitado, listarGruposIlimitados, removerGrupoIlimitado } from './admin.js';
import { COMMANDS, _limparInvisiveis, comecaComComando, ehComando, isGroupAdmin } from './comandos.js';
import { enqueueCommand } from '../core/filas.js';
import { isSuperAdmin } from '../core/identidade.js';
import { ehPalpiteComando, mostrarEstatisticaRodada, mostrarRanking, mostrarRankingCopa, mostrarRankingGeral, registrarPalpite } from '../features/palpites.js';
import { adicionarCampeonato, adicionarTimeSeguido, listarCampeonatosDisponiveis, listarRegistrados, listarTimesSerieA, removerCampeonato, removerTimeSeguido } from '../features/seguir.js';
import { buscarTimeInfo, processarSelecaoInfo } from '../flashscore/busca-time.js';
import { argumentoForca, chutarLetraForca, chutarPalavraForca, ehChuteForca, ehComandoForca, ehLetra, forcaAtivas, forcaNormalizar, iniciarForca } from '../jogos/forca.js';
import { avisarInteracaoDesligada, bloquearSeOutroJogo, configurarInteracao, ehComandoInteracao, interacaoDesligada, jogoJaProcessado } from '../jogos/interacao.js';
import { cobrarPenalti, defenderPenalti, ehComandoPenalti, ehComandoXp, ehRespostaPenalti, mostrarXp } from '../jogos/penalti.js';
import { convidarQuiz, ehComandoQuiz, ehRespostaConviteQuiz, ehRespostaPerguntaQuiz, registrarRespostaQuiz, responderConviteQuiz } from '../jogos/quiz.js';

const handleGroupMessage = async (client, message) => {
    // ── Liga/desliga dos joguinhos (admin) ───────────────────────────────────
    if (ehComandoInteracao(message.body)) {
        try { await configurarInteracao(client, message); }
        catch (err) { console.error('Erro no !games:', err.message); }
        return;
    }

    // ── Joguinhos ────────────────────────────────────────────────────────────
    // Tudo daqui até o fim do bloco da forca mexe em estado compartilhado, então
    // precisa rodar UMA vez por mensagem, mesmo com dois números do bot no grupo.
    const ehJoguinho =
        ehRespostaPenalti(message) || ehComandoPenalti(message.body) ||
        ehRespostaPerguntaQuiz(message) || ehRespostaConviteQuiz(message) ||
        ehComandoQuiz(message.body) ||
        ehChuteForca(message) || ehComandoForca(message.body);
    if (ehJoguinho && jogoJaProcessado(message)) return;

    // Grupo com interação desligada: comando de jogo (e !xp) recebe o aviso;
    // resposta solta (número, letra) nem chega aqui porque não há jogo aberto.
    const ehComandoJoguinho =
        ehComandoPenalti(message.body) || ehComandoQuiz(message.body) ||
        ehComandoForca(message.body) || ehComandoXp(message.body);
    if (ehComandoJoguinho && interacaoDesligada(message.from) && !isSuperAdmin(message)) {
        await avisarInteracaoDesligada(client, message);
        return;
    }

    // ── Pênalti ──────────────────────────────────────────────────────────────
    // A resposta do goleiro ("2") tem que ser lida ANTES do bloco do !info, que
    // captura qualquer número solto citando uma mensagem. Sem esta ordem, o
    // goleiro que responde citando a cobrança cairia no seletor do !info.
    // Pênalti ANTES do quiz: os dois leem número solto, mas o pênalti dura 2 min
    // e o quiz até 4. Quem tem os dois abertos quer resolver o que vence antes —
    // e ehRespostaPenalti só é verdadeiro para 1-3 com cobrança aberta, então na
    // prática o "4" nunca é ambíguo.
    if (ehRespostaPenalti(message)) {
        try {
            await defenderPenalti(client, message);
        } catch (err) {
            console.error('Erro ao resolver pênalti:', err.message);
        }
        return;
    }

    if (ehRespostaPerguntaQuiz(message)) {
        try {
            await registrarRespostaQuiz(client, message);
        } catch (err) {
            console.error('Erro ao registrar resposta do quiz:', err.message);
        }
        return;
    }

    if (ehRespostaConviteQuiz(message)) {
        try {
            await responderConviteQuiz(client, message);
        } catch (err) {
            console.error('Erro ao responder convite do quiz:', err.message);
        }
        return;
    }

    // Chute de letra vem ANTES do comando: enquanto há forca no grupo, uma
    // letra solta é chute, e nenhum outro handler lê mensagem de 1 caractere.
    if (ehChuteForca(message)) {
        try {
            await chutarLetraForca(client, message);
        } catch (err) {
            console.error('Erro no chute da forca:', err.message);
        }
        return;
    }

    if (ehComandoForca(message.body)) {
        try { await client.react(message.id.toString(), '⏳'); } catch {}
        try {
            const tentativa = argumentoForca(message.body);
            if (tentativa && forcaAtivas.get(message.from)?.palavra) {
                // "!forca a" é chute de LETRA, não da palavra. Ninguém manda a
                // letra solta por intuição; todo mundo escreve "!forca a" — e
                // isso caía no chute de palavra, errava sempre ("A" ≠ a
                // palavra) e custava uma vida por letra. Uma partida inteira
                // foi perdida assim sem nenhuma letra considerada.
                const letra = forcaNormalizar(_limparInvisiveis(tentativa));
                if (letra.length === 1 && ehLetra(letra)) {
                    await chutarLetraForca(client, { ...message, body: tentativa });
                } else {
                    await chutarPalavraForca(client, message, tentativa);
                }
            } else if (!(await bloquearSeOutroJogo(client, message, 'forca'))) {
                await iniciarForca(client, message);
            }
        } catch (err) {
            console.error('Erro na forca:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComandoQuiz(message.body)) {
        try { await client.react(message.id.toString(), '⏳'); } catch {}
        try {
            if (await bloquearSeOutroJogo(client, message, 'quiz')) return;
            await convidarQuiz(client, message);
            try { await client.react(message.id.toString(), '🧠'); } catch {}
        } catch (err) {
            console.error('Erro ao convidar para quiz:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComandoPenalti(message.body)) {
        try { await client.react(message.id.toString(), '⏳'); } catch {}
        try {
            if (await bloquearSeOutroJogo(client, message, 'pênalti')) return;
            await cobrarPenalti(client, message);
            try { await client.react(message.id.toString(), '⚽'); } catch {}
        } catch (err) {
            console.error('Erro ao cobrar pênalti:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComandoXp(message.body)) {
        try { await client.react(message.id.toString(), '⏳'); } catch {}
        try {
            await mostrarXp(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao mostrar XP:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    // Verifica se é uma resposta de seleção do !info (antes dos outros comandos)
    if (message.quotedMsg && /^\d+$/.test(message.body.trim())) {
        try { await client.react(message.id.toString(), '⏳'); } catch {}
        enqueueCommand(message.from, async () => {
            try {
                await processarSelecaoInfo(client, message);
                try { await client.react(message.id.toString(), '✅'); } catch {}
            } catch (err) {
                console.error('Erro ao processar seleção do !info:', err.message);
                try { await client.react(message.id.toString(), '❌'); } catch {}
            }
        });
        return;
    }

    // Comandos do super admin (não precisam de verificação de admin do grupo)
    if (comecaComComando(message.body, COMMANDS.ADD_ILIMITADO)) {
        await adicionarGrupoIlimitado(client, message);
        return;
    } else if (comecaComComando(message.body, COMMANDS.REMOVE_ILIMITADO)) {
        await removerGrupoIlimitado(client, message);
        return;
    } else if (ehComando(message.body, COMMANDS.LISTAR_ILIMITADOS)) {
        await listarGruposIlimitados(client, message);
        return;
    }

    // Identifica se é um comando do bot. Toda comparação passa por
    // ehComando/comecaComComando: caixa e espaço sobrando não podem mais
    // transformar um comando válido em silêncio.
    const isCommand = comecaComComando(message.body, COMMANDS.ADD_CAMP) ||
                      comecaComComando(message.body, COMMANDS.DEL_CAMP) ||
                      ehComando(message.body, COMMANDS.REGISTRADOS) ||
                      ehComando(message.body, COMMANDS.CAMP_DISPONIVEIS) ||
                      ehComando(message.body, COMMANDS.TIMES) ||
                      comecaComComando(message.body, COMMANDS.ADD_TIME) ||
                      comecaComComando(message.body, COMMANDS.DEL_TIME) ||
                      ehPalpiteComando(message.body) ||
                      ehComando(message.body, COMMANDS.RANKING) || ehComando(message.body, '!rank') ||
                      ehComando(message.body, COMMANDS.RANKING_GERAL) ||
                      ehComando(message.body, COMMANDS.RANKING_COPA) ||
                      ehComando(message.body, COMMANDS.ESTAT) ||
                      comecaComComando(message.body, COMMANDS.INFO);

    if (!isCommand) return;

    // Reage imediatamente com ⏳ para indicar que o comando foi recebido
    try { await client.react(message.id.toString(), '⏳'); } catch {}

    // !placar e !ranking são processados diretamente — sem fila nem delay,
    // pois o withPalpitesMutex já garante a integridade concorrente.
    // Isso evita que palpites fiquem presos atrás de outros comandos enfileirados.
    if (ehPalpiteComando(message.body)) {
        try {
            await registrarPalpite(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao registrar palpite:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComando(message.body, COMMANDS.RANKING) || ehComando(message.body, '!rank')) {
        try {
            await mostrarRanking(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao mostrar ranking:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComando(message.body, COMMANDS.RANKING_GERAL)) {
        try {
            await mostrarRankingGeral(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao mostrar ranking geral:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComando(message.body, COMMANDS.RANKING_COPA)) {
        try {
            await mostrarRankingCopa(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao mostrar ranking da Copa:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    if (ehComando(message.body, COMMANDS.ESTAT)) {
        try {
            await mostrarEstatisticaRodada(client, message);
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao mostrar estatística da rodada:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
        return;
    }

    // Enfileira os demais comandos para processar sequencialmente por grupo
    enqueueCommand(message.from, async () => {
        // Verifica se a mensagem é um dos comandos restritos
        const isRestrictedCommand = comecaComComando(message.body, COMMANDS.ADD_CAMP) ||
                                    comecaComComando(message.body, COMMANDS.DEL_CAMP) ||
                                    comecaComComando(message.body, COMMANDS.ADD_TIME) ||
                                    comecaComComando(message.body, COMMANDS.DEL_TIME);

        if (isRestrictedCommand) {
            const isAdmin = isGroupAdmin(message);
            if (!isAdmin) {
                await client.reply(message.from, '❌ Apenas administradores do grupo podem usar este comando.', message.id.toString());
                try { await client.react(message.id.toString(), '❌'); } catch {}
                return;
            }
        }

        try {
            if (comecaComComando(message.body, COMMANDS.ADD_CAMP)) {
                await adicionarCampeonato(client, message);
            } else if (comecaComComando(message.body, COMMANDS.DEL_CAMP)) {
                await removerCampeonato(client, message);
            } else if (ehComando(message.body, COMMANDS.REGISTRADOS)) {
                await listarRegistrados(client, message);
            } else if (ehComando(message.body, COMMANDS.CAMP_DISPONIVEIS)) {
                await listarCampeonatosDisponiveis(client, message);
            } else if (ehComando(message.body, COMMANDS.TIMES)) {
                await listarTimesSerieA(client, message);
            } else if (comecaComComando(message.body, COMMANDS.ADD_TIME)) {
                await adicionarTimeSeguido(client, message);
            } else if (comecaComComando(message.body, COMMANDS.DEL_TIME)) {
                await removerTimeSeguido(client, message);
            } else if (comecaComComando(message.body, COMMANDS.INFO)) {
                await buscarTimeInfo(client, message);
            }
            try { await client.react(message.id.toString(), '✅'); } catch {}
        } catch (err) {
            console.error('Erro ao executar comando:', err.message);
            try { await client.react(message.id.toString(), '❌'); } catch {}
        }
    });
};

export { handleGroupMessage };
