import { randomInt } from 'crypto';
import { _limparInvisiveis } from '../bot/comandos.js';
import { dbPenaltis } from '../core/db.js';
import { canonicalRankingId } from '../core/identidade.js';
import { AVISO_PARTIDA_AO_VIVO, partidaAoVivoDoGrupo } from '../features/seguir.js';

// ============================================================================

// ============================================================================
// PÊNALTI — duelo 1x1 entre dois membros do grupo
// ----------------------------------------------------------------------------
// FLUXO
//   1. Alguém manda ".penalti @fulano". O bot SORTEIA na hora o lado da
//      cobrança (1 esquerda / 2 meio / 3 direita) e guarda escondido.
//   2. O marcado vira goleiro e responde 1, 2 ou 3 no grupo.
//   3. Pulou no mesmo lado da bola → DEFENDEU. Qualquer outro → GOL.
//
// POR QUE O LADO É SORTEADO ANTES E NÃO NA HORA DA RESPOSTA
// Dá no mesmo em probabilidade (1/3), mas não em confiança: sorteando depois,
// o bot decidiria o resultado já sabendo a escolha do goleiro, e a primeira
// sequência ruim de sorte vira acusação de que "o bot escolhe". Sorteado antes,
// o resultado é uma comparação, não um julgamento.
//
// O ESTADO PENDENTE É SÓ MEMÓRIA, DE PROPÓSITO
// Um pênalti aberto vive no máximo 2 minutos. Persistir isso significaria
// ressuscitar, depois de um restart, uma cobrança que o grupo já esqueceu — e o
// goleiro respondendo "2" para uma bola de meia hora atrás. No disco fica só o
// placar acumulado, que é o que precisa sobreviver.
// ============================================================================

const PENALTI_LADOS = { 1: 'esquerda ⬅️', 2: 'meio ⬆️', 3: 'direita ➡️' };
const PENALTI_TIMEOUT_MS = 2 * 60 * 1000;   // goleiro tem 2 min para pular
// ── Sem limite de tempo entre partidas ───────────────────────────────────────
// Existiam três camadas de espera: por pessoa (1 min no pênalti, 3 min no
// quiz), por grupo (10 min para quiz e forca, 4 min para o pênalti) e por dupla
// (6h contra o mesmo adversário, com o histórico guardado em disco). Todas
// saíram a pedido: o que sobra é concorrência, não espera — um quiz, uma forca
// e um pênalti por grupo ao mesmo tempo, e cada um libera o seguinte assim que
// termina.
//
// Fica no banco de pênaltis um campo `duelos` que ninguém mais lê. Não apago na
// migração de propósito: se a espera por dupla voltar um dia, o histórico
// antigo ainda está lá, e um campo órfão não atrapalha nada.

// ── XP ───────────────────────────────────────────────────────────────────────
// Quem vence leva XP_APOSTA, quem perde devolve o mesmo tanto: soma zero, então
// o ranking mede saldo de duelo e não quantidade de duelo.
//
// ⚠️ Estes números NÃO são simétricos na prática, e é bom saber antes de mexer:
// a bola é sorteada e o goleiro chuta no escuro, então defesa é 1/3 e gol é 2/3
// SEMPRE — nenhuma escolha muda isso. Com o mesmo prêmio pros dois lados, estar
// no gol custa em média 3,3 XP por cobrança. Quem for muito marcado sangra XP
// sem ter errado nada. Para neutralizar, defesa teria que valer o DOBRO do gol
// (ex.: XP_APOSTA_GOL = 5 e XP_APOSTA_DEFESA = 10). Ficou simétrico de propósito
// — é um joguinho, não um campeonato — mas o dia que o grupo reclamar, é aqui.
const XP_INICIAL = 100;   // saldo de quem nunca jogou
const XP_APOSTA = 10;     // vai do perdedor para o vencedor a cada cobrança
const XP_MINIMO = 0;      // XP não fica negativo: ranking com número negativo
                          // só serve pra humilhar quem já está perdendo.

