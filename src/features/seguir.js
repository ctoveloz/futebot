import { COMMANDS } from '../bot/comandos.js';
import { dbGrupos } from '../core/db.js';
import { TIMES_SERIE_A, traduzirCampeonato, traduzirPais } from '../dados/futebol.js';
import { jogoEhCopa } from './copa.js';
import { campeonatosPinned } from '../flashscore/estado.js';
import { formatTeamName } from '../flashscore/placar.js';

/**
 * Normaliza o nome do campeonato (capitaliza primeira letra de cada palavra)
 * @param {string} nome - Nome do campeonato (ex: "bundesliga" ou "premier league")
 * @returns {string} Nome normalizado (ex: "Bundesliga" ou "Premier League")
 */

/**
 * Verifica se um campeonato corresponde a outro, considerando sufixos opcionais
 * Exemplo: "Champions League" matches "Champions League - League phase"
 */
function campeonatoMatch(campeonato1, campeonato2) {
    if (!campeonato1 || !campeonato2) return false;

    // Extrai a parte principal do campeonato (antes do hífen ou traço)
    const extrairPrincipal = (nome) => {
        return nome.split('-')[0].split('–')[0].trim();
    };

    const principal1 = extrairPrincipal(campeonato1);
    const principal2 = extrairPrincipal(campeonato2);

    // Verifica se as partes principais são iguais (case insensitive)
    return principal1.toLowerCase() === principal2.toLowerCase();
}

/**
 * Verifica se um grupo está seguindo um determinado campeonato
 * Usa matching flexível para considerar sufixos opcionais
 */
function grupoSegueCampeonato(grupoInfo, campeonatoJogo, paisJogo) {
    if (!grupoInfo.campeonatos || !grupoInfo.campeonatos.length) return false;

    const jogoIdentificador = `${campeonatoJogo}|${paisJogo}`;

    // Primeiro tenta match exato
    if (grupoInfo.campeonatos.includes(jogoIdentificador)) {
        return true;
    }

    // Se não encontrar match exato, tenta matching flexível
    for (const campGrupo of grupoInfo.campeonatos) {
        const [campNome, campPais] = campGrupo.split('|');

        // Verifica se o país é o mesmo E se o campeonato faz match flexível
        if (campPais === paisJogo && campeonatoMatch(campNome, campeonatoJogo)) {
            return true;
        }
    }

    // Equivalência Copa do Mundo: o FlashScore já usou "World Cup" e hoje usa
    // "World Championship" para o MESMO torneio. Grupos antigos cadastraram
    // "World Cup|WORLD" e os novos cadastram "World Championship|WORLD" — todos
    // devem receber os jogos da Copa. Trata qualquer variação como equivalente.
    if (jogoEhCopa(campeonatoJogo)) {
        for (const campGrupo of grupoInfo.campeonatos) {
            const [campNome] = campGrupo.split('|');
            if (jogoEhCopa(campNome)) return true;
        }
    }

    return false;
}

/**
 * Verifica se um grupo está seguindo um dos times que joga a partida
 */
function grupoSegueTimes(grupoInfo, timeCasa, timeVisitante) {
    if (!grupoInfo.timesSerieA || !grupoInfo.timesSerieA.length) return false;
    // Remove sufixo de país ex: "Fluminense (Bra)" → "Fluminense" antes de gerar o slug
    const stripCountry = name => name.replace(/\s*\([^)]+\)\s*$/, '').trim();
    const casaSlug = formatTeamName(stripCountry(timeCasa));
    const visitanteSlug = formatTeamName(stripCountry(timeVisitante));
    return grupoInfo.timesSerieA.some(t => t.slug === casaSlug || t.slug === visitanteSlug);
}

// ── Jogos ao vivo: estado compartilhado com os joguinhos ─────────────────────
// O monitor de placar já varre o FlashScore de segundo em segundo para mandar
// "Goool!". Guardar aqui o que ele viu não custa nada e é o que permite travar
// quiz e forca enquanto o grupo está assistindo: ninguém quer pergunta de
// múltipla escolha disputando atenção com o segundo tempo.
//
// `atualizadoEm` não é enfeite. O monitor só roda entre 07:30 e 03:30 e com o
// navegador de pé — fora disso esta lista CONGELA. Sem prazo de validade, uma
// lista velha bloquearia os joguinhos para sempre e ninguém saberia por quê.
// Vencido o prazo, o bloqueio simplesmente não se aplica: na dúvida, liberar.
// Errar liberando devolve um quiz no meio do jogo; errar bloqueando mata os
// dois jogos em silêncio, e é muito mais difícil de perceber.
const JOGOS_AO_VIVO_TTL_MS = 3 * 60 * 1000;
const jogosAoVivo = { lista: [], atualizadoEm: 0 };

