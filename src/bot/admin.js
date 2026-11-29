import { COMMANDS } from './comandos.js';
import { dbGrupos, dbGruposIlimitados, salvarGrupos } from '../core/db.js';
import { obterFilaConversas } from '../core/filas.js';
import { isSuperAdmin } from '../core/identidade.js';
import { extrairGroupId, listarGruposDoCliente } from '../whatsapp/grupos.js';
import { SOCKETS_ATIVOS, _clients, socketAtivo, usaFilaConversas } from '../whatsapp/sockets.js';

// Função para adicionar grupo ilimitado (somente super admin)
const adicionarGrupoIlimitado = async (client, message) => {
    // Verifica se é o super admin
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const input = message.body.replace(COMMANDS.ADD_ILIMITADO, '').trim();
    const groupId = input || message.from;

    await dbGruposIlimitados.read();

    if (dbGruposIlimitados.data.grupos.includes(groupId)) {
        await client.reply(message.from, `❌ O grupo ${groupId} já está na lista de ilimitados.`, message.id.toString());
        return;
    }

    dbGruposIlimitados.data.grupos.push(groupId);
    await dbGruposIlimitados.write();

    await client.reply(message.from, `✅ Grupo ${groupId} adicionado aos ilimitados!\n\n🔓 Este grupo agora pode seguir campeonatos ilimitados.`, message.id.toString());
};

// Função para remover grupo ilimitado (somente super admin)
const removerGrupoIlimitado = async (client, message) => {
    // Verifica se é o super admin
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const input = message.body.replace(COMMANDS.REMOVE_ILIMITADO, '').trim();
    const groupId = input || message.from;

    await dbGruposIlimitados.read();

    const index = dbGruposIlimitados.data.grupos.indexOf(groupId);
    if (index === -1) {
        await client.reply(message.from, `❌ O grupo ${groupId} não está na lista de ilimitados.`, message.id.toString());
        return;
    }

    dbGruposIlimitados.data.grupos.splice(index, 1);
    await dbGruposIlimitados.write();

    await client.reply(message.from, `✅ Grupo ${groupId} removido dos ilimitados!\n\nEste grupo agora tem limite de 5 campeonatos.`, message.id.toString());
};

// Função para listar grupos ilimitados (somente super admin)
const listarGruposIlimitados = async (client, message) => {
    // Verifica se é o super admin
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    await dbGruposIlimitados.read();

    if (dbGruposIlimitados.data.grupos.length === 0) {
        await client.reply(message.from, '📋 Nenhum grupo ilimitado cadastrado.', message.id.toString());
        return;
    }

    let mensagem = '🔓 *Grupos Ilimitados:*\n\n';
    dbGruposIlimitados.data.grupos.forEach((groupId, index) => {
        mensagem += `${index + 1}. ${groupId}\n`;
    });

    await client.reply(message.from, mensagem, message.id.toString());
};

// Lista, por socket (número do bot), quantos grupos cada um tem e quantos estão
// ATIVOS = grupos com campeonatos cadastrados (mesma definição usada pelo !todos).
const listarSockets = async (client, message) => {
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const grupos = dbGrupos.data.grupos || {};

    // Conta por socketId: total de grupos e quantos têm campeonatos cadastrados
    const contagem = {}; // socketId -> { total, ativos }
    for (const info of Object.values(grupos)) {
        const sid = info?.socketId ?? 1;
        if (!contagem[sid]) contagem[sid] = { total: 0, ativos: 0 };
        contagem[sid].total++;
        if (Array.isArray(info?.campeonatos) && info.campeonatos.length > 0) {
            contagem[sid].ativos++;
        }
    }

    // Sockets a exibir: os ativos (SOCKETS_ATIVOS) + qualquer um que ainda tenha grupos
    // no banco (o sock2 desativado aparece enquanto sobrar grupo apontando pra ele)
    const clientes = _clients;
    const ids = new Set();
    for (const i of SOCKETS_ATIVOS) ids.add(i);
    for (const sid of Object.keys(contagem)) ids.add(parseInt(sid, 10));
    const ordenados = [...ids].sort((a, b) => a - b);

    let totalGeral = 0, ativosGeral = 0;
    let msg = '📡 *Grupos por socket*\n';
    for (const sid of ordenados) {
        const c = contagem[sid] || { total: 0, ativos: 0 };
        totalGeral += c.total;
        ativosGeral += c.ativos;

        let numero = null;
        try { numero = (await clientes[sid]?.getHostNumber?.()) || null; } catch {}
        const numStr = numero || '—';
        // Adapter existir não quer dizer estar conectado: quando a sessão cai de
        // vez (401 sem snapshot, conexão substituída, número perdido) o objeto
        // continua lá e todo envio morre em "client is not connected". Antes
        // isso aparecia aqui como socket saudável.
        const adapter = clientes[sid];
        const status = !adapter
            ? (socketAtivo(sid) ? ' _(offline)_' : ' _(desativado)_')
            : ((adapter.getSockReadyState?.() ?? 1) === 1 ? '' : ' _(DESCONECTADO — sessão caída)_');

        msg += `\n*Socket ${sid}* — número ${numStr}${status}\n`;
        msg += `está com *${c.total}* grupos, mas apenas *${c.ativos}* ativos (campeonatos cadastrados)\n`;

        // Socket com fila de conversas (uma por vez) — mostra o estado atual
        if (usaFilaConversas(sid)) {
            const f = obterFilaConversas(sid).estado();
            const atual = f.conversaAtual
                ? (dbGrupos.data.grupos?.[f.conversaAtual]?.nome || f.conversaAtual)
                : '_(ociosa)_';
            msg += `🧵 fila de conversas: atendendo ${atual} · *${f.aguardando}* na espera\n`;
        }
    }
    msg += `\n━━━━━━━━━━━━━━\nTotal: *${totalGeral}* grupos · *${ativosGeral}* ativos`;

    await client.reply(message.from, msg, message.id.toString());
};

