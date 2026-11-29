import { dbPalpites } from './db.js';
import { withPalpitesMutex } from './filas.js';

// Dono do bot, vindo do .env: número com DDI (só dígitos) e, opcionalmente, o
// LID — o WhatsApp às vezes identifica o remetente pelo LID em vez do número.
const _soDigitos = (v) => String(v || '').replace(/\D/g, '');
const SUPER_ADMIN = `${_soDigitos(process.env.SUPER_ADMIN)}@c.us`;
const SUPER_ADMIN_LID = _soDigitos(process.env.SUPER_ADMIN_LID) ? `${_soDigitos(process.env.SUPER_ADMIN_LID)}@lid` : null;
if (!_soDigitos(process.env.SUPER_ADMIN)) {
    console.warn('⚠️ SUPER_ADMIN não definido no .env — comandos de administrador ficam desativados.');
}

// Mapa global LID → JID de telefone (@s.whatsapp.net).
// Populado antecipadamente (contacts.upsert) antes mesmo de criarClientAdapter ser chamado.
const _globalLidToJid = new Map(SUPER_ADMIN_LID
    ? [[SUPER_ADMIN_LID, SUPER_ADMIN.replace('@c.us', '@s.whatsapp.net')]]
    : []);

// O cache de reenvio (getMessage) que ficava aqui saiu: o Zapo tem um domínio
// de cache `retry` próprio, e reencriptar/reenviar quando o destinatário pede
// retry é interno da lib.

// Canonicaliza uma chave de ranking. Antes da resolução de LID, a MESMA pessoa
// podia ser gravada ora como "<lid>@lid", ora como "<número>@c.us", virando duas
// entradas. Aqui, se a chave é @lid e já conhecemos o número, devolvemos o número
// (@c.us) para que as duas entradas somem. Sem mapeamento, mantém a chave original
// — nunca funde pessoas diferentes.
const canonicalRankingId = (userId) => {
    if (typeof userId !== 'string' || !userId.endsWith('@lid')) return userId;
    const real = _globalLidToJid.get(userId) || _globalLidToJid.get(userId.replace(/:\d+@/, '@'));
    if (!real) return userId;
    return real.replace('@s.whatsapp.net', '@c.us').replace(/:\d+@/, '@');
};

// Funde um objeto de ranking ({ userId: {nome,acertos,tentativas} }) pela identidade
// canônica. Não altera os dados em disco — só consolida para exibição/contagem.
const mesclarRankingPorIdentidade = (usuarios = {}) => {
    const merged = {};
    for (const [userId, data] of Object.entries(usuarios || {})) {
        const key = canonicalRankingId(userId);
        const cur = merged[key] || (merged[key] = { nome: data.nome, acertos: 0, tentativas: 0 });
        cur.acertos += (data.acertos || 0);
        cur.tentativas += (data.tentativas || 0);
        // Nome mais confiável: o da própria entrada canônica (a do número); senão, qualquer não vazio.
        if (userId === key && data.nome) cur.nome = data.nome;
        else if (!cur.nome && data.nome) cur.nome = data.nome;
    }
    return merged;
};

// Funde NO DISCO as entradas @lid cujo número já é conhecido — ranking,
// rankingCopa e palpites pendentes. A mesclagem só na exibição (acima) nunca
// bastou: o mapa LID→número é o que sobrevive na memória/store, e sempre que
// ele não conhecia um LID a pessoa aparecia duas vezes. Uma vez fundido aqui,
// a entrada @lid deixa de existir e o !ranking não depende mais do mapa para
// aquela pessoa. Sem par conhecido nada muda — nunca funde pessoas diferentes.
// Soma de acertos/tentativas é preservada por construção (só move e soma).
// Deve rodar DENTRO do withPalpitesMutex; devolve quantas chaves fundiu.
const consolidarRankingsNoDisco = () => {
    let fundidas = 0;
    const fundirTabela = (usuarios) => {
        if (!usuarios) return;
        for (const [userId, data] of Object.entries(usuarios)) {
            const key = canonicalRankingId(userId);
            if (key === userId) continue;
            const alvo = usuarios[key];
            if (alvo) {
                alvo.acertos = (alvo.acertos || 0) + (data.acertos || 0);
                alvo.tentativas = (alvo.tentativas || 0) + (data.tentativas || 0);
                if (!alvo.nome && data.nome) alvo.nome = data.nome;
            } else {
                usuarios[key] = data;
            }
            delete usuarios[userId];
            fundidas++;
        }
    };
    for (const us of Object.values(dbPalpites.data.ranking || {})) fundirTabela(us);
    for (const us of Object.values(dbPalpites.data.rankingCopa || {})) fundirTabela(us);
    // Palpites ainda não resolvidos: move para a chave canônica para que o
    // acerto seja creditado na pessoa certa. Se a pessoa já palpitou de novo
    // pelo número, o palpite pelo número (mais recente) prevalece.
    for (const jogos of Object.values(dbPalpites.data.palpites || {})) {
        for (const jogo of Object.values(jogos || {})) {
            const ps = jogo?.palpites;
            if (!ps) continue;
            for (const [userId, palpite] of Object.entries(ps)) {
                const key = canonicalRankingId(userId);
                if (key === userId) continue;
                if (!ps[key]) ps[key] = palpite;
                delete ps[userId];
                fundidas++;
            }
        }
    }
    return fundidas;
};

// Versão com mutex + gravação, para os caminhos de exibição (!ranking etc.).
const consolidarRankingsEPersistir = async () => {
    try {
        await withPalpitesMutex(async () => {
            const n = consolidarRankingsNoDisco();
            if (n > 0) {
                await dbPalpites.write();
                console.log(`🔗 Ranking: ${n} entrada(s) @lid fundida(s) com o número da mesma pessoa.`);
            }
        });
    } catch (e) {
        console.error('❌ Erro ao consolidar ranking por identidade:', e.message);
    }
};

// Verifica se uma mensagem é do super admin (suporta @c.us e @lid)
const isSuperAdmin = (message) => {
    const from = message.from || '';
    const senderId = message.sender?.id?._serialized || message.sender?.id || '';
    return from === SUPER_ADMIN || from === SUPER_ADMIN_LID ||
           senderId === SUPER_ADMIN || senderId === SUPER_ADMIN_LID;
};

export { _soDigitos, SUPER_ADMIN, SUPER_ADMIN_LID, _globalLidToJid, canonicalRankingId, mesclarRankingPorIdentidade, consolidarRankingsNoDisco, consolidarRankingsEPersistir, isSuperAdmin };