// A partida ao vivo que ESTE grupo acompanha, ou null. Reaproveita exatamente
// os critérios do alerta de gol: se o grupo recebe "Goool!" daquele jogo, é
// porque acompanha — e é esse jogo que trava os joguinhos. Assim não existe
// uma segunda definição de "jogo do grupo" para sair do compasso com a
// primeira quando alguém mexer em uma das duas.
const partidaAoVivoDoGrupo = (groupId) => {
    if (Date.now() - jogosAoVivo.atualizadoEm > JOGOS_AO_VIVO_TTL_MS) return null;
    const grupoInfo = dbGrupos.data.grupos[groupId];
    if (!grupoInfo) return null;
    return jogosAoVivo.lista.find(j =>
        grupoSegueCampeonato(grupoInfo, j.campeonato, j.pais) ||
        grupoSegueTimes(grupoInfo, j.timeCasa, j.timeVisitante)
    ) || null;
};

// Mesma mensagem para quiz e forca. Curta de propósito: ela aparece justamente
// quando o grupo está ocupado com o jogo — é aviso, não notificação. Sem placar
// também porque o alerta de gol já cobre isso, e repetir seria o bloqueio
// virando a poluição que ele existe para evitar.
const AVISO_PARTIDA_AO_VIVO = '🎮 Games bloqueados enquanto a partida rola.';

/**
 * Conta quantos grupos estão seguindo um campeonato específico
 */

const adicionarCampeonato = async (client, message) => {
    const input = message.body.slice(COMMANDS.ADD_CAMP.length).trim();

    if (!input) {
        await client.reply(message.from, `❌ Informe o número do campeonato.\n\n💡 Use *!campeonatos* para ver a lista e depois:\n• !add-camp 1\n• !add-camp 1 3 5`, message.id.toString());
        return;
    }

    const groupId = message.chat.id;

    if (!dbGrupos.data.grupos[groupId]) {
        dbGrupos.data.grupos[groupId] = { nome: message.chat.formattedTitle, times: {}, campeonatos: [] };
    }
    if (!dbGrupos.data.grupos[groupId].campeonatos) {
        dbGrupos.data.grupos[groupId].campeonatos = [];
    }

    if (campeonatosPinned.length === 0) {
        await client.reply(message.from, `❌ Nenhum campeonato detectado ainda.\n\n💡 Use *!campeonatos* para verificar`, message.id.toString());
        return;
    }

    const campeonatos = dbGrupos.data.grupos[groupId].campeonatos;
    const numeros = input.split(/\s+/).filter(n => /^\d+$/.test(n));

    if (numeros.length === 0) {
        await client.reply(message.from, `❌ Informe apenas número(s).\nEx: !add-camp 1   ou   !add-camp 1 3 5`, message.id.toString());
        return;
    }

    const adicionados = [], jaExistentes = [], invalidos = [];

    for (const num of numeros) {
        const idx = parseInt(num) - 1;
        if (idx < 0 || idx >= campeonatosPinned.length) { invalidos.push(num); continue; }
        const campeonatoCompleto = campeonatosPinned[idx];
        if (campeonatos.includes(campeonatoCompleto)) {
            const [campNome, pais] = campeonatoCompleto.split('|');
            jaExistentes.push(`${traduzirCampeonato(campNome)} / ${traduzirPais(pais)}`);
        } else {
            campeonatos.push(campeonatoCompleto);
            const [campNome, pais] = campeonatoCompleto.split('|');
            adicionados.push(`${traduzirCampeonato(campNome)} / ${traduzirPais(pais)}`);
        }
    }

    let resposta = '';
    if (adicionados.length) resposta += `✅ *Adicionado(s):*\n${adicionados.join('\n')}\n\n`;
    if (jaExistentes.length) resposta += `ℹ️ Já seguidos: ${jaExistentes.join(', ')}\n\n`;
    if (invalidos.length) resposta += `❌ Número(s) inválido(s): ${invalidos.join(', ')}\n\n`;
    resposta += `Use *!registrados* para ver todos.`;

    await client.reply(message.from, resposta.trim(), message.id.toString());
    await dbGrupos.write();
};