// ============================================================================
// !grupos e !sair — inventário e saída de grupos (EXCLUSIVO DO SUPER ADMIN)
// ----------------------------------------------------------------------------
// Escopo: o socket que RECEBEU a mensagem. Como cada número do bot é um socket
// distinto, mandar !grupos no PV do número 3 lista os grupos do sock3 — não é
// preciso passar parâmetro. Mesma lógica do !todos, que também age no socket que
// recebeu o comando.
//
// A listagem numerada fica guardada por socket para que o !sair <n> depois
// resolva o número de volta para o groupId. Expira em 30 min, para o admin não
// sair de um grupo errado usando uma lista velha (os índices mudam conforme o
// bot entra/sai de grupos).
// ============================================================================
const _listagemGrupos = new Map();   // socketId -> { itens: [], geradaEm }
const _LISTAGEM_TTL_MS = 30 * 60 * 1000;

// Quebra um texto longo em blocos, sem cortar linha no meio.
const _fatiarMensagem = (linhas, limite = 3000) => {
    const partes = [];
    let atual = '';
    for (const linha of linhas) {
        if (atual.length + linha.length + 1 > limite && atual) {
            partes.push(atual);
            atual = '';
        }
        atual += (atual ? '\n' : '') + linha;
    }
    if (atual) partes.push(atual);
    return partes;
};

// Monta o inventário cruzando o que o WhatsApp diz (grupos em que o número
// REALMENTE está) com o que o banco diz (campeonatos/times cadastrados).
// A lista do WhatsApp é a fonte da verdade sobre presença; o banco só entra
// para enriquecer. Assim um grupo do qual o bot foi removido não aparece.
const montarInventarioGrupos = async (client) => {
    const socketId = client._socketId || 1;
    // Pedido pelo admin (!grupos): vale a chamada real, não o cache de 3 min.
    const chats = await listarGruposDoCliente(client, { fresco: true });
    const listagemFalhou = !!chats.falhou;

    const itens = [];
    for (const chat of chats) {
        const groupId = extrairGroupId(chat?.id || chat?.chatId || chat);
        if (!groupId) continue;
        const g = dbGrupos.data.grupos[groupId] || null;
        const nome = chat?.name || chat?.subject || chat?.formattedTitle || g?.nome || groupId;

        itens.push({
            groupId,
            nome,
            participantes: chat?.participants?.length ?? null,
            campeonatos: Array.isArray(g?.campeonatos) ? g.campeonatos.length : 0,
            times: g?.times ? Object.keys(g.times).length : 0,
            timesSerieA: Array.isArray(g?.timesSerieA) ? g.timesSerieA.length : 0,
            noBanco: !!g,
            suspenso: !!g?.suspenso,
            // Bot está no grupo, mas o banco atribui o grupo a outro número.
            donoDivergente: g && (g.socketId ?? 1) !== socketId ? (g.socketId ?? 1) : null,
        });
    }

    itens.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

    // Grupos que o banco atribui a este socket mas em que o bot não está mais.
    // Separa os já SUSPENSOS (o bot saiu de propósito — !sair, sync — e o cadastro fica guardado) dos que o banco ainda acha ativos:
    // esses últimos são a anomalia que vale olhar; o sync de 30 min suspende.
    const foraDoGrupo = Object.entries(dbGrupos.data.grupos)
        .filter(([gid, g]) => (g.socketId ?? 1) === socketId && !itens.some(i => i.groupId === gid));
    const orfaos = foraDoGrupo.filter(([, g]) => !g.suspenso).map(([gid, g]) => g.nome || gid);
    const suspensos = foraDoGrupo.filter(([, g]) => g.suspenso).length;

    return { socketId, itens, orfaos, suspensos, listagemFalhou };
};