// Chave "<grupo>|<goleiro>": a resposta chega como um "2" solto, sem citação
// nenhuma, então o roteamento só pode ser por QUEM respondeu e ONDE.
const penaltisPendentes = new Map();
const chavePenalti = (groupId, userId) => `${groupId}|${userId}`;

// Aceita .penalti, !penalti, .pênalti, .penalty — e nada mais. O NFKC desfaz o
// "ê" que alguns teclados mandam decomposto (e + acento combinante), que
// bateria diferente numa comparação mesmo parecendo igual na tela.
const PENALTI_REGEX = /^[!.]\s*p[eê]nalt[iy]\b/i;
const ehComandoPenalti = (body) =>
    PENALTI_REGEX.test(_limparInvisiveis(body || '').normalize('NFKC'));

// !xp / .xp — o "." existe porque o comando irmão é ".penalti"; obrigar a trocar
// de prefixo entre um e outro é o tipo de detalhe que faz o comando parecer
// quebrado quando na verdade foi só o usuário chutando o prefixo errado.
// O XP é um só por grupo — não existe ranking "de pênalti", existe o XP do
// grupo, e o pênalti é só o primeiro joguinho que mexe nele. Quando entrar o
// segundo, ele soma no MESMO número e este comando não muda.
// As variações "!rank-xp" e "!rank-penalti" continuam aceitas em silêncio:
// "!rank-penalti" é o nome com que o comando nasceu e alguém no grupo já
// decorou. O nome divulgado (menu) é só "!xp".
const ehComandoXp = (body) =>
    /^[!.]\s*(xp|rank[-_ ]?(xp|penalt[iy]s?))\s*$/i
        .test(_limparInvisiveis(body || '').normalize('NFKC'));

// Resposta do goleiro: "1", "2" ou "3" — com ou sem prefixo (".2", "!2").
const PENALTI_RESPOSTA_REGEX = /^[!.]?\s*([123])\s*$/;
const parseLadoPenalti = (body) => {
    const m = _limparInvisiveis(body || '').normalize('NFKC').match(PENALTI_RESPOSTA_REGEX);
    return m ? parseInt(m[1], 10) : null;
};

// true só quando ESTE autor tem pênalti aberto NESTE grupo e mandou 1/2/3.
// Usado no filtro de entrada (para o número solto não ser descartado) e no
// dispatch (para roubar a mensagem antes do !info, que também lê número solto).
const ehRespostaPenalti = (message) =>
    !!message?.isGroupMsg &&
    parseLadoPenalti(message.body) !== null &&
    penaltisPendentes.has(chavePenalti(message.from, canonicalRankingId(message.author)));

// Nome exibível do autor. Mesmo tratamento do palpite: notifyName às vezes vem
// só com caractere invisível (braille-blank, zero-width), e aí o "🧤 ⠀" fica
// quebrado — nesse caso cai para o número.
const nomeExibivelPenalti = (message, fallbackId) => {
    const visivel = (message?.notifyName || '').replace(/[⠀​-‍﻿\s]/g, '');
    if (visivel) return message.notifyName.trim();
    const id = fallbackId || message?.author || '';
    const num = typeof id === 'string' ? id.split('@')[0].replace(/\D/g, '') : '';
    return num || 'Desconhecido';
};

// Menções da mensagem, com as DUAS formas de endereço que o pênalti precisa:
//   id  — @c.us resolvido: chave de banco e comparação com message.author
//   raw — endereço cru (@lid em grupo LID): única forma que remarca a pessoa
// O fallback cobre quem digita "@5511999999999" na mão em vez de usar o
// autocompletar do WhatsApp — aí não vem contextInfo e mentionedJidList é vazia.
const mencionadosDoPenalti = (message) => {
    const lista = (message.mentionedJidList || []).filter(Boolean);
    if (lista.length) {
        return lista.map((id, i) => ({ id, raw: message._mentionedRaw?.[i] || id }));
    }
    const digitados = [...String(message.body || '').matchAll(/@(\d{6,})/g)].map(m => m[1]);
    if (!digitados.length) return [];
    const participantes = message.chat?.participants || [];
    return digitados
        .map((num) => participantes.find(p => (p.id?._serialized || '').startsWith(`${num}@`)))
        .filter(Boolean)
        .map(p => ({ id: p.id._serialized, raw: p.id._serialized }));
};