const removerCampeonato = async (client, message) => {
    const input = message.body.slice(COMMANDS.DEL_CAMP.length).trim();

    if (!input) {
        await client.reply(message.from, `❌ Informe o número do campeonato.\n\n💡 Use *!registrados* para ver a lista numerada.`, message.id.toString());
        return;
    }

    const groupId = message.chat.id;
    const grupoInfo = dbGrupos.data.grupos[groupId];

    if (!grupoInfo || !grupoInfo.campeonatos || grupoInfo.campeonatos.length === 0) {
        await client.reply(message.from, `ℹ️ Este grupo não está seguindo nenhum campeonato.`, message.id.toString());
        return;
    }

    const campeonatos = grupoInfo.campeonatos;
    const numeros = input.split(/\s+/).filter(n => /^\d+$/.test(n));

    if (numeros.length === 0) {
        await client.reply(message.from, `❌ Informe apenas número(s).\nEx: !del-camp 2`, message.id.toString());
        return;
    }

    const removidos = [], invalidos = [];

    // Processa de trás pra frente para não deslocar índices
    const indices = numeros.map(n => parseInt(n) - 1).sort((a, b) => b - a);
    for (const idx of indices) {
        if (idx < 0 || idx >= campeonatos.length) { invalidos.push(idx + 1); continue; }
        const [campNome, pais] = campeonatos[idx].split('|');
        removidos.push(`${traduzirCampeonato(campNome)} / ${traduzirPais(pais)}`);
        campeonatos.splice(idx, 1);
    }

    let resposta = '';
    if (removidos.length) resposta += `✅ *Removido(s):*\n${removidos.join('\n')}\n\n`;
    if (invalidos.length) resposta += `❌ Número(s) inválido(s): ${invalidos.join(', ')}\n\n`;
    resposta += campeonatos.length ? `Campeonatos restantes: ${campeonatos.length}` : `Nenhum campeonato seguido.`;

    await client.reply(message.from, resposta.trim(), message.id.toString());
    await dbGrupos.write();
};

const listarRegistrados = async (client, message) => {
    const groupId = message.chat.id;
    const grupoInfo = dbGrupos.data.grupos[groupId];
    const campeonatos = grupoInfo?.campeonatos || [];
    const times = grupoInfo?.timesSerieA || [];

    let msg = '';

    msg += `📋 *Campeonatos Registrados no Grupo:*\n`;
    if (campeonatos.length === 0) {
        msg += `_Nenhum campeonato seguido._\n`;
    } else {
        campeonatos.forEach((camp, i) => {
            const [campNome, pais] = camp.split('|');
            msg += `${i + 1}. ${traduzirCampeonato(campNome)} / ${traduzirPais(pais)}\n`;
        });
    }

    msg += `\n⚽ *Times Registrados no Grupo:*\n`;
    if (times.length === 0) {
        msg += `_Nenhum time seguido._\n`;
    } else {
        times.forEach((t, i) => { msg += `${i + 1}. ${t.nome}\n`; });
    }

    msg += `\n💡 !campeonatos · !times · !add-camp · !del-camp · !add-time · !del-time`;

    await client.reply(message.from, msg, message.id.toString());
};

// ============================================================================
// SISTEMA DE SEGUIR TIMES DA SÉRIE A
// ============================================================================

const listarTimesSerieA = async (client, message) => {
    const groupId = message.chat.id;
    const grupoInfo = dbGrupos.data.grupos[groupId] || {};
    const seguidos = grupoInfo.timesSerieA || [];

    let msg = `⚽ *Times disponíveis:*\n\n`;
    TIMES_SERIE_A.forEach((time, idx) => {
        const seguindo = seguidos.some(t => t.slug === time.slug) ? ' ✅' : '';
        msg += `${idx + 1}. ${time.nome}${seguindo}\n`;
    });
    msg += `\n✅ = já seguido por este grupo\n`;
    msg += `\n💡 Para seguir: *!add-time <número>*\n`;
    msg += `Ex: !add-time 2   ou   !add-time 2 5 10`;

    await client.reply(message.from, msg, message.id.toString());
};

const adicionarTimeSeguido = async (client, message) => {
    const input = message.body.slice(COMMANDS.ADD_TIME.length).trim();

    if (!input) {
        await client.reply(message.from, `❌ Informe o número do time.\n\n💡 Use *!times* para ver a lista e depois:\n• !add-time 5\n• !add-time 2 5 10`, message.id.toString());
        return;
    }

    const numeros = input.split(/\s+/).filter(n => /^\d+$/.test(n));
    if (numeros.length === 0) {
        await client.reply(message.from, `❌ Informe apenas número(s) do time.\nEx: !add-time 5   ou   !add-time 2 5`, message.id.toString());
        return;
    }

    const groupId = message.chat.id;
    if (!dbGrupos.data.grupos[groupId]) {
        dbGrupos.data.grupos[groupId] = { nome: message.chat.formattedTitle, times: {}, campeonatos: [] };
    }
    if (!dbGrupos.data.grupos[groupId].timesSerieA) {
        dbGrupos.data.grupos[groupId].timesSerieA = [];
    }

    const lista = dbGrupos.data.grupos[groupId].timesSerieA;
    const adicionados = [];
    const jaExistentes = [];
    const invalidos = [];

    for (const num of numeros) {
        const idx = parseInt(num) - 1;
        if (idx < 0 || idx >= TIMES_SERIE_A.length) {
            invalidos.push(num);
            continue;
        }
        const time = TIMES_SERIE_A[idx];
        if (lista.some(t => t.slug === time.slug)) {
            jaExistentes.push(time.nome);
        } else {
            lista.push({ nome: time.nome, slug: time.slug });
            adicionados.push(time.nome);
        }
    }

    let resposta = '';
    if (adicionados.length) resposta += `✅ Seguindo agora: *${adicionados.join(', ')}*\n`;
    if (jaExistentes.length) resposta += `ℹ️ Já seguidos: ${jaExistentes.join(', ')}\n`;
    if (invalidos.length) resposta += `❌ Número(s) inválido(s): ${invalidos.join(', ')}\n`;
    resposta += `\nUse *!registrados* para ver todos os times seguidos.`;

    await client.reply(message.from, resposta.trim(), message.id.toString());
    await dbGrupos.write();
};