const listarGruposDoBot = async (client, message) => {
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const { socketId, itens, orfaos, suspensos, listagemFalhou } = await montarInventarioGrupos(client);

    if (listagemFalhou) {
        // Dizer "não está em nenhum grupo" aqui é mentira e assusta: o número
        // segue nos grupos, quem falhou foi a consulta (429 é o caso comum).
        const noBanco = Object.values(dbGrupos.data.grupos)
            .filter(g => (g?.socketId ?? 1) === socketId && !g?.suspenso).length;
        await client.reply(message.from,
            `⚠️ [Sock${socketId}] Não consegui listar os grupos agora (o WhatsApp limitou a consulta).\n` +
            `Os grupos continuam lá — o banco registra *${noBanco}* neste número.\n` +
            `_Tente de novo em um minuto._`,
            message.id.toString());
        return;
    }

    if (itens.length === 0) {
        await client.reply(message.from, `📭 [Sock${socketId}] Este número não está em nenhum grupo.`, message.id.toString());
        return;
    }

    // Guarda a listagem para o !sair <n> resolver o índice depois
    _listagemGrupos.set(socketId, { itens, geradaEm: Date.now() });

    let numero = null;
    try { numero = await client.getHostNumber(); } catch {}

    const totCamp = itens.reduce((s, i) => s + i.campeonatos, 0);
    const totTimes = itens.reduce((s, i) => s + i.times + i.timesSerieA, 0);
    const ativos = itens.filter(i => i.campeonatos > 0 || i.times > 0 || i.timesSerieA > 0).length;

    const linhas = [
        `📋 *Grupos do Sock${socketId}*${numero ? ` — número ${numero}` : ''}`,
        `_${itens.length} grupos · ${ativos} ativos · ${totCamp} campeonatos · ${totTimes} times_`,
        '━━━━━━━━━━━━━━',
        '',
    ];

    itens.forEach((it, idx) => {
        const flags = [];
        if (it.suspenso) flags.push('⏸️ suspenso');
        if (!it.noBanco) flags.push('⚠️ fora do banco');
        if (it.donoDivergente) flags.push(`🔀 banco diz sock${it.donoDivergente}`);

        const detalhes = [
            `🏆 ${it.campeonatos} camp.`,
            `⚽ ${it.times + it.timesSerieA} times`,
            it.participantes != null ? `👥 ${it.participantes}` : null,
        ].filter(Boolean).join(' · ');

        linhas.push(`*${idx + 1}.* ${it.nome}`);
        linhas.push(`     ${detalhes}`);
        if (flags.length) linhas.push(`     ${flags.join(' | ')}`);
        linhas.push('');
    });

    if (orfaos.length > 0 || suspensos > 0) {
        linhas.push('━━━━━━━━━━━━━━');
        if (orfaos.length > 0) {
            linhas.push(`⚠️ *${orfaos.length} grupo(s) ainda ativos no banco, mas o bot não está neles* _(o sync suspende em até 30 min)_:`);
            orfaos.slice(0, 10).forEach(n => linhas.push(`   • ${n}`));
            if (orfaos.length > 10) linhas.push(`   _...e mais ${orfaos.length - 10}_`);
        }
        if (suspensos > 0) {
            linhas.push(`⏸️ _${suspensos} grupo(s) suspensos deste número (o bot saiu; cadastro guardado — não contam no painel)._`);
        }
        linhas.push('');
    }

    linhas.push('━━━━━━━━━━━━━━');
    linhas.push('Para sair de um grupo: `!sair <número>`');
    linhas.push('_Ex.: `!sair 10` — mostra o grupo e pede confirmação._');
    const inativos = itens.length - ativos;
    if (inativos > 0) {
        linhas.push('');
        linhas.push(`Para sair dos *${inativos}* sem campeonato/time: \`!sair-inativos\``);
    }

    const partes = _fatiarMensagem(linhas);
    for (let i = 0; i < partes.length; i++) {
        const rodape = partes.length > 1 ? `\n\n_(parte ${i + 1}/${partes.length})_` : '';
        await client.sendText(message.from, partes[i] + rodape);
    }
};

