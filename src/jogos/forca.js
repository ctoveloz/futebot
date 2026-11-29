import { _limparInvisiveis } from '../bot/comandos.js';
import { dbPenaltis } from '../core/db.js';
import { canonicalRankingId } from '../core/identidade.js';
import { AVISO_PARTIDA_AO_VIVO, partidaAoVivoDoGrupo } from '../features/seguir.js';
import { memLista, memRegistrar, memSortear } from './memoria.js';
import { XP_APOSTA, fichaPenalti, nomeExibivelPenalti, withPenaltisMutex } from './penalti.js';
import { chamarModeloJogos } from './quiz.js';

// ============================================================================

// ============================================================================
// FORCA — jogo do grupo inteiro, palavra de futebol gerada pelo modelo
// ----------------------------------------------------------------------------
// Qualquer um manda "!forca" e TODO MUNDO joga: cada membro chuta uma letra
// solta no grupo, ou arrisca a palavra com "!forca <palavra>". Seis erros e o
// grupo perde junto.
//
// COMO O XP FUNCIONA AQUI, E POR QUE É DIFERENTE
// Pênalti e quiz são transferência: o que um ganha, o outro perde, e o total do
// grupo nunca muda. Num jogo coletivo não existe "o perdedor" de quem tirar —
// então a forca CRIA XP: o sistema dá, ninguém paga. É a primeira torneira do
// sistema. Não existe mais intervalo de tempo segurando a inflação: o que
// limita é uma forca por vez no grupo, e cada partida distribui FORCA_XP para
// uma pessoa só.
//
// PLACAR: 1 ponto por chute de letra certo, 3 por acertar a palavra inteira.
//
// Duas coisas que a primeira versão errava, e as duas apareceram na estreia:
//  • Contava OCORRÊNCIAS: chutar "A" em "ATLETICO MINEIRO" valia 3 pontos e
//    chutar "T" valia 2. Isso premia sorteio de letra comum, não dedução.
//  • Acertar a palavra creditava todas as letras que faltavam — 15 pontos de
//    uma vez. Quem chegasse no fim atropelava quem tinha trabalhado o jogo
//    inteiro, que é justamente o que este placar existe para evitar.
// Com 3 pontos, arriscar a palavra vale mais que uma letra (é mais difícil e
// custa uma vida se errar) sem apagar quem revelou meia palavra.
// ============================================================================

const FORCA_VIDAS = 6;
const FORCA_XP = XP_APOSTA;                      // 10, igual ao valor de um duelo
const FORCA_PONTOS_LETRA = 1;
const FORCA_PONTOS_PALAVRA = 3;                  // arriscar tudo vale 3 letras
const FORCA_ABANDONO_MS = 5 * 60 * 1000;         // sem chute nenhum, encerra

const forcaAtivas = new Map();    // groupId → partida
// Não existe mais cooldown de forca: o que impede duas ao mesmo tempo é o
// próprio forcaAtivas, e assim que uma termina a próxima pode começar.

const ehComandoForca = (body) =>
    /^[!.]\s*forca\b/i.test(_limparInvisiveis(body || '').normalize('NFKC')) ||
    /^[!.]\s*força\b/i.test(_limparInvisiveis(body || '').normalize('NFKC'));

// Chute da palavra inteira: "!forca palmeiras". Devolve null se for só "!forca".
const argumentoForca = (body) => {
    const t = _limparInvisiveis(body || '').normalize('NFKC');
    const m = t.match(/^[!.]\s*for[cç]a\s+(.+)$/i);
    return m ? m[1].trim() : null;
};