const removerTimeSeguido = async (client, message) => {
    const input = message.body.slice(COMMANDS.DEL_TIME.length).trim();

    if (!input) {
        await client.reply(message.from, `❌ Informe o número do time.\n\n💡 Use *!times* para ver a lista numerada.`, message.id.toString());
        return;
    }

    const numeros = input.split(/\s+/).filter(n => /^\d+$/.test(n));
    if (numeros.length === 0) {
        await client.reply(message.from, `❌ Informe apenas número(s) do time.\nEx: !del-time 5`, message.id.toString());
        return;
    }

    const groupId = message.chat.id;
    const grupoInfo = dbGrupos.data.grupos[groupId];
    if (!grupoInfo || !grupoInfo.timesSerieA || grupoInfo.timesSerieA.length === 0) {
        await client.reply(message.from, `ℹ️ Este grupo não está seguindo nenhum time ainda.`, message.id.toString());
        return;
    }

    const removidos = [];
    const naoEncontrados = [];
    const invalidos = [];

    for (const num of numeros) {
        const idx = parseInt(num) - 1;
        if (idx < 0 || idx >= TIMES_SERIE_A.length) {
            invalidos.push(num);
            continue;
        }
        const time = TIMES_SERIE_A[idx];
        const pos = grupoInfo.timesSerieA.findIndex(t => t.slug === time.slug);
        if (pos === -1) {
            naoEncontrados.push(time.nome);
        } else {
            grupoInfo.timesSerieA.splice(pos, 1);
            removidos.push(time.nome);
        }
    }

    let resposta = '';
    if (removidos.length) resposta += `✅ Removido: *${removidos.join(', ')}*\n`;
    if (naoEncontrados.length) resposta += `ℹ️ Não estava seguindo: ${naoEncontrados.join(', ')}\n`;
    if (invalidos.length) resposta += `❌ Número(s) inválido(s): ${invalidos.join(', ')}\n`;

    await client.reply(message.from, resposta.trim(), message.id.toString());
    await dbGrupos.write();
};


/**
 * NOVA FUNÇÃO: Lista todos os campeonatos PINNED no FlashScore
 */
const listarCampeonatosDisponiveis = async (client, message) => {
    if (campeonatosPinned.length === 0) {
        await client.reply(message.from, `⚠️ Nenhum campeonato fixado foi detectado.\n\n💡 Aguarde alguns segundos e tente novamente, ou verifique se há campeonatos fixados.`, message.id.toString());
        return;
    }

    let mensagem = `📌 *Campeonatos Disponíveis:*\n\n`;
    mensagem += `_Estes são os campeonatos que estão disponíveis:_\n\n`;

    campeonatosPinned.forEach((camp, index) => {
        // Separa "Campeonato|País_EN"
        const partes = camp.split('|');
        if (partes.length === 2) {
            const campNome = traduzirCampeonato(partes[0]);
            const paisEN = partes[1];
            const paisPT = traduzirPais(paisEN);

            mensagem += `${index + 1}. ${campNome} / ${paisPT}\n`;
        } else {
            mensagem += `${index + 1}. ${camp}\n`;
        }
    });

    mensagem += `\n📊 *Total:* ${campeonatosPinned.length} campeonatos\n\n`;
    mensagem += `💡 Para seguir campeonato(s):\n`;
    mensagem += `• Por número: !add-camp 14\n`;
    mensagem += `• Múltiplos: !add-camp 4 14 8\n\n`;
    mensagem += `✅ *Exemplos:*\n`;
    mensagem += `!add-camp 9`;

    await client.reply(message.from, mensagem, message.id.toString());
};

export { campeonatoMatch, grupoSegueCampeonato, grupoSegueTimes, JOGOS_AO_VIVO_TTL_MS, jogosAoVivo, partidaAoVivoDoGrupo, AVISO_PARTIDA_AO_VIVO, adicionarCampeonato, removerCampeonato, listarRegistrados, listarTimesSerieA, adicionarTimeSeguido, removerTimeSeguido, listarCampeonatosDisponiveis };
