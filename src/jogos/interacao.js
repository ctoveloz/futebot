import { _limparInvisiveis, isGroupAdmin } from '../bot/comandos.js';
import { dbGrupos, salvarGrupos } from '../core/db.js';
import { isSuperAdmin } from '../core/identidade.js';
import { forcaAtivas } from './forca.js';
import { penaltisPendentes } from './penalti.js';
import { quizAtivos, quizConvites } from './quiz.js';

// ============================================================================

// ============================================================================
// DEDUPE DOS JOGUINHOS ENTRE SOCKETS
// ----------------------------------------------------------------------------
// Quando dois números do bot estão no MESMO grupo, a mesma mensagem chega uma
// vez por socket e o handler roda duas vezes. Para comandos sem estado isso é
// invisível; para os joguinhos, não: na estreia da forca, um socket resolveu a
// palavra e apagou a partida, e o outro — encontrando o jogo já encerrado —
// leu "!forca atletico mineiro" como um começo novo e respondeu "Espera 9min".
// O mesmo já tinha acontecido no quiz ("já tem um convite aberto").
//
// O id da mensagem é atribuído por quem ENVIOU, então os dois sockets veem o
// mesmo id — é o que permite deduplicar. Preferi isto a filtrar pelo socket
// dono do grupo (dbGrupos[].socketId): grupo com socketId ausente ou
// desatualizado deixaria de jogar em silêncio, o que é pior que uma resposta
// repetida.
const _jogosProcessados = new Set();
const _JOGOS_PROCESSADOS_MAX = 2000;
const jogoJaProcessado = (message) => {
    const id = message?.id?.toString?.();
    if (!id) return false;                 // sem id, não dá para deduplicar
    if (_jogosProcessados.has(id)) return true;
    _jogosProcessados.add(id);
    if (_jogosProcessados.size > _JOGOS_PROCESSADOS_MAX) {
        _jogosProcessados.delete(_jogosProcessados.values().next().value);
    }
    return false;
};

// ============================================================================
// JOGOS DE INTERAÇÃO — liga/desliga por grupo e um de cada vez
//
// Pênalti, quiz e forca são divertidos, mas tiram o foco de grupo que existe
// para acompanhar jogo. Então:
//  • O admin do grupo liga/desliga com !games on|off (persistido em
//    banco de grupos como `interacaoDesligada`; ausente = ligado).
//  • Só UM jogo por vez no grupo: com forca rolando ninguém abre quiz nem
//    pênalti, e vice-versa. O !xp (só consulta) não conta como jogo.
// ============================================================================
const interacaoDesligada = (groupId) => !!dbGrupos.data.grupos?.[groupId]?.interacaoDesligada;

// Qual jogo está aberto no grupo agora: 'forca' | 'quiz' | 'pênalti' | null.
// Convite de quiz e cobrança de pênalti pendentes contam — o jogo já começou
// para quem foi marcado.
const jogoEmAndamento = (groupId) => {
    if (forcaAtivas.has(groupId)) return 'forca';
    if (quizAtivos.has(groupId)) return 'quiz';
    const prefixo = `${groupId}|`;
    for (const k of quizConvites.keys()) if (k.startsWith(prefixo)) return 'quiz';
    for (const k of penaltisPendentes.keys()) if (k.startsWith(prefixo)) return 'pênalti';
    return null;
};

// Aviso "outro jogo em andamento". Devolve true se bloqueou.
const bloquearSeOutroJogo = async (client, message, meuJogo) => {
    const atual = jogoEmAndamento(message.from);
    if (!atual || atual === meuJogo) return false;
    const emoji = { forca: '🪢', quiz: '🧠', 'pênalti': '⚽' }[atual] || '🕹️';
    await client.reply(message.from,
        `⊷「 🕹️ Interação 」⊷\n\n⏳ Já tem *${atual}* ${emoji} rolando neste grupo. É um jogo por vez — espera terminar.`,
        message.id.toString()).catch(() => {});
    return true;
};

// !games on|off — admin do grupo (ou super admin). Sem argumento mostra o estado.
const ehComandoInteracao = (body) =>
    /^[!.]\s*games?(\s+\S+)?\s*$/i.test(_limparInvisiveis(body || '').normalize('NFKC'));