// !sair <n> — pede confirmação mostrando o grupo. !sair <n> ok — executa.
// A confirmação existe porque sair de um grupo é irreversível pelo bot: só um
// admin humano do grupo pode readicionar o número. Um dígito errado tira o bot
// de um grupo ativo. Para pular a confirmação, use `!sair <n> ok` direto.
const sairDoGrupo = async (client, message, indice, confirmado) => {
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const socketId = client._socketId || 1;
    const reply = (txt) => client.reply(message.from, txt, message.id.toString());

    const listagem = _listagemGrupos.get(socketId);
    if (!listagem) {
        await reply('❌ Nenhuma listagem ativa. Rode `!grupos` primeiro.');
        return;
    }
    if (Date.now() - listagem.geradaEm > _LISTAGEM_TTL_MS) {
        _listagemGrupos.delete(socketId);
        await reply('⌛ A listagem expirou (30 min). Rode `!grupos` de novo — os números podem ter mudado.');
        return;
    }

    const item = listagem.itens[indice - 1];
    if (!item) {
        await reply(`❌ Número inválido. A lista do Sock${socketId} vai de 1 a ${listagem.itens.length}.`);
        return;
    }
    if (item.saiu) {
        await reply(`ℹ️ O bot já saiu de *${item.nome}* nesta listagem.`);
        return;
    }

    if (!confirmado) {
        await reply(
            `⚠️ *Confirmar saída do grupo?*\n\n` +
            `*${indice}.* ${item.nome}\n` +
            `🏆 ${item.campeonatos} campeonatos · ⚽ ${item.times + item.timesSerieA} times` +
            (item.participantes != null ? ` · 👥 ${item.participantes} membros` : '') + `\n\n` +
            `Envie \`!sair ${indice} ok\` para confirmar.\n` +
            `_O bot só volta se um admin do grupo readicionar o número._\n` +
            `_Os campeonatos/times ficam salvos e voltam sozinhos se ele for readicionado._`
        );
        return;
    }

    try {
        await client.leaveGroup(item.groupId);
    } catch (e) {
        await reply(`❌ Falha ao sair de *${item.nome}*: ${e.message}`);
        return;
    }

    // Suspende em vez de apagar: preserva campeonatos/times. Se o bot for
    // readicionado, reconciliarSocketDoGrupo reativa o grupo com tudo no lugar.
    const g = dbGrupos.data.grupos[item.groupId];
    if (g) {
        g.suspenso = true;
        g.saiuEm = new Date().toISOString();
        await salvarGrupos();
    }

    item.saiu = true;

    console.log(`👋 [Sock${socketId}] Saiu de "${item.nome}" (${item.groupId}) por comando do super admin`);
    await reply(
        `✅ Saí de *${item.nome}*.\n` +
        (g ? `_Cadastro preservado (suspenso) — volta sozinho se o bot for readicionado._` : '_Grupo não estava no banco._')
    );
};

// ============================================================================
// !sair-inativos [ok] — sai de TODOS os grupos deste socket que não têm nenhum
// campeonato NEM nenhum time cadastrado.
// ----------------------------------------------------------------------------
// "Inativo" aqui é o mesmo critério que o !grupos usa para contar os ativos:
// campeonatos + times + timesSerieA == 0. Grupo assim não recebe alerta de gol,
// pré-jogo nem ranking — o bot só ocupa vaga.
//
// Duas travas, porque sair é irreversível pelo bot (só um admin humano do grupo
// readiciona o número):
//   • sem `ok` a lista é só mostrada, nada acontece;
//   • o conjunto é RECALCULADO na confirmação, então um grupo que ganhou
//     campeonato entre a lista e o `ok` não é mais levado junto.
//
// As saídas são espaçadas: 13 leaveGroup em rajada é padrão de bot e chama
// atenção do anti-spam do WhatsApp.
// ============================================================================
const _saindoInativos = new Set(); // socketIds com uma limpeza em andamento