// Serializa as escritas do banco de pênaltis. Sem isso, dois grupos terminando uma
// cobrança no mesmo tick fazem dois write() em cima do mesmo objeto e o último
// a resolver apaga o placar do outro.
let _penaltisMutexChain = Promise.resolve();
const withPenaltisMutex = (fn) => {
    const result = _penaltisMutexChain.then(() => fn());
    _penaltisMutexChain = result.then(() => {}, () => {});
    return result;
};

const fichaPenalti = (groupId, userId) => {
    const grupo = dbPenaltis.data.jogadores[groupId] || (dbPenaltis.data.jogadores[groupId] = {});
    const ficha = grupo[userId] || (grupo[userId] = {
        nome: '', xp: XP_INICIAL, cobrancas: 0, gols: 0, enfrentados: 0, defesas: 0,
    });
    // Ficha criada antes do XP existir entra com o saldo inicial em vez de
    // NaN na primeira soma. Quem já jogou não é punido pela mudança.
    if (typeof ficha.xp !== 'number') ficha.xp = XP_INICIAL;
    return ficha;
};

// Move XP do perdedor para o vencedor e devolve quanto realmente andou.
// Compartilhado por TODOS os joguinhos (pênalti, quiz, o que vier): a regra do
// piso precisa ser uma só. O perdedor é limitado ao que TEM — no piso o vencedor
// leva menos que XP_APOSTA, de propósito. A alternativa (vencedor sempre leva
// 10) imprimiria XP toda vez que alguém zerasse, e bastaria caçar quem está no
// fundo para inflar o próprio saldo.
const transferirXp = (vencedor, perdedor) => {
    const transferido = Math.min(XP_APOSTA, Math.max(0, perdedor.xp - XP_MINIMO));
    perdedor.xp -= transferido;
    vencedor.xp += transferido;
    return transferido;
};

// Grava o resultado e devolve as fichas atualizadas (para o placar da resposta).
const registrarPenalti = async ({ groupId, cobrador, goleiro, gol }) =>
    withPenaltisMutex(async () => {
        const fc = fichaPenalti(groupId, cobrador.id);
        const fg = fichaPenalti(groupId, goleiro.id);
        if (cobrador.nome) fc.nome = cobrador.nome;
        if (goleiro.nome) fg.nome = goleiro.nome;
        fc.cobrancas++;
        fg.enfrentados++;
        if (gol) fc.gols++; else fg.defesas++;

        const [vencedor, perdedor] = gol ? [fc, fg] : [fg, fc];
        const transferido = transferirXp(vencedor, perdedor);

        await dbPenaltis.write();
        return { cobrador: fc, goleiro: fg, transferido };
    });