const argumentoInteracao = (body) => {
    const m = _limparInvisiveis(body || '').normalize('NFKC').match(/^[!.]\s*games?\s+(\S+)\s*$/i);
    return m ? m[1].toLowerCase() : null;
};

const configurarInteracao = async (client, message) => {
    const groupId = message.from;
    const arg = argumentoInteracao(message.body);
    const ligada = !interacaoDesligada(groupId);
    const estado = () => ligada
        ? '✅ *Jogos de interação LIGADOS* neste grupo (.penalti, !quiz, !forca, !xp).'
        : '🔕 *Jogos de interação DESLIGADOS* neste grupo.';

    if (!arg) {
        await client.reply(groupId,
            `⊷「 🕹️ Interação 」⊷\n\n${estado()}\n\n_Administradores: *!games off* desliga · *!games on* liga._`,
            message.id.toString());
        return;
    }
    if (!isGroupAdmin(message) && !isSuperAdmin(message)) {
        await client.reply(groupId, '❌ Apenas administradores do grupo podem ligar ou desligar os jogos de interação.', message.id.toString());
        return;
    }
    const querLigar = ['on', 'ligar', 'ligado', 'sim', 'ativar'].includes(arg);
    const querDesligar = ['off', 'desligar', 'desligado', 'nao', 'não', 'desativar'].includes(arg);
    if (!querLigar && !querDesligar) {
        await client.reply(groupId, `⊷「 🕹️ Interação 」⊷\n\n❌ Use *!games on* ou *!games off*.`, message.id.toString());
        return;
    }
    const g = dbGrupos.data.grupos[groupId];
    if (!g) {
        await client.reply(groupId, '❌ Grupo ainda não cadastrado — mande *!menu* primeiro.', message.id.toString());
        return;
    }
    if (querDesligar) g.interacaoDesligada = true; else delete g.interacaoDesligada;
    await salvarGrupos();

    // Desligar encerra o que estiver aberto: não faz sentido o grupo seguir
    // chutando letra num jogo que o admin acabou de proibir.
    if (querDesligar) {
        const forca = forcaAtivas.get(groupId);
        if (forca) { clearTimeout(forca.timer); forcaAtivas.delete(groupId); }
        for (const k of [...quizConvites.keys()]) if (k.startsWith(`${groupId}|`)) quizConvites.delete(k);
        for (const k of [...penaltisPendentes.keys()]) if (k.startsWith(`${groupId}|`)) penaltisPendentes.delete(k);
    }

    await client.reply(groupId,
        `⊷「 🕹️ Interação 」⊷\n\n${querDesligar
            ? '🔕 *Jogos de interação desligados.* Partida em andamento foi encerrada. O grupo segue com alertas, INFO PRÉ-JOGO e bolão normalmente.'
            : '✅ *Jogos de interação ligados!* .penalti, !quiz, !forca e !xp voltaram.'}`,
        message.id.toString());
    console.log(`🕹️ Interação ${querDesligar ? 'DESLIGADA' : 'ligada'} em ${g.nome || groupId} por ${message.author}`);
};

// Comando de jogo num grupo com interação desligada: avisa 1x a cada 10 min.
const _avisoInteracaoDesligadaEm = new Map();
const avisarInteracaoDesligada = async (client, message) => {
    const agora = Date.now();
    if (agora - (_avisoInteracaoDesligadaEm.get(message.from) || 0) < 10 * 60 * 1000) {
        try { await client.react(message.id.toString(), '🔕'); } catch {}
        return;
    }
    _avisoInteracaoDesligadaEm.set(message.from, agora);
    await client.reply(message.from,
        `⊷「 🕹️ Interação 」⊷\n\n🔕 Os jogos de interação estão *desligados* neste grupo pelo administrador.`,
        message.id.toString()).catch(() => {});
};

export { _jogosProcessados, _JOGOS_PROCESSADOS_MAX, jogoJaProcessado, interacaoDesligada, jogoEmAndamento, bloquearSeOutroJogo, ehComandoInteracao, argumentoInteracao, configurarInteracao, _avisoInteracaoDesligadaEm, avisarInteracaoDesligada };