const sairDosGruposInativos = async (client, message, confirmado) => {
    if (!isSuperAdmin(message)) {
        await client.reply(message.from, '❌ Apenas o super administrador pode usar este comando.', message.id.toString());
        return;
    }

    const socketId = client._socketId || 1;
    const reply = (txt) => client.reply(message.from, txt, message.id.toString());

    if (_saindoInativos.has(socketId)) {
        await reply(`⏳ [Sock${socketId}] Já existe uma limpeza em andamento. Aguarde o resumo.`);
        return;
    }

    const ehInativo = (i) => i.campeonatos === 0 && i.times === 0 && i.timesSerieA === 0;
    const { itens } = await montarInventarioGrupos(client);
    const inativos = itens.filter(ehInativo);

    if (inativos.length === 0) {
        await reply(`✅ [Sock${socketId}] Nenhum grupo sem campeonato/time — não há de onde sair.`);
        return;
    }

    if (!confirmado) {
        const linhas = [
            `⚠️ *Sair de ${inativos.length} grupo(s)?*`,
            `_Sock${socketId} — nenhum deles tem campeonato nem time cadastrado._`,
            '━━━━━━━━━━━━━━',
            '',
        ];
        inativos.forEach((it, idx) => {
            const membros = it.participantes != null ? ` _(👥 ${it.participantes})_` : '';
            linhas.push(`*${idx + 1}.* ${it.nome}${membros}`);
        });
        linhas.push('');
        linhas.push('━━━━━━━━━━━━━━');
        linhas.push(`_Ficam de fora os ${itens.length - inativos.length} grupo(s) com campeonato ou time._`);
        linhas.push('Envie `!sair-inativos ok` para confirmar.');
        linhas.push('_Só um admin de cada grupo pode readicionar o número depois._');

        const partes = _fatiarMensagem(linhas);
        for (let i = 0; i < partes.length; i++) {
            const rodape = partes.length > 1 ? `\n\n_(parte ${i + 1}/${partes.length})_` : '';
            await client.sendText(message.from, partes[i] + rodape);
        }
        return;
    }

    _saindoInativos.add(socketId);
    try {
        await reply(`🧹 [Sock${socketId}] Saindo de *${inativos.length}* grupo(s) sem campeonato/time.\n_Pausa de 3–8s entre cada um._`);

        let saiu = 0;
        const falhas = [];

        for (let i = 0; i < inativos.length; i++) {
            const item = inativos[i];
            try {
                await client.leaveGroup(item.groupId);
                saiu++;

                // Suspende em vez de apagar: preserva o cadastro (mesmo vazio) e
                // deixa reconciliarSocketDoGrupo reativar se o bot voltar.
                const g = dbGrupos.data.grupos[item.groupId];
                if (g) {
                    g.suspenso = true;
                    g.saiuEm = new Date().toISOString();
                    await salvarGrupos();
                }

                console.log(`👋 [Sock${socketId}] Saiu de "${item.nome}" (${item.groupId}) — sem campeonato/time`);
            } catch (e) {
                falhas.push(`${item.nome}: ${e.message}`);
                console.error(`❌ [Sock${socketId}] Falha ao sair de "${item.nome}": ${e.message}`);
            }

            // Sinal de vida a cada 5, para uma limpeza longa não parecer travada
            if ((i + 1) % 5 === 0 && i < inativos.length - 1) {
                await client.sendText(message.from, `⏳ [Sock${socketId}] ${i + 1}/${inativos.length}...`);
            }

            if (i < inativos.length - 1) {
                await new Promise(r => setTimeout(r, 3000 + Math.floor(Math.random() * 5000)));
            }
        }

        // Invalida a listagem do !grupos: os índices mudaram, e um !sair <n>
        // usando a lista velha tiraria o bot do grupo errado.
        _listagemGrupos.delete(socketId);

        await client.sendText(message.from,
            `✅ [Sock${socketId}] Limpeza concluída: saí de *${saiu}/${inativos.length}* grupo(s).` +
            (falhas.length ? `\n\n❌ *${falhas.length} falha(s):*\n${falhas.map(f => `   • ${f}`).join('\n')}` : '') +
            `\n\n_Rode \`!grupos\` para ver a lista atualizada._`
        );
    } finally {
        _saindoInativos.delete(socketId);
    }
};

export { adicionarGrupoIlimitado, removerGrupoIlimitado, listarGruposIlimitados, listarSockets, _listagemGrupos, _LISTAGEM_TTL_MS, _fatiarMensagem, montarInventarioGrupos, listarGruposDoBot, sairDoGrupo, _saindoInativos, sairDosGruposInativos };