const cobrarPenalti = async (client, message) => {
    const groupId = message.from;
    const cobradorId = canonicalRankingId(message.author);

    // Mesmo bloqueio do quiz e da forca: grupo assistindo jogo não recebe game.
    if (partidaAoVivoDoGrupo(groupId)) {
        await client.reply(groupId, AVISO_PARTIDA_AO_VIVO, message.id.toString());
        return;
    }

    const alvos = mencionadosDoPenalti(message);
    if (!alvos.length) {
        await client.reply(message.from,
            `⊷「 ⚽ Pênalti 」⊷\n\n❌ Marque quem vai pro gol.\n- Use: *.penalti @fulano*`,
            message.id.toString());
        return;
    }

    const goleiro = alvos[0];
    const goleiroId = canonicalRankingId(goleiro.id);

    if (goleiroId === cobradorId) {
        await client.reply(message.from,
            `⊷「 ⚽ Pênalti 」⊷\n\n❌ Bater e defender o próprio pênalti não dá, craque.`,
            message.id.toString());
        return;
    }

    // Goleiro precisa estar no grupo. Sem isso, marcar quem já saiu abre uma
    // cobrança que ninguém pode responder — ela só morreria no timeout.
    const participantes = message.chat?.participants || [];
    if (participantes.length && !participantes.some(p => canonicalRankingId(p.id?._serialized) === goleiroId)) {
        await client.reply(message.from,
            `⊷「 ⚽ Pênalti 」⊷\n\n❌ Essa pessoa não está no grupo.`,
            message.id.toString());
        return;
    }

    // Uma cobrança aberta por GOLEIRO — e quantas o grupo aguentar em paralelo,
    // desde que com goleiros diferentes. Este limite não é regra de jogo, é
    // roteamento: a resposta chega como um "1", "2" ou "3" solto, sem citar
    // nada, então o único jeito de saber a qual bola ela pertence é pelo par
    // (grupo, goleiro). Com duas bolas no mesmo goleiro, o "2" dele vira
    // adivinhação — e a segunda ainda sobrescreveria a primeira no mapa.
    if (penaltisPendentes.has(chavePenalti(groupId, goleiroId))) {
        await client.reply(message.from,
            `⊷「 ⚽ Pênalti 」⊷\n\n⏳ Esse goleiro já tem uma bola na marca. Espera ele pular.`,
            message.id.toString());
        return;
    }

    // ⚽ O sorteio acontece AQUI — antes de o goleiro escolher.
    //
    // randomInt (CSPRNG) em vez de Math.random, e o motivo é específico deste
    // jogo: TODA cobrança publica o lado sorteado no grupo. O Math.random do V8
    // é xorshift128+, cujo estado interno pode ser reconstruído a partir de
    // poucas saídas consecutivas — e aqui as saídas são justamente o que o
    // grupo inteiro lê. Quem anotasse a sequência teria, em tese, como prever
    // as próximas e defender de graça, com XP em jogo.
    //
    // A distribuição do Math.random já era uniforme (medido: 33,3% por lado, e
    // trincas como "123" na frequência esperada), então isto não corrige viés
    // nenhum — corrige PREVISIBILIDADE, que é coisa diferente.
    //
    // ⚠️ E não: não introduza "não repetir o lado anterior" nem rodízio dos três
    // lados para parecer mais aleatório. Isso deixaria o jogo MAIS fácil de
    // adivinhar, não menos — se esquerda e meio já saíram, direita vira certeza.
    // Repetição é o que a aleatoriedade de verdade faz, e faz 1 vez em 3.
    const ladoBola = randomInt(1, 4);   // 1..3, o limite superior é exclusivo
    const cobradorNome = nomeExibivelPenalti(message, cobradorId);

    // A menção só renderiza quando o "@<digits>" do texto e o jid passado em
    // `mentions` são o MESMO endereço — daí o raw dos dois lados. Declarado
    // antes do timer porque a mensagem de anulação também marca o goleiro.
    const tagGoleiro = `@${String(goleiro.raw).split('@')[0]}`;

    // Anuncia a marcação (menção de verdade) e cai no sendText só se o adapter
    // for antigo — aí sai o número cru, mas a mensagem não se perde.
    const avisar = (texto) => (
        client.sendTextComMencoes
            ? client.sendTextComMencoes(groupId, texto, [goleiro.raw])
            : client.sendText(groupId, texto)
    );

    // ⚠️ Este callback NÃO pode chamar registrarPenalti. Sem resposta não houve
    // cobrança: ninguém ganha nem perde XP, e o duelo não é gravado — então as
    // as 6h da dupla também não são queimadas e eles podem tentar de novo já.
    // É isso que torna aceitável descontar XP de quem perde: responder é o
    // consentimento, e ignorar sai de graça.
    const timer = setTimeout(() => {
        penaltisPendentes.delete(chavePenalti(groupId, goleiroId));
        avisar(
            `⊷「 ⚽ Pênalti 」⊷\n\n` +
            `😴 ${tagGoleiro} não pulou a tempo.\n` +
            `Cobrança anulada — *ninguém ganha nem perde XP*.`
        ).catch(() => {});
    }, PENALTI_TIMEOUT_MS);
    // O bot fica semanas ligado: sem unref, cada pênalti pendente segura o
    // event loop por 2 minutos à toa num encerramento.
    timer.unref?.();

    penaltisPendentes.set(chavePenalti(groupId, goleiroId), {
        ladoBola,
        // raw = endereço cru do autor: é ele que remarca a pessoa no resultado,
        // 2 minutos depois, quando ela já pode ter saído da conversa.
        cobrador: { id: cobradorId, nome: cobradorNome, raw: message._authorRaw || message.author },
        goleiro: { id: goleiroId, raw: goleiro.raw },
        timer,
    });

    const texto =
        `⊷「 ⚽ Pênalti 」⊷\n\n` +
        `${cobradorNome} vai bater. ${tagGoleiro} *pra que lado você pula?*\n\n` +
        `*1* - esquerda ⬅️\n` +
        `*2* - meio ⬆️\n` +
        `*3* - direita ➡️\n\n` +
        `_Responda com o número. Você tem 2 minutos._\n` +
        `_Sem resposta, a cobrança é anulada e ninguém perde XP._`;

    if (client.sendTextComMencoes) {
        await client.sendTextComMencoes(groupId, texto, [goleiro.raw], message.id.toString());
    } else {
        await client.sendText(groupId, texto);
    }
};