// Normaliza para COMPARAR: sem acento, maiúscula. "Grêmio" e "gremio" viram
// GREMIO. O acento nunca é exigido do jogador — ninguém deveria perder uma vida
// por não saber pôr o circunflexo no celular.
const forcaNormalizar = (texto) =>
    String(texto || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toUpperCase();

const ehLetra = (c) => /^[A-Z]$/.test(c);

// Chute de letra: uma letra solta, e só enquanto existe forca no grupo.
const ehChuteForca = (message) => {
    if (!message?.isGroupMsg) return false;
    // `carregando` é a vaga reservada enquanto a palavra vem da API: ainda não
    // existe partida, então letra solta aqui é conversa normal do grupo.
    if (!forcaAtivas.get(message.from)?.palavra) return false;
    const t = forcaNormalizar(_limparInvisiveis(message.body || ''));
    return t.length === 1 && ehLetra(t);
};

// Desenho do boneco por número de erros (0 a 6).
const FORCA_BONECO = [
    '```\n ┌───┐\n │   │\n │\n │\n │\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │\n │\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │   │\n │\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │  /│\n │\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │  /│\\\n │\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │  /│\\\n │  /\n─┴─```',
    '```\n ┌───┐\n │   │\n │   O\n │  /│\\\n │  / \\\n─┴─```',
];

// Palavra na tela: letra descoberta aparece com acento, o resto vira "_".
// Espaço e hífen aparecem sempre — só letras se adivinham.
const forcaMascara = (partida) =>
    [...partida.palavra]
        .map((c) => {
            const n = forcaNormalizar(c);
            if (!ehLetra(n)) return c === ' ' ? '  ' : c;
            return partida.tentadas.has(n) ? c : '_';
        })
        .join(' ');

const forcaCompleta = (partida) =>
    [...forcaNormalizar(partida.palavra)].every((c) => !ehLetra(c) || partida.tentadas.has(c));

// ── Geração da palavra (modelo) ──────────────────────────────────────────────
// Tamanho da palavra: abaixo de 5 acaba num chute; acima de 16 vira redação
// e a máscara não cabe na tela do celular.
const FORCA_MIN_LETRAS = 5;
const FORCA_MAX_LETRAS = 16;

// Anti-repetição (ver seção MEMÓRIA DE JOGOS). Teto menor que o do quiz porque
// o repertório é menor: são nomes, não perguntas. 60 palavras já cobrem umas
// 10 horas de jogo ininterrupto no mesmo grupo, com o cooldown de 10 min.
const FORCA_MEMORIA_MAX = 60;
const FORCA_MEMORIA_PROMPT = 40;

// Alta, ao contrário do quiz: aqui não existe resposta certa para o modelo
// errar — ele escolhe um nome. O risco é o oposto, cair sempre nos mesmos 12
// nomes óbvios, e temperatura alta é justamente o que evita isso.
const FORCA_TEMPERATURA = 1;

const FORCA_SCHEMA = {
    type: 'object',
    properties: {
        palavra: { type: 'string' },
        categoria: { type: 'string' },
        dica: { type: 'string' },
    },
    required: ['palavra', 'categoria', 'dica'],
    additionalProperties: false,
};

// Categoria genérica ("um clube brasileiro") faz o modelo cair sempre nos
// mesmos 12 nomes, e aí a dica vira "time gaúcho vermelho e branco". Cada
// entrada empurra para fora do óbvio.
//
// A primeira versão empurrava DEMAIS: cada entrada excluía o conhecido em vez
// de só excluir o óbvio ("fora do eixo do grande público", "nunca virou nome de
// camisa de torcedor casual", "só quem estuda o jogo usa"). Somado à dica, que
// também era calibrada no limite, dava forca que o grupo não ganhava — e forca
// que ninguém ganha não distribui XP nenhum, que é o ponto do jogo.
// Agora a régua é: fora dos cinco ou seis nomes que todo mundo diria primeiro,
// e não fora do que todo mundo conhece.
//
// ⚠️ Metade destas categorias pede um CONCEITO (termo tático, competição,
// troféu, estádio), não uma pessoa ou um clube — e as regras da dica precisam
// tratar os dois casos separadamente. A versão anterior mandava a dica ser
// sempre "um fato de campanha/final/transferência", que é o que serve para
// pessoa e clube. Aplicado a um conceito, o fato aponta para o TIME e não para
// o conceito: saiu "A Internazionale de Herrera venceu a Copa dos Campeões em
// 1964" para a resposta "Catenaccio", e quem lê isso responde "Internazionale".
const FORCA_CATEGORIAS = [
    'um clube brasileiro conhecido que não está entre os cinco ou seis mais falados do país: campeão brasileiro ou estadual de peso, ou time tradicional que já foi força na Série A',
    'um clube europeu que qualquer um que acompanha Champions já viu jogar, sem ser os cinco ou seis gigantes de sempre',
    'um craque marcante das décadas de 1960 a 2010, pelo sobrenome ou apelido de campo — inclusive os que o torcedor lembra bem',
    'um estádio de futebol com história, brasileiro ou estrangeiro, sem ser o Maracanã',
    'um termo tático, jogada ou gíria de futebol que aparece em narração e comentário de jogo (escrito só com letras — nada de esquemas numéricos como 4-3-3)',
    'uma seleção nacional com campanha marcante em Copa ou torneio continental, sem ser o Brasil',
    'um técnico que marcou época por um método ou uma campanha específica, brasileiro ou estrangeiro',
    'uma competição, torneio ou taça de futebol, incluindo as extintas e as regionais',
    'um ídolo de um clube brasileiro: o cara que a torcida canta até hoje',
    'um jogador sul-americano que fez carreira grande fora do Brasil',
    'um lateral, volante, zagueiro ou goleiro histórico — posições que o público esquece na hora de lembrar craque',
    'um clube sul-americano de peso fora do Brasil, com Libertadores ou campanha histórica',
];

// `motivoAnterior`: por que a tentativa anterior foi rejeitada. Vai no prompt
// para o modelo não repetir o erro — sem isso a segunda tentativa era um
// sorteio cego, e o grok-4-fast tropeçava nas mesmas restrições de formato
// duas vezes seguidas ("4-2-3-1", nome com 21 letras). O Luna erra menos
// formato, mas o laço ficou: é ele que trata a rejeição por palavra repetida.
const gerarPalavraForca = async (groupId, motivoAnterior = null) => {
    const categoria = memSortear(FORCA_CATEGORIAS, 'categoriaForca', groupId);
    const jaCaiu = memLista('forca', groupId).slice(-FORCA_MEMORIA_PROMPT)
        .map((h) => h.p).join(', ');
    const prompt =
        `Escolha ${categoria} para um jogo da forca em português do Brasil.\n` +
        `\n` +
        `FORMATO OBRIGATÓRIO da "palavra" (a resposta é REJEITADA se falhar):\n` +
        `- Entre ${FORCA_MIN_LETRAS} e ${FORCA_MAX_LETRAS} LETRAS no total (espaços não contam). Conte antes de responder.\n` +
        `- Só letras e espaços. NADA de números, hífen, ponto, apóstrofo ou parênteses.\n` +
        `  Errado: "4-2-3-1", "Sport Club do Recife (1905)", "O'Neill". Certo: "Falso nove", "Colo Colo".\n` +
        `- Se o nome completo passa de ${FORCA_MAX_LETRAS} letras, use a forma pela qual é conhecido\n` +
        `  (ex.: "Independiente del Valle" → "Del Valle") ou escolha outro nome.\n` +
        (motivoAnterior
            ? `\nATENÇÃO: sua resposta anterior foi rejeitada por isto: ${motivoAnterior}. Escolha OUTRO nome que cumpra o formato.\n`
            : '') +
        `\n` +
        `PÚBLICO: torcedor dedicado. Gente que acompanha futebol de verdade, lembra\n` +
        `de Copa dos anos 90, sabe quem ganhou Libertadores — mas não é historiador.\n` +
        `\n` +
        `ALVO: o GRUPO INTEIRO joga junto, cada um chutando uma letra. A medida certa\n` +
        `é uma resposta que ninguém acerta de cara, mas que alguém do grupo alcança\n` +
        `com a dica e metade das letras abertas. Se nem com a palavra quase completa\n` +
        `o grupo chegar no nome, você foi longe demais.\n` +
        `\n` +
        `Regras:\n` +
        `- "categoria": o tipo, em 1 ou 2 palavras (ex.: "Clube brasileiro").\n` +
        `- "dica": UMA frase curta e direta, no máximo 14 palavras.\n` +
        `\n` +
        `O TESTE QUE A DICA TEM QUE PASSAR — releia a sua dica fingindo que você NÃO\n` +
        `sabe a resposta. Se a resposta mais natural para ela for outra coisa, a dica\n` +
        `está errada, por mais verdadeira que seja. Refaça.\n` +
        `  ERRADO — resposta "Catenaccio", dica "A Inter de Herrera venceu a Copa dos\n` +
        `  Campeões de 1964": quem lê isso responde "Internazionale", não "Catenaccio".\n` +
        `  CERTO — resposta "Catenaccio", dica "Sistema defensivo italiano dos anos 60,\n` +
        `  com um líbero atrás da zaga".\n` +
        `\n` +
        `- A dica não pode deixar OUTRO nome como resposta mais provável que a certa.\n` +
        `  Citar um clube para situar a pessoa está ok ("Atacante holandês do Milan,\n` +
        `  artilheiro da Euro de 88"); fazer o clube ser o assunto da frase, não.\n` +
        `- Se a resposta é PESSOA, CLUBE ou SELEÇÃO: um fato da trajetória serve bem —\n` +
        `  campanha, final, transferência, marca de carreira.\n` +
        `- Se a resposta é um CONCEITO (termo tático, jogada, gíria, competição, troféu,\n` +
        `  estádio): descreva O QUE É, com as palavras que quem conhece reconheceria.\n` +
        `  Fato de um time que apenas se associa ao conceito NÃO serve.\n` +
        `- Situe no tempo e no lugar só quando isso ajudar a chegar na resposta. Não\n` +
        `  cole "na Europa" ou "nos anos 60" no fim da frase para cumprir regra.\n` +
        `\n` +
        `PROIBIDO na dica: cores do uniforme, cidade de origem, apelido do clube ou da\n` +
        `torcida, tradução literal da palavra, número de letras, e qualquer palavra que\n` +
        `apareça na resposta.\n` +
        `\n` +
        `Calibragem da dificuldade — existe teto, não só piso:\n` +
        `- FRACA demais: "Time gaúcho vermelho e branco".\n` +
        `- FRACA demais: "Maior artilheiro da história da Champions".\n` +
        `- BOA: "Time paraguaio que perdeu a final da Libertadores de 1991".\n` +
        `- BOA: "Atacante holandês do Milan, artilheiro da Eurocopa de 1988".\n` +
        `- DIFÍCIL DEMAIS: "Camisa 8 do Milan de Sacchi" — exige decorar escalação.\n` +
        `- DIFÍCIL DEMAIS: "Perdeu uma final estadual nos anos 1960" — vago e antigo\n` +
        `  demais, o grupo não tem por onde começar.\n` +
        `Na dúvida entre duas dicas, escolha a mais generosa: o grupo perde junto, e\n` +
        `forca que ninguém ganha nunca não tem graça nenhuma.\n` +
        `\n` +
        `Varie muito de partida para partida: não repita os nomes de sempre.` +
        (jaCaiu
            ? `\n\nJÁ CAÍRAM NESTE GRUPO, não pode repetir nenhuma: ${jaCaiu}.`
            : '');

    const { palavra, categoria: cat, dica } = await chamarModeloJogos({
        sistema: 'Você escolhe palavras de futebol para jogo da forca.',
        prompt,
        schema: FORCA_SCHEMA,
        nomeSchema: 'forca_futebol',
        temperatura: FORCA_TEMPERATURA,
    });

    // O schema garante os campos, não o conteúdo. Uma palavra com dígito ou com
    // 2 letras viraria uma partida impossível ou instantânea.
    const limpa = String(palavra || '').trim().replace(/\s+/g, ' ');
    const norm = forcaNormalizar(limpa);
    if (!/^[A-Z ]+$/.test(norm)) throw new Error(`palavra com caractere inválido: "${limpa}"`);
    const letras = [...norm].filter(ehLetra).length;
    if (letras < FORCA_MIN_LETRAS || letras > FORCA_MAX_LETRAS) throw new Error(`palavra com ${letras} letras, fora de ${FORCA_MIN_LETRAS}..${FORCA_MAX_LETRAS}`);

    // O modelo às vezes escorrega e cita a resposta na dica ("O Inter de 2006...").
    // Comparo pelo radical de 5 letras, que pega derivações como Internacional/Inter
    // sem barrar coincidências curtas. Quem chama volta a gerar outra palavra.
    const dicaLimpa = String(dica || '').trim().replace(/\s+/g, ' ');
    const dicaNorm = forcaNormalizar(dicaLimpa);
    const vazou = norm.split(' ')
        .filter((t) => t.length >= 5)
        .some((t) => dicaNorm.includes(t.slice(0, 5)));
    if (vazou) throw new Error(`dica entrega a palavra: "${dicaLimpa}"`);

    // Dica longa vira redação e não cabe na tela. O prompt pede 14 palavras
    // (subiu de 12 para caber o ponto de apoio de época e lugar); corto em 17
    // para não queimar geração por uma a mais.
    const palavrasDica = dicaLimpa.split(' ').filter(Boolean).length;
    if (palavrasDica > 17) throw new Error(`dica com ${palavrasDica} palavras: "${dicaLimpa}"`);

    // Repetida no grupo é rejeição como qualquer outra: o motivo volta no
    // prompt da tentativa seguinte (ver o laço em iniciarForca), então o modelo
    // sabe exatamente o que não pode escolher de novo. Comparo sem espaço para
    // "Colo Colo" e "ColoColo" contarem como a mesma palavra.
    const semEspaco = (s) => forcaNormalizar(s).replace(/ /g, '');
    const alvo = semEspaco(limpa);
    if (memLista('forca', groupId).some((h) => semEspaco(h.p) === alvo)) {
        throw new Error(`palavra repetida neste grupo: "${limpa}"`);
    }

    return { palavra: limpa, categoria: String(cat || '').trim(), dica: dicaLimpa };
};

// ── Persistência ─────────────────────────────────────────────────────────────
const registrarForca = async (groupId, vencedor) =>
    withPenaltisMutex(async () => {
        const f = fichaPenalti(groupId, vencedor.id);
        if (vencedor.nome) f.nome = vencedor.nome;
        f.forcas = (f.forcas || 0) + 1;
        f.xp += FORCA_XP;   // torneira: não sai de ninguém (ver cabeçalho)
        await dbPenaltis.write();
        return f;
    });

// ── Placar da partida ────────────────────────────────────────────────────────
const forcaPlacar = (partida) =>
    [...partida.acertos.entries()]
        .map(([id, dados]) => ({ id, ...dados }))
        .sort((a, b) => b.pontos - a.pontos || a.ordem - b.ordem);

const encerrarForca = async (client, groupId, ganhou) => {
    const partida = forcaAtivas.get(groupId);
    // `carregando` não tem placar nem palavra para revelar. Hoje nenhum caminho
    // chega aqui nesse estado (não há timer nem chute possível durante a
    // geração), mas encerrar é o que mais tem porta de entrada — fica a guarda.
    if (!partida || partida.carregando) return;
    forcaAtivas.delete(groupId);
    clearTimeout(partida.timer);

    const placar = forcaPlacar(partida);

    if (!ganhou) {
        await client.sendText(groupId,
            `${FORCA_BONECO[FORCA_VIDAS]}\n\n` +
            `💀 *Enforcado!* A palavra era *${partida.palavra}*.\n` +
            `_Ninguém ganha XP. Tenta de novo em 10 minutos._`
        ).catch(() => {});
        return;
    }

    const campeao = placar[0];
    const ficha = await registrarForca(groupId, { id: campeao.id, nome: campeao.nome });

    const linhas = placar.slice(0, 5)
        .map((j, i) => `${i === 0 ? '🏆' : `${i + 1}º`} *${j.nome}* — ${j.pontos} pt(s)`);

    await client.sendText(groupId,
        `⊷「 🪢 Forca 」⊷\n\n` +
        `✅ *${partida.palavra}*\n\n` +
        `${linhas.join('\n')}\n\n` +
        `📈 *${campeao.nome}* levou *+${FORCA_XP} xp* — agora com *${ficha.xp}*.\n` +
        `_${FORCA_PONTOS_LETRA} pt por letra · ${FORCA_PONTOS_PALAVRA} pts por acertar a palavra._`
    ).catch(() => {});
};

// Reinicia o relógio de abandono a cada chute — a partida só morre por silêncio.
const forcaRenovarTimer = (client, groupId, partida) => {
    clearTimeout(partida.timer);
    partida.timer = setTimeout(() => {
        forcaAtivas.delete(groupId);
        client.sendText(groupId,
            `⊷「 🪢 Forca 」⊷\n\n😴 Ninguém chutou por 5 minutos. A palavra era *${partida.palavra}*.`
        ).catch(() => {});
    }, FORCA_ABANDONO_MS);
    partida.timer.unref?.();
};

const forcaEstado = (partida, cabecalho) =>
    `${cabecalho}\n${FORCA_BONECO[partida.erros]}\n\n` +
    `\`${forcaMascara(partida)}\`\n\n` +
    // Só a dica. A categoria ("Jogador argentino") entregava metade da
    // resposta de graça — a dica sozinha já é o desafio; a categoria fica
    // guardada na partida só para o log/revelação.
    `💡 _${partida.dica}_\n` +
    `❤️ ${FORCA_VIDAS - partida.erros}/${FORCA_VIDAS} vidas` +
    (partida.erradas.size ? `   🚫 ${[...partida.erradas].join(' ')}` : '');

// ── Início ───────────────────────────────────────────────────────────────────
const iniciarForca = async (client, message) => {
    const groupId = message.from;

    // Mesmo bloqueio do quiz: grupo assistindo jogo não recebe joguinho.
    // Vem antes do cooldown para não queimar o intervalo de 10 min de quem
    // tentou durante a partida e levou o bloqueio.
    if (partidaAoVivoDoGrupo(groupId)) {
        await client.reply(groupId, AVISO_PARTIDA_AO_VIVO, message.id.toString());
        return;
    }

    if (forcaAtivas.has(groupId)) {
        const partida = forcaAtivas.get(groupId);
        // Ainda buscando a palavra: não existe estado para desenhar.
        await client.reply(groupId,
            partida.carregando
                ? `⊷「 🪢 Forca 」⊷\n\n⏳ Já estou preparando uma forca para este grupo. Segura aí.`
                : forcaEstado(partida, '⊷「 🪢 Forca em andamento 」⊷'),
            message.id.toString());
        return;
    }

    // ⚠️ RESERVA A VAGA ANTES DO await DA API — mesma trava que o quiz faz.
    // Entre a checagem acima e o `forcaAtivas.set` do fim desta função existe
    // uma chamada de rede de vários segundos. Sem reservar aqui, dois "!forca"
    // seguidos passavam os dois pela checagem, geravam duas palavras e a
    // segunda sobrescrevia a primeira: o grupo via duas forcas ao mesmo tempo,
    // com dicas diferentes, e os chutes iam todos para a última.
    //
    // Isso não aparecia antes porque o cooldown de 10 min era gravado aqui, de
    // forma síncrona, e fechava a janela por acidente. Ao remover o cooldown a
    // corrida ficou exposta — a trava agora é explícita e não depende de haver
    // espera nenhuma.
    forcaAtivas.set(groupId, { carregando: true });

    // Até 4 tentativas, cada uma informando ao modelo por que a anterior foi
    // rejeitada — inclusive "palavra repetida neste grupo". Rejeição de formato
    // é o caminho normal com o modelo rápido e fica em aviso; só a desistência
    // final é erro (painel).
    const FORCA_TENTATIVAS = 4;
    let escolha = null;
    let motivo = null;
    for (let t = 1; t <= FORCA_TENTATIVAS && !escolha; t++) {
        try {
            escolha = await gerarPalavraForca(groupId, motivo);
        } catch (err) {
            motivo = err.message;
            if (t < FORCA_TENTATIVAS) console.warn(`⚠️ Forca: tentativa ${t}/${FORCA_TENTATIVAS} rejeitada (${motivo}) — pedindo outra.`);
        }
    }
    if (!escolha) {
        console.error(`❌ Forca cancelada, geração falhou ${FORCA_TENTATIVAS} vezes: ${motivo}`);
        forcaAtivas.delete(groupId);   // devolve a vaga reservada acima
        await client.sendText(groupId,
            `⊷「 🪢 Forca 」⊷\n\n❌ Não consegui pensar numa palavra agora. Tenta de novo.`
        ).catch(() => {});
        return;
    }

    // A vaga reservada lá em cima ainda é nossa? Ela some se um admin desligar
    // os games enquanto a API responde. Sem esta conferência, a partida nasceria
    // logo depois de o grupo ter sido mandado parar.
    if (!forcaAtivas.get(groupId)?.carregando) {
        console.log('🪢 Forca descartada: a vaga do grupo foi liberada durante a geração.');
        return;
    }

    // A palavra entra na memória do grupo agora, não no fim da partida: forca
    // abandonada (ninguém chuta, timer estoura) também "queimou" a palavra —
    // o grupo viu a dica e a máscara, e ela revelada no timeout.
    await memRegistrar('forca', groupId, [{ p: escolha.palavra, t: Date.now() }], FORCA_MEMORIA_MAX);

    const partida = {
        palavra: escolha.palavra,
        categoria: escolha.categoria,
        dica: escolha.dica,
        tentadas: new Set(),
        erradas: new Set(),
        erros: 0,
        acertos: new Map(),   // userId → { nome, letras, ordem }
        ordem: 0,
        timer: null,
    };
    forcaAtivas.set(groupId, partida);
    forcaRenovarTimer(client, groupId, partida);

    await client.sendText(groupId,
        forcaEstado(partida, '⊷「 🪢 Forca 」⊷') +
        `\n\n_Chute uma letra (*!forca a* ou só *a*), ou arrisque tudo com *!forca <palavra>*._`
    ).catch(() => {});
};

// Contabiliza pontos de quem chutou (ordem = desempate por quem entrou antes).
const forcaCreditar = (partida, id, nome, pontos) => {
    const atual = partida.acertos.get(id);
    if (atual) { atual.pontos += pontos; return; }
    partida.acertos.set(id, { nome, pontos, ordem: partida.ordem++ });
};

// ── Chute de letra ───────────────────────────────────────────────────────────
const chutarLetraForca = async (client, message) => {
    const groupId = message.from;
    const partida = forcaAtivas.get(groupId);
    if (!partida || partida.carregando) return;

    const letra = forcaNormalizar(_limparInvisiveis(message.body));
    const quem = canonicalRankingId(message.author);
    const nome = nomeExibivelPenalti(message, quem);

    // Letra repetida não custa vida: quem chegou depois não pode ser punido por
    // não ter lido a mensagem anterior num grupo movimentado.
    if (partida.tentadas.has(letra) || partida.erradas.has(letra)) {
        try { await client.react(message.id.toString(), '🔁'); } catch {}
        return;
    }

    forcaRenovarTimer(client, groupId, partida);

    const alvo = forcaNormalizar(partida.palavra);
    const ocorrencias = [...alvo].filter((c) => c === letra).length;

    if (!ocorrencias) {
        partida.erradas.add(letra);
        partida.erros++;
        if (partida.erros >= FORCA_VIDAS) {
            await encerrarForca(client, groupId, false);
            return;
        }
        await client.sendText(groupId, forcaEstado(partida, `❌ *${nome}* chutou *${letra}* — não tem.`))
            .catch(() => {});
        return;
    }

    partida.tentadas.add(letra);
    // 1 ponto pelo CHUTE certo, não por ocorrência: quem tira o "A" de
    // "ATLETICO MINEIRO" não deduziu três vezes mais que quem tirou o "C".
    forcaCreditar(partida, quem, nome, FORCA_PONTOS_LETRA);

    if (forcaCompleta(partida)) {
        await encerrarForca(client, groupId, true);
        return;
    }

    await client.sendText(groupId,
        forcaEstado(partida, `✅ *${nome}* acertou *${letra}* (${ocorrencias}x)`)
    ).catch(() => {});
};

// ── Chute da palavra inteira ─────────────────────────────────────────────────
const chutarPalavraForca = async (client, message, tentativa) => {
    const groupId = message.from;
    const partida = forcaAtivas.get(groupId);
    if (!partida || partida.carregando) return;

    const quem = canonicalRankingId(message.author);
    const nome = nomeExibivelPenalti(message, quem);
    forcaRenovarTimer(client, groupId, partida);

    // Compara sem acento e sem depender de espaço: "saopaulo" vale "São Paulo".
    const semEspaco = (s) => forcaNormalizar(s).replace(/\s+/g, '');
    if (semEspaco(tentativa) !== semEspaco(partida.palavra)) {
        partida.erros++;
        if (partida.erros >= FORCA_VIDAS) {
            await encerrarForca(client, groupId, false);
            return;
        }
        await client.sendText(groupId,
            forcaEstado(partida, `❌ *${nome}* arriscou *${tentativa}* e errou — custou uma vida.`)
        ).catch(() => {});
        return;
    }

    // Acertou. Revela o resto só para a mensagem final ficar completa, mas
    // credita um valor FIXO — creditar as letras que faltavam dava 15 pontos de
    // uma vez e apagava quem jogou a partida inteira.
    for (const c of [...forcaNormalizar(partida.palavra)]) {
        if (ehLetra(c)) partida.tentadas.add(c);
    }
    forcaCreditar(partida, quem, nome, FORCA_PONTOS_PALAVRA);
    await encerrarForca(client, groupId, true);
};

export { FORCA_VIDAS, FORCA_XP, FORCA_PONTOS_LETRA, FORCA_PONTOS_PALAVRA, FORCA_ABANDONO_MS, forcaAtivas, ehComandoForca, argumentoForca, forcaNormalizar, ehLetra, ehChuteForca, FORCA_BONECO, forcaMascara, forcaCompleta, FORCA_MIN_LETRAS, FORCA_MAX_LETRAS, FORCA_MEMORIA_MAX, FORCA_MEMORIA_PROMPT, FORCA_TEMPERATURA, FORCA_SCHEMA, FORCA_CATEGORIAS, gerarPalavraForca, registrarForca, forcaPlacar, encerrarForca, forcaRenovarTimer, forcaEstado, iniciarForca, forcaCreditar, chutarLetraForca, chutarPalavraForca };
