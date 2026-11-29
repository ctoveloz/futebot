// ============================================================================
// adapter.js — a mesma superfície open-wa que o bot já consome, agora por cima
// de um WaClient do Zapo.
// ----------------------------------------------------------------------------
// Substitui criarClientAdapter() do bot. O objeto público é
// IDÊNTICO ao anterior: mesmos métodos, mesmas assinaturas, mesmos formatos de
// `message` e `chat`. Nenhum comando, palpite, ranking ou rotina do bot muda.
//
// O que ENCOLHEU em relação à versão Baileys, e por quê:
//
//   • cacheMsgGlobal / getMessage  — o Zapo tem um domínio de cache `retry`
//     próprio; o reenvio quando o destinatário pede retry é interno.
//   • groupMetadataCache           — virou o cache `groupMetadata` do store.
//   • _opcoesEnvio / ephemeralExpiration — o Zapo carimba a duração de
//     mensagens temporárias sozinho em envios de grupo.
//   • normalizeMessageContent caseiro — agora é `unwrapMessage` da lib.
//   • _contextInfoDe caseiro       — agora é `getContextInfo` da lib.
//   • detecção de grupo por sufixo — `key.isGroup` vem pronto no evento.
//   • adaptarParticipantes         — participantes já trazem isAdmin booleano
//     e o par lid/phoneNumber, sem normalizar sufixo ":0" na mão.
// ============================================================================

import { unwrapMessage, getContextInfo } from 'zapo-js';
import { existsSync } from 'node:fs';
import { dbg, etapa } from './debug.js';

/**
 * @param {import('zapo-js').WaClient} client
 * @param {{
 *   limparInvisiveis: (t: string) => string,
 *   lidToJid: Map<string,string>,
 *   sessionId: string,
 *   caminhoSqlite: string,
 *   store: import('zapo-js').WaStore,
 * }} deps
 *
 * `sessionId` e `caminhoSqlite` vêm por parâmetro porque o WaClient guarda os
 * stores num campo PRIVADO — não dá para alcançá-los pelo client.
 */