const defenderPenalti = async (client, message) => {
    const groupId = message.from;
    const goleiroId = canonicalRankingId(message.author);
    const chave = chavePenalti(groupId, goleiroId);

    const pendente = penaltisPendentes.get(chave);
    if (!pendente) return; // expirou entre o filtro e aqui

    // Consome ANTES de qualquer await: duas mensagens do goleiro em sequência
    // ("2" e logo depois "3") não podem contar dois resultados para a mesma bola.
    penaltisPendentes.delete(chave);
    clearTimeout(pendente.timer);

    const ladoGoleiro = parseLadoPenalti(message.body);
    const gol = ladoGoleiro !== pendente.ladoBola;
    const goleiroNome = nomeExibivelPenalti(message, goleiroId);

    const placar = await registrarPenalti({
        groupId,
        cobrador: pendente.cobrador,
        goleiro: { id: goleiroId, nome: goleiroNome },
        gol,
    });

    // Os dois envolvidos são marcados no resultado: quem cobrou já pode ter
    // saído da conversa nos 2 minutos de espera e é ele quem quer saber.
    const tagCobrador = `@${String(pendente.cobrador.raw).split('@')[0]}`;
    const tagGoleiro = `@${String(pendente.goleiro.raw).split('@')[0]}`;

    // Vencedor primeiro nas duas linhas de XP — quem ganhou é a manchete.
    const [tagVenceu, tagPerdeu] = gol ? [tagCobrador, tagGoleiro] : [tagGoleiro, tagCobrador];
    const [fVenceu, fPerdeu] = gol
        ? [placar.cobrador, placar.goleiro]
        : [placar.goleiro, placar.cobrador];

    // A linha dos lados fica: sem ela, "pegou" e "fez gol" são veredictos sem
    // conta à vista, e a primeira sequência de azar vira acusação de bot viciado.
    const texto =
        (gol
            ? `⚽ ${tagCobrador} fez *Goool!!* em ${tagGoleiro}`
            : `🧤 ${tagGoleiro} *pegou* o pênalti de ${tagCobrador}`) +
        `\n_bola: ${PENALTI_LADOS[pendente.ladoBola]} · pulo: ${PENALTI_LADOS[ladoGoleiro]}_\n\n` +
        `📈 ${tagVenceu} *${fVenceu.xp} xp* _(+${placar.transferido})_\n` +
        `📉 ${tagPerdeu} *${fPerdeu.xp} xp* _(-${placar.transferido})_` +
        (fPerdeu.xp <= XP_MINIMO ? `\n\n_${tagPerdeu} zerou o XP — segue jogando, mas não tem mais o que perder._` : '');

    const mencoes = [pendente.cobrador.raw, pendente.goleiro.raw].filter(Boolean);
    if (client.sendTextComMencoes) {
        await client.sendTextComMencoes(groupId, texto, mencoes, message.id.toString());
    } else {
        await client.sendText(groupId, texto);
    }
};

// Ficha de todo mundo do grupo que já jogou, ordenada por XP.
const listaXpDoGrupo = (groupId) =>
    Object.entries(dbPenaltis.data.jogadores[groupId] || {})
        .map(([id, f]) => ({
            id,
            nome: f.nome || id.split('@')[0],
            xp: typeof f.xp === 'number' ? f.xp : XP_INICIAL,
            gols: f.gols || 0,
            defesas: f.defesas || 0,
            cobrancas: f.cobrancas || 0,
            enfrentados: f.enfrentados || 0,
        }))
        // Desempate por defesa e não por gol: defender é 1/3, fazer gol é 2/3.
        // Entre dois com o mesmo XP, quem defendeu mais teve mais sorte contra.
        .sort((a, b) => b.xp - a.xp || b.defesas - a.defesas || b.gols - a.gols);

// !xp — comando único: o ranking do grupo, com a linha de quem pediu no rodapé
// quando ela não está no top 10. Um comando só de propósito: quem está em 14º é
// justamente quem mais quer ver o próprio número, e mandar essa pessoa decorar
// um segundo comando é a forma mais fácil de ela nunca ver.
const mostrarXp = async (client, message) => {
    const lista = listaXpDoGrupo(message.from);

    if (!lista.length) {
        await client.reply(message.from,
            `⊷「 🏆 XP do grupo 」⊷\n\nNinguém pontuou ainda por aqui.\n` +
            `Todo mundo começa com *${XP_INICIAL} xp* — o seu passa a contar na primeira cobrança.\n` +
            `- Comece com *.penalti @fulano*`,
            message.id.toString());
        return;
    }

    const medalha = ['🥇', '🥈', '🥉'];
    const linhas = lista.slice(0, 10).map((j, i) =>
        `${medalha[i] || `${i + 1}º`} *${j.nome}* — ${j.xp} xp`
    );

    const eu = canonicalRankingId(message.author);
    const pos = lista.findIndex(j => j.id === eu);
    // Só aparece se ficou de fora do top 10 — dentro dele já está na lista.
    const minhaLinha = pos >= 10
        ? `\n⋮\n${pos + 1}º *${lista[pos].nome}* — ${lista[pos].xp} xp _(você)_`
        : '';

    await client.reply(message.from,
        `⊷「 🏆 XP do grupo 」⊷\n\n${linhas.join('\n')}${minhaLinha}\n\n` +
        `_Começa com ${XP_INICIAL}. Cada duelo move ${XP_APOSTA} xp do perdedor pro vencedor._`,
        message.id.toString());
};

export { PENALTI_LADOS, PENALTI_TIMEOUT_MS, XP_INICIAL, XP_APOSTA, XP_MINIMO, penaltisPendentes, chavePenalti, PENALTI_REGEX, ehComandoPenalti, ehComandoXp, PENALTI_RESPOSTA_REGEX, parseLadoPenalti, ehRespostaPenalti, nomeExibivelPenalti, mencionadosDoPenalti, _penaltisMutexChain, withPenaltisMutex, fichaPenalti, transferirXp, registrarPenalti, cobrarPenalti, defenderPenalti, listaXpDoGrupo, mostrarXp };