export function criarClientAdapter(client, deps) {
    const { limparInvisiveis, lidToJid, sessionId, caminhoSqlite, store } = deps;

    // ── Helpers JID ──────────────────────────────────────────────────────────
    // O bot inteiro fala @c.us (herança do open-wa); o protocolo fala
    // @s.whatsapp.net. Grupos (@g.us) e LIDs (@lid) passam intactos.
    const paraProtocolo = (id) =>
        typeof id === 'string' ? id.replace('@c.us', '@s.whatsapp.net') : id;
    const paraBot = (id) =>
        typeof id === 'string' ? id.replace('@s.whatsapp.net', '@c.us') : id;
    // Remove o sufixo de dispositivo ":12" que aparece em jids de participante.
    const semDispositivo = (id) =>
        typeof id === 'string' ? id.replace(/:\d+@/, '@') : id;

    // ── messageStore: id → evento (para quote e react) ───────────────────────
    // Continua necessário: options.quote e o alvo da reação são endereçados
    // pelo evento/key original, e o bot só guarda o id da mensagem.
    // O que sumiu daqui foi o cacheMsgGlobal — o retry agora é da lib.
    const messageStore = new Map();
    const MESSAGE_STORE_MAX = 5000; // 500 esvaziava rápido em picos de palpites
    const guardar = (id, ev) => {
        messageStore.set(id, ev);
        if (messageStore.size > MESSAGE_STORE_MAX) {
            messageStore.delete(messageStore.keys().next().value);
        }
    };

    // ── chatStore: jid → { id, isGroup, name } ───────────────────────────────
    const chatStore = new Map();

    // Última lista de grupos conhecida — devolvida quando a conexão cai no meio
    // de um getAllGroups, em vez de propagar erro e zerar o fallback do bot.
    let ultimosGrupos = [];

    // ── Metadata de grupo ────────────────────────────────────────────────────
    // Sem cache local: o próprio store do Zapo tem o domínio `groupMetadata`
    // (declare cacheProviders.groupMetadata no createStore para persistir).
    const metaDeGrupo = async (jid) => {
        const fim = etapa('grupo', 'queryGroupMetadata', { jid });
        try {
            const m = await client.group.queryGroupMetadata(jid);
            fim({ subject: m?.subject, membros: m?.participants?.length, modo: m?.addressingMode });
            return m;
        } catch (e) {
            fim({ erro: e.message });
            dbg('grupo', '⚠ metadata falhou', { jid, erro: e.message });
            return null;
        }
    };

    // ── Aprendizado persistente de pares LID ↔ número ────────────────────────
    // O Baileys mantinha um lid-mapping em disco. No Zapo o lar disso é a
    // tabela de contatos — mas ela só se popula sozinha via history sync, que
    // desligamos (o bot tem banco próprio). Numa sessão pareada do zero ela
    // nasceria vazia e o mapa morreria a cada restart, voltando a contar @lid e
    // número como duas pessoas no ranking.
    //
    // Então gravamos o que aprendemos. Enfileirado e descarregado em lote: um
    // upsert por mensagem seria escrita à toa num caminho quente.
    const paresPendentes = new Map();
    let flushAgendado = null;

    const descarregarPares = async () => {
        flushAgendado = null;
        if (!paresPendentes.size || !store) return;
        const lote = [...paresPendentes.entries()].map(([lid, jid]) => ({
            jid, lid, phoneNumber: jid.split('@')[0], lastUpdatedMs: Date.now(),
        }));
        paresPendentes.clear();
        try {
            await store.session(sessionId).contacts.upsertBatch(lote);
            dbg('lid', 'pares persistidos', { n: lote.length });
        } catch (e) {
            dbg('lid', '⚠ falha ao persistir pares', { erro: e.message });
        }
    };

    // Registra na memória e agenda a gravação.
    const aprenderPar = (lid, jid) => {
        if (!lid?.endsWith('@lid') || !jid || jid.endsWith('@lid')) return;
        const l = semDispositivo(lid);
        const j = semDispositivo(jid);
        if (lidToJid.get(l) === j) return;      // já conhecido, nada a fazer
        lidToJid.set(l, j);
        paresPendentes.set(l, j);
        if (!flushAgendado) {
            flushAgendado = setTimeout(descarregarPares, 10000);
            flushAgendado.unref?.();
        }
    };

    // ── Participantes → formato que o bot consome ────────────────────────────
    // O bot compara `p.id._serialized === message.author`.
    const adaptarParticipantes = (participantes = []) =>
        participantes.map((p) => {
            // Cada participante traz os dois endereços, mas o LADO em que cada
            // um vem depende do modo do grupo: em grupo endereçado por LID o
            // stanza é <participant jid="…@lid" phone_number="…@s.whatsapp.net">
            // — NÃO existe atributo `lid`, então p.lid vem vazio e o LID mora
            // em p.jid. Checar `p.lid && p.phoneNumber` só aprendia o par em
            // grupo endereçado por número; nos de LID (a maioria) a lista de
            // membros nunca alimentava o mapa, e o ranking ficava com a mesma
            // pessoa em duas linhas (@lid antigo + número novo) até ela mandar
            // uma mensagem depois do restart.
            const ehLid = (id) => typeof id === 'string' && id.endsWith('@lid');
            const lid = p.lid || (ehLid(p.jid) ? p.jid : null);
            const numero = p.phoneNumber || (p.jid && !ehLid(p.jid) ? p.jid : null);
            if (lid && numero) aprenderPar(lid, numero);

            const resolvido = numero
                || (ehLid(p.jid) ? (lidToJid.get(semDispositivo(p.jid)) || p.jid) : p.jid)
                || '';

            return {
                id: { _serialized: paraBot(semDispositivo(resolvido)) },
                isAdmin: p.isAdmin || p.isSuperAdmin,
                isSuperAdmin: p.isSuperAdmin,
            };
        });

    // ── Grupo → shape de chat do open-wa ─────────────────────────────────────
    const adaptarChat = (meta) => {
        const parts = adaptarParticipantes(meta.participants || []);
        return {
            id: meta.jid,
            chatId: meta.jid,
            isGroup: true,
            name: meta.subject,
            formattedTitle: meta.subject,
            pic: null,                 // null ≠ "ERROR: 401"; o bot trata null
            groupMetadata: { participants: parts },
            participants: parts,
        };
    };

    // ── Mensagem → shape do open-wa ──────────────────────────────────────────
    const adaptarMensagem = async (ev) => {
        const k = ev.key;
        const isGroup = k.isGroup;   // vem pronto: sem checar sufixo @g.us

        // Em PV endereçado por LID, remoteJidAlt traz o número real.
        const jid = (!isGroup && k.remoteJidAlt) ? k.remoteJidAlt : k.remoteJid;
        const autorBruto = isGroup ? (k.participant || '') : jid;

        // ⚠️ Desembrulhar SEMPRE antes de ler o texto. Em grupo com mensagens
        // temporárias tudo chega dentro de ephemeralMessage; ler
        // message.conversation direto devolve vazio e o bot fica mudo só
        // naquele grupo. Mesma história com mensagem editada e documento
        // legendado. Antes isso era um normalizeMessageContent caseiro.
        const conteudo = (ev.message ? unwrapMessage(ev.message) : null) || {};

        const texto = limparInvisiveis(
            conteudo.conversation ||
            conteudo.extendedTextMessage?.text ||
            conteudo.imageMessage?.caption ||
            conteudo.videoMessage?.caption ||
            conteudo.buttonsResponseMessage?.selectedDisplayText ||
            conteudo.listResponseMessage?.title || ''
        );

        // O contextInfo não mora só no extendedTextMessage: responder com foto
        // legendada põe o contexto no imageMessage. getContextInfo varre a
        // primeira submensagem que o carrega.
        const ctx = getContextInfo(conteudo);
        const citadaNorm = ctx?.quotedMessage ? unwrapMessage(ctx.quotedMessage) : null;
        const quotedMsg = citadaNorm
            ? {
                body: limparInvisiveis(
                    citadaNorm.conversation ||
                    citadaNorm.extendedTextMessage?.text ||
                    citadaNorm.imageMessage?.caption ||
                    citadaNorm.videoMessage?.caption ||
                    citadaNorm.documentMessage?.caption || ''
                ),
                id: ctx.stanzaId,
                from: paraBot(ctx.participant || jid),
              }
            : null;

        // Pré-resolve o chat para que formattedTitle e participants estejam
        // disponíveis quando o handler do bot acessar message.chat.*
        let chat = { pic: null, formattedTitle: '', groupMetadata: null, participants: null };
        if (isGroup) {
            const meta = await metaDeGrupo(k.remoteJid);
            if (meta) chat = adaptarChat(meta);
        }

        // ── LID → número ─────────────────────────────────────────────────────
        // Ordem, da fonte mais confiável para a menos:
        //  1) participantAlt / remoteJidAlt — a PRÓPRIA mensagem traz o número
        //     quando o autor é endereçado por LID. Grátis, sem rede, nunca
        //     obsoleto, e cobre até membro recém-chegado.
        //  2) lidToJid — alimentado pela metadata do grupo e pelo store de
        //     contatos (semeado no boot). Cobre quem já foi visto.
        //  3) o próprio @lid — não perde o palpite, só fica sem número.
        const registrar = (lid, real) => aprenderPar(lid, real);
        registrar(autorBruto, k.participantAlt);
        registrar(jid, k.remoteJidAlt);

        const resolver = (id, alt) => {
            if (!id?.endsWith('@lid')) return id;
            if (alt && !alt.endsWith('@lid')) return alt;
            return lidToJid.get(id) || id;
        };

        // ── Menções ──────────────────────────────────────────────────────────
        // Duas listas, de propósitos opostos — trocar uma pela outra quebra
        // coisas diferentes:
        //  • mentionedJidList — resolvida para @c.us. É a IDENTIDADE: serve de
        //    chave de banco e de comparação com message.author, do mesmo jeito
        //    que o palpite já grava o autor.
        //  • _mentionedRaw    — o endereço EXATO que veio na stanza (@lid num
        //    grupo endereçado por LID). É o que precisa VOLTAR em `mentions`
        //    num envio: marcar alguém pelo número num grupo LID não renderiza
        //    a menção, sai texto morto e a pessoa não é notificada.
        const mencoesBrutas = (ctx?.mentionedJid || []).map(semDispositivo);
        const mentionedJidList = mencoesBrutas.map((m) => paraBot(resolver(m, null)));

        dbg('msg', 'adaptada', {
            id: k.id, grupo: isGroup, chat: k.remoteJid,
            autorBruto, autorAlt: k.participantAlt ?? '(sem alt)',
            autorFinal: resolver(autorBruto, k.participantAlt),
            temTexto: !!texto, temQuote: !!quotedMsg,
            offline: !!ev.offline, membros: chat.participants?.length ?? 0,
        });

        return {
            id: k.id,
            from: paraBot(semDispositivo(resolver(jid, k.remoteJidAlt))),
            author: paraBot(semDispositivo(resolver(autorBruto, k.participantAlt))),
            body: texto,
            isGroupMsg: isGroup,
            fromMe: k.fromMe,
            notifyName: ev.pushName || '',
            // ── Mensagem ao vivo ou backlog? ─────────────────────────────────
            // `true` quando a stanza veio no despejo da fila offline, e não ao
            // vivo. O Baileys não distinguia: depois de um restart o bot
            // reprocessava palpites de uma rodada já encerrada como se
            // tivessem acabado de chegar, sem nada no evento que permitisse
            // saber. O bot ainda NÃO usa este campo — expor é decisão de
            // plumbing; descartar palpite atrasado é decisão de produto.
            _offline: !!ev.offline,
            _timestamp: ev.timestampSeconds ?? null,
            quotedMsg,
            mentionedJidList,   // @c.us — identidade
            _mentionedRaw: mencoesBrutas,  // endereço cru — para remarcar no envio
            // Mesma distinção do par acima, aplicada ao autor: `author` é a
            // identidade (@c.us), `_authorRaw` é o endereço que o grupo usa.
            // Marcar quem escreveu pelo @c.us num grupo LID não renderiza.
            _authorRaw: paraBot(semDispositivo(autorBruto)),
            chat,
            // Conteúdo já desembrulhado — quem precisa de mídia usa isto, não
            // _raw.message, que vem embrulhado em grupo com temporárias.
            _conteudo: conteudo,
            sender: {
                id: { _serialized: paraBot(semDispositivo(resolver(autorBruto, k.participantAlt))) },
                // O Zapo não expõe thumb de perfil no evento; assumimos
                // disponível para não bloquear o fluxo de join-por-link no PV.
                profilePicThumbObj: { eurl: 'available' },
            },
            _raw: ev,   // evento inteiro: serve de alvo para quote/react/download
        };
    };

    // ── Estado de conexão ────────────────────────────────────────────────────
    let conectado = true;   // o adapter é criado depois do 'open'
    let ignorados = 0;      // stanzas derrubadas pelo ignoreKey

    // Callbacks do bot, guardados para re-registro quando o client for trocado
    let cbMensagem = null;
    let cbChamada = null;
    let cbGrupo = null;

    // ── Mensagens que não chegaram decifradas ────────────────────────────────
    // Falha de descriptografia é a causa mais provável de "palpite que some sem
    // erro": a mensagem nunca chega legível ao bot.
    //
    // No Baileys isso só era detectável raspando console.error à procura de
    // "Session error:" / "Failed to decrypt message", porque o libsignal
    // escrevia direto no console — daí o monkey-patch global que existia no
    // arquivo principal antigo. O Zapo emite `message_unavailable`, um evento tipado
    // que ainda diz se a lib PEDIU o reenvio (`resendRequested`). Isso separa
    // "vai chegar daqui a pouco" de "perdeu-se de vez", que a raspagem de log
    // nunca conseguiu distinguir.
    const ultimoAviso = new Map();
    const avisarIndecifravel = (rjid, motivo) => {
        if (!rjid) return;
        const agora = Date.now();
        if (agora - (ultimoAviso.get(rjid) || 0) < 60000) return;
        ultimoAviso.set(rjid, agora);
        console.warn(`⚠️ Mensagem sem conteúdo em ${rjid} — ${motivo}`);
    };

    // ── Filtro + despacho de mensagem ────────────────────────────────────────
    // Uma função só, usada tanto no registro inicial quanto no re-registro pós
    // reconexão. Na versão Baileys existiam DUAS cópias com filtros diferentes
    // e o bot mudava de comportamento depois da primeira queda.
    const processarMensagem = async (ev) => {
        const k = ev.key;
        dbg('msg', '← recebida', {
            id: k?.id, chat: k?.remoteJid, grupo: k?.isGroup,
            fromMe: k?.fromMe, offline: !!ev.offline, temHandler: !!cbMensagem });
        if (!cbMensagem) return;
        const rjid = k.remoteJid || '';

        // As próprias mensagens do bot não viram comando. O cache de retry que
        // elas alimentavam agora é interno da lib.
        const descartar = (motivo) => { dbg('msg', `✗ descartada: ${motivo}`, { id: k.id, chat: rjid }); };

        if (k.fromMe) { descartar('fromMe'); return; }

        if (k.isBroadcast || rjid.endsWith('@broadcast')) { descartar('broadcast'); return; }
        if (k.isNewsletter) { descartar('newsletter'); return; }
        if (!ev.message) { avisarIndecifravel(rjid, 'sem payload'); descartar('sem payload'); return; }

        const conteudo = unwrapMessage(ev.message) || {};
        if (conteudo.protocolMessage) { descartar('protocolMessage'); return; }
        if (conteudo.reactionMessage) { descartar('reactionMessage'); return; }
        if (conteudo.senderKeyDistributionMessage) { descartar('senderKeyDistribution'); return; }
        if (conteudo.viewOnceMessage) { descartar('viewOnce'); return; }

        // PV: ignora o que não carrega texto algum (sticker, áudio, mídia sem
        // legenda). A legenda conta — é como o super admin manda "!todos" com
        // imagem pelo privado.
        if (!k.isGroup) {
            const temTexto =
                conteudo.conversation ||
                conteudo.extendedTextMessage?.text ||
                conteudo.imageMessage?.caption ||
                conteudo.videoMessage?.caption;
            if (!temTexto) { descartar('PV sem texto (sticker/áudio/mídia sem legenda)'); return; }
        }

        dbg('msg', '→ entregando ao bot', { id: k.id, chat: rjid, tipo: Object.keys(conteudo)[0] });
        guardar(k.id, ev);
        try { await cbMensagem(await adaptarMensagem(ev)); }
        catch (err) { console.error('❌ Erro no onMessage adapter:', err.message); }
    };

    // ── Registro dos listeners internos ──────────────────────────────────────
    function registrarEventos(c) {
        c.on('connection', (e) => { conectado = e.status === 'open'; });

        // ── Descartar ANTES de descriptografar ───────────────────────────────
        // O bot nunca usou status/stories nem canais, mas no Baileys não havia
        // como recusá-los: toda atualização de status de todo contato chegava,
        // era decifrada (Signal, custo de CPU) e só então descartada no filtro —
        // vezes três, um por socket. `ignoreKey` derruba a stanza antes de
        // qualquer decodificação ou persistência, e ainda manda o ack para o
        // servidor parar de reentregar.
        c.ignoreKey((ctx) => {
            const jid = ctx.remoteJid || '';
            const dropar = jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
            if (dropar) {
                ignorados++;
                // Só de tempos em tempos: status de contato é alto volume, e é
                // justamente por isso que descartar antes de decifrar importa.
                if (ignorados % 25 === 1) dbg('ignore', 'stanzas descartadas pré-decrypt', { total: ignorados, ultimo: jid });
            }
            return dropar;
        });

        // ── Fila offline pós-restart ─────────────────────────────────────────
        // Depois de um restart do PM2 o WhatsApp despeja tudo que chegou
        // enquanto o bot esteve fora. Sem isto no log, um pico de palpites
        // antigos é indistinguível de tráfego ao vivo.
        c.on('offline_resume', (e) => {
            if (e.status === 'complete') {
                console.log(`📥 Fila offline drenada: ${e.totalStanzas} stanzas.`);
            } else if (e.totalStanzas > 20) {
                console.log(`📥 Drenando fila offline: faltam ${e.remainingStanzas}/${e.totalStanzas}…`);
            }
        });

        // Um evento só para criação/mudança de grupo — antes eram três
        // (groups.upsert, groups.update, group-participants.update) e ainda
        // era preciso invalidar o cache de metadata na mão.
        c.on('group', (e) => {
            const jid = e.groupJid ?? e.chatJid;
            if (!jid) return;
            if (e.subject) chatStore.set(jid, { id: jid, isGroup: true, name: e.subject });

            // "Fui adicionado a um grupo": no Baileys era groups.upsert, que só
            // disparava nesse caso. Aqui o evento é genérico, então filtramos:
            // criação do grupo, ou um `add` cujos participantes incluem o bot.
            if (!cbGrupo) return;
            const meuJid = client.getCredentials()?.meJid ?? '';
            const meuLid = client.getCredentials()?.meLid ?? '';
            const meuNumero = String(meuJid).split(':')[0].split('@')[0];
            const souEu = (p) =>
                [p.jid, p.phoneJid, p.lidJid].some((x) =>
                    x && (x.startsWith(meuNumero) || x === meuLid));

            const fuiAdicionado =
                e.action === 'create' ||
                (e.action === 'add' && (e.participants ?? []).some(souEu));

            if (fuiAdicionado) {
                metaDeGrupo(jid).then((meta) => { if (meta) cbGrupo(adaptarChat(meta)); });
            }
        });

        c.on('message', processarMensagem);

        // Substitui a raspagem de console.error que o Baileys obrigava.
        c.on('message_unavailable', (ev) => {
            const rjid = ev.key?.remoteJid || '';
            // view_once / hosted / bot NÃO são perdas: o WhatsApp simplesmente
            // não entrega esse conteúdo a dispositivos companheiros, e nenhum
            // deles pode ser palpite — visualização única só existe para mídia,
            // e palpite é texto. Avisar aqui seria ruído garantido.
            if (ev.kind !== 'other') {
                dbg('msg', 'placeholder não-recuperável (esperado)', { kind: ev.kind, chat: rjid });
                return;
            }
            if (ev.resendRequested) {
                // Único tipo recuperável: a lib pediu reenvio e o payload chega
                // depois como `message` com o mesmo key.id.
                dbg('msg', 'aguardando reenvio do primário', { id: ev.key?.id, chat: rjid });
            } else {
                // Fanout que falhou e passou da janela de idade: ISTO sim pode
                // ter sido um palpite que nunca vai chegar.
                avisarIndecifravel(rjid, 'PERDIDA — fanout sem reenvio possível (pode ter sido palpite)');
            }
        });

        if (cbChamada) {
            // O core do Zapo REPORTA chamadas mas não rejeita — isso exige o
            // plugin @zapo-js/voip (arrasta WebRTC nativo). Mantemos `reject`
            // na assinatura para o bot não quebrar; ela usa client.voip quando
            // o plugin estiver instalado e vira no-op quando não estiver.
            c.on('call', (ev) => {
                cbChamada({
                    ...ev,
                    reject: () => client.voip?.rejectCall?.(ev.callId ?? ev.id)?.catch?.(() => {}),
                });
            });
        }
    }

    registrarEventos(client);

    // Todo envio (texto, mídia, reply, menção, reação) passa aqui.
    const enviar = (jid, conteudo, opcoes) => client.message.send(jid, conteudo, opcoes);

    // ── Objeto público — assinatura idêntica à versão Baileys ────────────────
    const publico = {
        _pendingCommands: new Map(),   // sobrescrito pelo bloco do dashboard

        // ── Envio ────────────────────────────────────────────────────────────
        // Sem _opcoesEnvio: a duração de mensagens temporárias do grupo é
        // carimbada pela própria lib.
        sendText: async (jid, text) => {
            const fim = etapa('envio', 'sendText', { jid, chars: text?.length });
            try {
                const r = await enviar(paraProtocolo(jid), text);
                fim({ id: r?.id ?? r?.stanzaId, modo: r?.ack?.addressingMode });
                return r;
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        // ⚠️ mimetype é obrigatório quando não há WaMediaProcessor configurado,
        // e o bot passa Buffer cru. Buffer é Uint8Array, então `media` aceita
        // direto — mas o tipo precisa ser declarado ou o build da mídia lança.
        // mimetype opcional: declarar jpeg num PNG faz o WhatsApp recusar a mídia.
        sendImage: async (jid, imageBuffer, caption = '', mimetype = 'image/jpeg') => {
            const fim = etapa('envio', 'sendImage', { jid, bytes: imageBuffer?.length });
            try {
                const r = await enviar(paraProtocolo(jid), {
                    type: 'image', media: imageBuffer, mimetype, caption,
                });
                fim({ id: r?.id ?? r?.stanzaId });
                return r;
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        // Preview de convite SEM entrar: devolve o JID e o nome do grupo. É o
        // que permite ligar "quem pediu o bot no PV" ao grupo antes de o bot
        // ser adicionado nele.
        infoConvite: async (link) => {
            const m = String(link).match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/);
            if (!m) throw new Error('Link de grupo inválido: ' + link);
            const fim = etapa('grupo', 'infoConvite', { codigo: m[1] });
            try {
                const info = await client.group.queryGroupInviteInfo(m[1]);
                fim({ jid: info?.jid, subject: info?.subject, size: info?.size });
                return { id: info?.jid || null, nome: info?.subject || '', membros: info?.size ?? null };
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        sendVideo: async (jid, videoBuffer, caption = '') => {
            const fim = etapa('envio', 'sendVideo', { jid, bytes: videoBuffer?.length });
            try {
                const r = await enviar(paraProtocolo(jid), {
                    type: 'video', media: videoBuffer, mimetype: 'video/mp4', caption,
                });
                fim({ id: r?.id ?? r?.stanzaId });
                return r;
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        reply: async (jid, text, quotedMsgId) => {
            const alvo = messageStore.get(quotedMsgId);
            dbg('envio', 'reply', { jid, quotedMsgId, achouAlvo: !!alvo, storeSize: messageStore.size });
            if (!alvo) dbg('envio', '⚠ quote perdido — messageStore não tem o id (vai sem citação)', { quotedMsgId });
            return enviar(
                paraProtocolo(jid),
                text,
                alvo ? { quote: alvo } : undefined
            );
        },

        // Envio com menção (@-tag de verdade: notifica e fica clicável).
        // Dois requisitos que a lib NÃO valida — se um faltar a mensagem sai,
        // mas a menção vira texto morto e ninguém é notificado:
        //  1) o texto precisa conter "@<digits>" do jid mencionado;
        //  2) o jid precisa ser a forma que ENDEREÇA o grupo. Em grupo com LID
        //     é o @lid; por isso o chamador passa message._mentionedRaw, e não
        //     o @c.us resolvido.
        sendTextComMencoes: async (jid, text, mentions = [], quotedMsgId = null) => {
            const alvo = quotedMsgId ? messageStore.get(quotedMsgId) : null;
            const fim = etapa('envio', 'sendTextComMencoes', { jid, mencoes: mentions.length });
            try {
                const r = await enviar(paraProtocolo(jid), text, {
                    mentions: mentions.map(paraProtocolo),
                    ...(alvo ? { quote: alvo } : {}),
                });
                fim({ id: r?.id ?? r?.stanzaId });
                return r;
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        simulateTyping: async (jid, on) => {
            try {
                await client.presence.sendChatstate(paraProtocolo(jid), {
                    state: on ? 'composing' : 'paused',
                });
            } catch { /* presença é best-effort */ }
        },

        // Substitui downloadMediaMessage(message._raw, 'buffer', {}) do Baileys —
        // a única chamada de API da lib que existia FORA do adapter (linha 1414:
        // "!todos" com imagem pelo privado). Devolve Uint8Array, que sendImage/
        // sendVideo aceitam direto.
        baixarMidia: async (message) => {
            const fim = etapa('midia', 'downloadBytes', { id: message?.id });
            try {
                const b = await client.message.downloadBytes(message?._raw ?? message);
                fim({ bytes: b?.length });
                return b;
            } catch (e) { fim({ ERRO: e.message }); throw e; }
        },

        react: async (msgId, emoji) => {
            const alvo = messageStore.get(msgId);
            dbg('envio', 'react', { msgId, emoji, achouAlvo: !!alvo, storeSize: messageStore.size });
            if (!alvo) { dbg('envio', '⚠ react ignorado — id fora do messageStore', { msgId }); return; }
            return enviar(alvo.key.remoteJid, {
                type: 'reaction', emoji, target: alvo,
            });
        },

        // ── Eventos ──────────────────────────────────────────────────────────
        onMessage: (cb) => { cbMensagem = cb; },

        onStateChanged: (_cb) => {
            // no-op — a reconexão é gerenciada fora do adapter (fase 4).
        },

        onIncomingCall: (cb) => {
            cbChamada = cb;
            client.on('call', (ev) => {
                cb({
                    ...ev,
                    reject: () => client.voip?.rejectCall?.(ev.callId ?? ev.id)?.catch?.(() => {}),
                });
            });
        },

        onAddedToGroup: (cb) => { cbGrupo = cb; },

        // ── Chats / grupos ───────────────────────────────────────────────────
        getAllGroups: async () => {
            const fim = etapa('grupo', 'queryAllGroups');
            try {
                const todos = await client.group.queryAllGroups();
                fim({ grupos: todos.length });
                const grupos = todos.map((meta) => {
                    chatStore.set(meta.jid, { id: meta.jid, isGroup: true, name: meta.subject });
                    return adaptarChat(meta);
                });
                ultimosGrupos = grupos;
                return grupos;
            } catch (err) {
                fim({ ERRO: err.message, cache: ultimosGrupos.length });
                // Conexão brevemente fechada: devolve a última lista conhecida
                // em vez de deixar o bot com fallback vazio.
                if (ultimosGrupos.length > 0) {
                    console.log(`⚠️ getAllGroups indisponível (${err.message}) — usando cache (${ultimosGrupos.length} grupos)`);
                    return ultimosGrupos;
                }
                throw err;
            }
        },

        getAllChats: async () => [...chatStore.values()],
        getAllChatIds: async () => [...chatStore.keys()],

        getChatById: async (id) => {
            const jid = paraProtocolo(id);
            if (jid.endsWith('@g.us')) {
                const meta = await metaDeGrupo(jid);
                if (meta) return adaptarChat(meta);
            }
            return chatStore.get(jid) || {
                id: jid, isGroup: false, groupMetadata: null,
                participants: null, pic: null, formattedTitle: jid,
            };
        },

        // ── LID → número ─────────────────────────────────────────────────────
        // O Baileys tinha signalRepository.lidMapping com getPNsForLIDs. O Zapo
        // não expõe lookup reverso, MAS a tabela mailbox_contacts guarda o par
        // { jid, lid } e sobrevive a restart. Semeamos o mapa a partir dela.
        // Sem rede: é leitura local.
        // ⚠️ NÃO usar contacts.getByJid(lid): esse método consulta a coluna
        // `jid`, e o LID mora na coluna `lid` — a chamada devolve null sempre,
        // silenciosamente. A API pública não tem lookup por LID, então vamos
        // à tabela.
        resolverLidsParaJid: async (lids = []) => {
            const pendentes = [...new Set(lids)].filter(
                (l) => typeof l === 'string' && l.endsWith('@lid') && !lidToJid.has(l)
            );
            dbg('lid', 'resolverLidsParaJid', { pedidos: lids.length, pendentes: pendentes.length });
            if (!pendentes.length || !caminhoSqlite) return;
            const pares = await lerParesLid(caminhoSqlite, sessionId, pendentes);
            for (const [lid, jid] of pares) lidToJid.set(lid, jid);
            const naoResolvidos = pendentes.filter((l) => !lidToJid.has(l));
            dbg('lid', 'resolvidos', { achados: pares.size, semPar: naoResolvidos.length,
                exemplos: naoResolvidos.slice(0, 3).join(',') });
        },

        joinGroupViaLink: async (link) => {
            const m = link.match(/chat\.whatsapp\.com\/([A-Za-z0-9_-]+)/);
            if (!m) throw new Error('Link de grupo inválido: ' + link);
            return client.group.joinGroupViaInvite(m[1]);
        },

        leaveGroup: async (jid) => client.group.leaveGroup([paraProtocolo(jid)]),

        // ── Limpar conversa (só nos aparelhos do bot; ninguém mais vê) ──────
        // É uma mutação de app-state "clearChat" cujo valor é um messageRange:
        // o telefone apaga tudo ATÉ `lastMessageTimestamp`. O helper
        // client.chat.clearChat() monta esse range lendo o store de mensagens
        // do Zapo — que aqui é 'none' (o bot tem banco próprio). O range saía
        // vazio, sem timestamp, e o telefone não limpava nada: a chamada
        // "dava certo" e as conversas continuavam lá. Por isso montamos a
        // mutação pela API genérica, com lastMessageTimestamp = agora.
        // deleteMedia '1': mídia é o que enche o aparelho. deleteStarred '0':
        // mensagem que alguém marcou com estrela no telefone fica.
        clearChat: async (jid) => client.chat.set({
            schema: 'ClearChat',
            chatJid: paraProtocolo(jid),
            deleteStarred: '0',
            deleteMedia: '1',
            messageRange: { lastMessageTimestamp: Math.floor(Date.now() / 1000), messages: [] },
        }),

        // ── Status / ciclo de vida ───────────────────────────────────────────
        isConnected: async () => conectado,

        getHostNumber: async () => {
            // getCredentials() é síncrono e público — não precisa tocar no store.
            const cred = client.getCredentials();
            return String(cred?.meJid || '').split(':')[0].split('@')[0];
        },

        kill: async () => {
            // Fecha o socket sem invalidar credenciais (preserva a sessão).
            try { await client.disconnect(); } catch { /* já fechado */ }
        },

        // O watchdog externo espera o readyState de um WebSocket: 1 = OPEN.
        // O Zapo não expõe o ws, então derivamos do estado de conexão.
        getSockReadyState: () => (conectado ? 1 : 3),

        // Troca o client subjacente sem recriar o adapter. Todos os métodos
        // fecham sobre a variável `client` (parâmetro mutável), então
        // reatribuí-la faz todas as chamadas usarem o novo.
        _rebindSock(novoClient) {
            dbg('adapter', 'rebind do client', { storeMsgs: messageStore.size, chats: chatStore.size });
            client = novoClient;
            conectado = true;
            registrarEventos(novoClient);
        },
    };
    return publico;
}

// ============================================================================
// Semeia o mapa LID→número a partir da tabela de contatos do store.
// Chamar UMA vez no boot, antes de criarClientAdapter. É o que substitui o
// store persistido de lid-mapping do Baileys: sem isso o mapa começa vazio a
// cada restart e o ranking volta a contar @lid e número como duas pessoas.
// ============================================================================
// Lê pares LID→número da tabela de contatos. `lids` opcional: sem ele traz tudo.
//
// A API pública de `contacts` só tem getByJid/getByPhoneNumber, e ambos casam
// pela coluna `jid` — não existe lookup por LID nem listagem. Como é exatamente
// disso que o ranking depende, vamos à tabela. Leitura read-only: não disputa
// escrita com o client.
export async function lerParesLid(caminhoSqlite, sessionId, lids = null) {
    const pares = new Map();
    // Store recém-criado (pareamento novo) ainda não tem arquivo: não é erro.
    if (!existsSync(caminhoSqlite)) return pares;
    try {
        const { default: Database } = await import('better-sqlite3');
        const db = new Database(caminhoSqlite, { readonly: true });
        try {
            const base = `SELECT jid, lid FROM mailbox_contacts
                           WHERE session_id = ? AND lid IS NOT NULL AND jid IS NOT NULL`;
            const linhas = lids?.length
                ? db.prepare(`${base} AND lid IN (${lids.map(() => '?').join(',')})`)
                     .all(sessionId, ...lids)
                : db.prepare(base).all(sessionId);

            for (const c of linhas) {
                if (c.jid.endsWith('@lid')) continue;      // par inútil lid→lid
                pares.set(c.lid.replace(/:\d+@/, '@'), c.jid.replace(/:\d+@/, '@'));
            }
        } finally {
            db.close();
        }
    } catch (err) {
        console.warn(`⚠️ lerParesLid falhou (${err.message}).`);
    }
    return pares;
}

// Semeia o mapa a partir de TODOS os contatos do store. Chamar uma vez no boot.
export async function semearLidsDoStore(caminhoSqlite, sessionId, lidToJid) {
    const pares = await lerParesLid(caminhoSqlite, sessionId);
    let n = 0;
    for (const [lid, jid] of pares) {
        if (!lidToJid.has(lid)) { lidToJid.set(lid, jid); n++; }
    }
    return n;
}
