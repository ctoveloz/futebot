import axios from 'axios';
import { _limparInvisiveis } from '../bot/comandos.js';
import { dbPenaltis } from '../core/db.js';
import { canonicalRankingId } from '../core/identidade.js';
import { AVISO_PARTIDA_AO_VIVO, partidaAoVivoDoGrupo } from '../features/seguir.js';
import { memLista, memRegistrar, memSemelhanca, memSortear, memTokens } from './memoria.js';
import { XP_APOSTA, chavePenalti, fichaPenalti, mencionadosDoPenalti, nomeExibivelPenalti, transferirXp, withPenaltisMutex } from './penalti.js';

// ============================================================================
// QUIZ — duelo de conhecimento de futebol entre dois membros
// ----------------------------------------------------------------------------
// FLUXO
//   1. "!quiz @fulano" convida. O convidado tem 1 min para aceitar.
//   2. Aceito, o modelo gera 5 perguntas de futebol com 4 alternativas cada.
//   3. Cada pergunta fica 30s no ar. Os dois respondem com 1, 2, 3 ou 4.
//   4. Só o PRIMEIRO a acertar pontua — acertar depois não vale.
//   5. Quem fez mais pontos leva XP_APOSTA do outro. Empate não move XP.
//
// POR QUE AS 5 PERGUNTAS VÊM NUMA CHAMADA SÓ
// Uma chamada por pergunta seria 5x o custo, 5x a latência e — o que importa —
// 5 chances de a partida travar no meio por falha de API, com XP já em disputa
// e nenhum jeito honesto de terminar. Gerando tudo antes, ou o quiz começa
// inteiro ou não começa.
//
// POR QUE NÃO EXISTE BANCO DE PERGUNTAS DE RESERVA
// Seria eu inventando trivia, e trivia errada é pior que quiz indisponível:
// o grupo perde XP por uma resposta que o bot marcou errado. Se a API falhar
// depois de uma tentativa, o convite é cancelado sem custo para ninguém.
// ============================================================================

// MODELO DOS JOGOS (quiz e forca) — OpenAI, GPT-5.6 Luna.
//
// Veio do grok-4-fast-non-reasoning. Motivo da troca: mesmo preço de entrada
// ($0.20/1M), bem mais capaz — e num quiz o que se compra é exatamente isso,
// porque pergunta errada tira XP de quem sabia a resposta certa. A saída é mais
// cara ($1.20 contra $0.50/1M), o que na escala daqui significa cerca de meio
// dólar a mais por mês: as saídas são curtas, quem pesa é o prompt.
//
// A migração custou pouco porque a xAI serve a API no formato da OpenAI: muda
// a URL, a chave e o nome do modelo — `response_format: json_schema` com
// `strict` é da OpenAI de origem e continua igual.
//
// OPENAI_API_KEY é o nome que a própria OpenAI usa na documentação e no
// console; seguir a convenção deles evita um nome nosso que ninguém adivinha.
// Para voltar ao Grok (ou testar outro modelo) basta apontar as três variáveis
// de ambiente — o código não tem nada preso a um provedor.
const QUIZ_MODELO = process.env.OPENAI_MODEL || 'gpt-5.6-luna';
const QUIZ_API_URL = process.env.OPENAI_API_URL || 'https://api.openai.com/v1/chat/completions';

// Diz no start qual modelo os jogos vão usar, e avisa na hora se a chave não
// foi carregada. Sem isto, chave faltando no .env só aparecia quando alguém do
// grupo mandasse "!quiz" e o jogo fosse cancelado — a pessoa errada, na hora
// errada, com uma mensagem que não diz o que fazer.
console.log(
    `🎮 Quiz e forca: ${QUIZ_MODELO} em ${new URL(QUIZ_API_URL).host}` +
    (process.env.OPENAI_API_KEY
        ? ` (chave ...${process.env.OPENAI_API_KEY.slice(-4)})`
        : ' — ⚠️ OPENAI_API_KEY NÃO configurada: os jogos vão cancelar')
);

const QUIZ_CONVITE_MS = 60 * 1000;        // 1 min para aceitar
const QUIZ_PERGUNTA_MS = 30 * 1000;       // 30s por pergunta
const QUIZ_TOTAL_PERGUNTAS = 5;
const QUIZ_TIMEOUT_API_MS = 25 * 1000;    // desistir da geração antes que o grupo desista

// Baixa de propósito. Estava em 0.9 para variar as perguntas, mas temperatura
// alta numa tarefa factual é convite para invenção — e foi o que aconteceu. A
// variedade vem do sorteio de tema, do recorte de época e da memória do grupo,
// que não custam precisão nenhuma.
const QUIZ_TEMPERATURA = 0.3;

// Anti-repetição (ver seção MEMÓRIA DE JOGOS).
const QUIZ_MEMORIA_MAX = 150;      // ~30 partidas guardadas por grupo
const QUIZ_MEMORIA_PROMPT = 40;    // quantas dessas vão no prompt (~600 tokens)
// 0.6: reescrita da mesma pergunta fica em 0.6~1.0, e duas perguntas diferentes
// do mesmo assunto ficam em 0.2~0.4. A faixa do meio é ambígua de verdade — e
// ali erramos de propósito para o lado de descartar: descartar pergunta boa
// custa uma chamada de API, deixar passar repetida custa XP de quem não sabia
// a resposta. São 15 candidatas para preencher 5, sobra folga para o descarte.
const QUIZ_SEMELHANCA_MAX = 0.6;
// Cada tentativa é uma chamada de API: 3 no pior caso, mas o normal é uma só —
// a segunda só acontece se o modelo devolver um lote quase todo repetido.
const QUIZ_TENTATIVAS = 3;

// ── Chamada ao modelo (quiz e forca) ─────────────────────────────────────────
// Os dois jogos pedem a mesma coisa — um JSON obrigado por schema — e antes
// repetiam o axios.post inteiro cada um. Virou função na troca de provedor:
// com duas cópias, toda mudança de API precisa ser feita duas vezes, e é assim
// que uma delas fica para trás.
//
// Modelos recentes da OpenAI costumam aceitar só a temperatura padrão e
// recusam a chamada com 400 citando o parâmetro. Como não dá para saber isso
// sem chamar, a primeira recusa desliga o parâmetro para o resto da execução e
// repete a chamada — melhor jogo rodando em temperatura padrão que jogo fora
// do ar. O aviso é barulhento de propósito: a temperatura do quiz é baixa
// justamente para o modelo não inventar resposta (ver QUIZ_TEMPERATURA), e
// perder isso é uma degradação real, não um detalhe.
let jogosAceitaTemperatura = true;
let jogosModeloConfirmado = false;

const chamarModeloJogos = async ({ sistema, prompt, schema, nomeSchema, temperatura }) => {
    const chave = process.env.OPENAI_API_KEY;
    if (!chave) throw new Error('OPENAI_API_KEY não configurada');

    const corpo = () => ({
        model: QUIZ_MODELO,
        messages: [
            { role: 'system', content: sistema },
            { role: 'user', content: prompt },
        ],
        ...(jogosAceitaTemperatura ? { temperature: temperatura } : {}),
        response_format: {
            type: 'json_schema',
            json_schema: { name: nomeSchema, strict: true, schema },
        },
    });
    const opcoes = {
        timeout: QUIZ_TIMEOUT_API_MS,
        headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
    };

    let data;
    try {
        ({ data } = await axios.post(QUIZ_API_URL, corpo(), opcoes));
    } catch (err) {
        const detalhe = err.response?.data?.error?.message || '';
        if (err.response?.status === 400 && /temperature/i.test(detalhe) && jogosAceitaTemperatura) {
            jogosAceitaTemperatura = false;
            console.warn(
                `⚠️ ${QUIZ_MODELO} recusou "temperature" (${detalhe}). Repetindo sem o parâmetro — ` +
                `o quiz passa a rodar na temperatura padrão do modelo, mais alta que os ${temperatura} ` +
                `escolhidos para ele não inventar resposta. Se começar a aparecer pergunta errada, é aqui.`
            );
            ({ data } = await axios.post(QUIZ_API_URL, corpo(), opcoes));
        } else {
            // A mensagem da OpenAI diz o que está errado (modelo inexistente,
            // cota, schema inválido); sem ela sobra um "400" no log e meia hora
            // de adivinhação.
            throw new Error(detalhe || err.message);
        }
    }

    // Uma vez por execução, registra o que a API DISSE ter usado — não o que
    // pedimos. É a diferença entre "configurei o Luna" e "o Luna respondeu":
    // apelido de modelo resolve para uma versão datada, e é ela que aparece
    // aqui. Se um dia a conta cair para outro modelo, o log denuncia.
    if (!jogosModeloConfirmado) {
        jogosModeloConfirmado = true;
        console.log(`🎮 Confirmado pela API: respondeu ${data?.model || '(modelo não informado)'}.`);
    }

    const escolha = data?.choices?.[0]?.message;
    // Recusa é um campo próprio no structured outputs: vem com `content` nulo,
    // e sem tratar viraria "resposta vazia da API" — que manda procurar o
    // problema na rede em vez de no prompt.
    if (escolha?.refusal) throw new Error(`modelo recusou: ${escolha.refusal}`);
    if (!escolha?.content) throw new Error('resposta vazia da API');
    return JSON.parse(escolha.content);
};

// Convites aguardando aceite: "<grupo>|<convidado>" → { ... }
const quizConvites = new Map();
// Partidas em andamento, uma por grupo: "<grupo>" → { ... }
const quizAtivos = new Map();

// Já existe convite de quiz esperando resposta neste grupo? A chave é
// "<grupo>|<convidado>", então é varredura — e ela é barata porque o mapa só
// guarda convites ABERTOS, que vivem no máximo QUIZ_CONVITE_MS.
const quizConviteAbertoNoGrupo = (groupId) => {
    for (const k of quizConvites.keys()) {
        if (k.startsWith(`${groupId}|`)) return true;
    }
    return false;
};

const ehComandoQuiz = (body) =>
    /^[!.]\s*quiz\b/i.test(_limparInvisiveis(body || '').normalize('NFKC'));

// Aceite do convite. Só texto — "1" colidiria com resposta de pergunta.
const QUIZ_SIM = /^(sim|s|aceito|aceitar|bora|vamo|vamos|partiu|topo)$/i;
const QUIZ_NAO = /^(nao|não|n|recuso|recusar|passo|agora nao|agora não)$/i;

const quizNormalizar = (body) => _limparInvisiveis(body || '').normalize('NFKC');

const ehRespostaConviteQuiz = (message) => {
    if (!message?.isGroupMsg) return false;
    const t = quizNormalizar(message.body);
    if (!QUIZ_SIM.test(t) && !QUIZ_NAO.test(t)) return false;
    return quizConvites.has(chavePenalti(message.from, canonicalRankingId(message.author)));
};

// Resposta de pergunta: 1 a 4, com ou sem prefixo. Só conta para quem está
// jogando a partida daquele grupo e ainda não respondeu esta pergunta.
const QUIZ_RESPOSTA_REGEX = /^[!.]?\s*([1-4])\s*$/;
const parseRespostaQuiz = (body) => {
    const m = quizNormalizar(body).match(QUIZ_RESPOSTA_REGEX);
    return m ? parseInt(m[1], 10) : null;
};

// ⚠️ Vale também para quem JÁ respondeu — de propósito. A recusa é decidida em
// registrarRespostaQuiz, não aqui.
//
// Duas razões. A primeira é dar retorno: quando isto devolvia false na segunda
// resposta, o bot ficava mudo, e do lado do jogador silêncio é indistinguível
// de "contou". Foi assim que a suspeita de "dá pra marcar todas as opções"
// nasceu — o bloqueio funcionava, mas nada dizia isso.
//
// A segunda é despacho: as respostas costumam vir como reply à pergunta, então
// um `false` aqui derrubava a mensagem no seletor numérico do !info, que também
// lê número em mensagem citada. Segurar a mensagem aqui a mantém no quiz.
const ehRespostaPerguntaQuiz = (message) => {
    if (!message?.isGroupMsg) return false;
    if (parseRespostaQuiz(message.body) === null) return false;
    const partida = quizAtivos.get(message.from);
    if (!partida || !partida.perguntaAberta) return false;
    const eu = canonicalRankingId(message.author);
    return eu === partida.a.id || eu === partida.b.id;
};

// ── Geração das perguntas (modelo) ───────────────────────────────────────────
// Structured outputs em vez de pedir "responda em JSON": o modelo passa a ser
// obrigado pelo schema, então não há resposta com ```json em volta, texto de
// cortesia antes, nem campo faltando — que é exatamente o que quebraria o
// parse no meio de uma partida valendo XP.
const QUIZ_SCHEMA = {
    type: 'object',
    properties: {
        perguntas: {
            type: 'array',
            minItems: QUIZ_TOTAL_PERGUNTAS,
            maxItems: QUIZ_TOTAL_PERGUNTAS,
            items: {
                type: 'object',
                properties: {
                    pergunta: { type: 'string' },
                    alternativas: {
                        type: 'array', minItems: 4, maxItems: 4, items: { type: 'string' },
                    },
                    correta: { type: 'integer', minimum: 1, maximum: 4 },
                    // Obriga o modelo a escrever POR QUE antes de fixar a
                    // resposta. Isso derruba parte das alucinações sozinho — é
                    // mais difícil justificar "Santos nunca foi rebaixado" do
                    // que só marcar a alternativa. E o grupo vê a justificativa
                    // na revelação, então quando o bot erra dá para discutir o
                    // erro em vez de só desconfiar dele.
                    porque: { type: 'string' },
                },
                required: ['pergunta', 'alternativas', 'correta', 'porque'],
                additionalProperties: false,
            },
        },
    },
    required: ['perguntas'],
    additionalProperties: false,
};

// Temas sorteados a cada partida. Sem isso o modelo cai sempre nos mesmos
// clássicos (Pelé, Maracanaço, Copa de 70) e o grupo decora as respostas.
const QUIZ_TEMAS = [
    'Campeonato Brasileiro e clubes do Brasil',
    'Copa do Mundo (qualquer edição)',
    'Champions League e futebol europeu',
    'Copa Libertadores e futebol sul-americano',
    'craques históricos e recordes individuais',
    'seleções nacionais e Copa América',
    'estádios, técnicos e curiosidades do futebol',
    'regras do futebol e arbitragem',
];

// Segundo eixo de sorteio, multiplicado pelo tema: 8 temas × 5 recortes = 40
// combinações em vez de 8. Recorte de época é de graça em precisão — o modelo
// sabe tanto de 1994 quanto de 2014 —, e é isso que o diferencia de subir a
// temperatura, que compraria variedade pagando em pergunta inventada.
const QUIZ_RECORTES = [
    'privilegie fatos anteriores aos anos 1980',
    'privilegie os anos 1980 e 1990',
    'privilegie os anos 2000',
    'privilegie os anos 2010',
    'misture épocas diferentes entre as cinco perguntas',
];

// Terceiro eixo, e o que resolve o problema de as cinco perguntas saírem no
// mesmo molde. Pedir "varie" em prosa não funcionou: a primeira partida com o
// modelo novo devolveu três "em que ano fulano ganhou a Bola de Ouro" seguidas.
// O anti-repetição não pega isso e nem deve — são perguntas diferentes, com
// respostas diferentes; o que cansa é o FORMATO, e formato ele não compara.
//
// Então o formato deixa de ser escolha do modelo: sorteamos cinco distintos e
// mandamos um para cada pergunta. "Em que ano" continua na lista, porque uma
// pergunta de ano por partida é boa — cinco é que viravam lista telefônica.
const QUIZ_FORMATOS = [
    'QUEM: a pessoa por trás de um lance, campanha ou decisão marcante',
    'QUAL CLUBE ou SELEÇÃO: o time que fez algo específico',
    'ONDE: país, cidade ou estádio em que algo aconteceu',
    'QUANTOS: um placar, número de gols ou de títulos de uma campanha marcante',
    'EM QUE ANO: a data de um acontecimento famoso',
    'APELIDO ou CAMISA: o nome pelo qual alguém ou algum time ficou conhecido',
    'TRANSFERÊNCIA: uma troca de clube que mudou uma carreira ou um time',
    'TROFÉU: qual prêmio ou título alguém levou, ou quem levou determinado troféu',
    'REGRA ou ARBITRAGEM: uma regra do jogo, ou uma decisão polêmica famosa',
    'CURIOSIDADE: um fato surpreendente que o torcedor comenta quando descobre',
];

// Sorteia N distintos preservando a ordem aleatória (Fisher-Yates parcial).
const sortearDistintos = (lista, n) => {
    const copia = [...lista];
    for (let i = copia.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copia[i], copia[j]] = [copia[j], copia[i]];
    }
    return copia.slice(0, n);
};

const gerarPerguntasQuiz = async (groupId, historico = []) => {
    const tema = memSortear(QUIZ_TEMAS, 'temaQuiz', groupId);
    const recorte = QUIZ_RECORTES[Math.floor(Math.random() * QUIZ_RECORTES.length)];
    const formatos = sortearDistintos(QUIZ_FORMATOS, QUIZ_TOTAL_PERGUNTAS)
        .map((f, i) => `  ${i + 1}. ${f}`).join('\n');
    // O que já caiu NESTE grupo vai no prompt. É a camada barata do
    // anti-repetição; a que garante é o descarte em montarPerguntasQuiz.
    const jaCaiu = historico.slice(-QUIZ_MEMORIA_PROMPT).map((h) => `- ${h.p}`).join('\n');
    // ⚠️ A regra sobre superlativo vem de erros REAIS na estreia: o bot disse que
    // o Santos nunca foi rebaixado (foi, em 2023) e que Roberto Dinamite era o
    // maior artilheiro do Fla-Flu (ele era do Vasco — nunca jogou um). As duas
    // eram perguntas de superlativo/recorde, que é onde o modelo mais inventa:
    // responder exige varrer uma lista inteira, e ele "lembra" um nome plausível
    // em vez de admitir que não sabe.
    //
    // O veto era TOTAL e foi afrouxado junto com a troca do grok-4-fast pelo
    // gpt-5.6-luna, porque banir superlativo inteiro tirava do quiz uma família
    // que é justamente a mais divertida ("maior artilheiro da Champions"). Agora
    // passa o superlativo consagrado e continua vetado o que exige varrer lista
    // obscura. Se voltar a aparecer resposta errada no grupo, a primeira coisa a
    // olhar é esta regra — e o `porque` de cada pergunta fica no log para isso.
    const prompt =
        `Crie ${QUIZ_TOTAL_PERGUNTAS} perguntas de quiz sobre futebol, em português do Brasil, ` +
        `com foco em: ${tema}.\n` +
        `Recorte de época: ${recorte}.\n` +
        (jaCaiu
            ? `\nJÁ CAÍRAM NESTE GRUPO — não repita nenhuma destas, nem uma versão ` +
              `reescrita da mesma pergunta (mesmo fato, outras palavras, conta como repetida). ` +
              `Se o assunto que você ia usar está na lista, escolha outro:\n${jaCaiu}\n\n`
            : '') +
        `FORMATO DE CADA PERGUNTA — use exatamente um por pergunta, nesta ordem:\n` +
        `${formatos}\n` +
        `Se o formato sorteado não combinar com o tema, force o encaixe mudando o\n` +
        `assunto da pergunta, nunca o formato.\n` +
        `\n` +
        `TOM: quiz de programa de TV, não prova de escola. A pergunta boa é a que faz\n` +
        `o cara falar "essa eu sei!" ou "não acredito nisso" — tem uma história, um\n` +
        `lance, uma zebra, um apelido, uma polêmica. A pergunta ruim é consulta a\n` +
        `almanaque: data solta, número de fundação, dado que ninguém comenta no bar.\n` +
        `\n` +
        `Calibragem — existe teto de facilidade, não só piso:\n` +
        `- FÁCIL DEMAIS: "Em que ano Kaká ganhou a Bola de Ouro?" — data decorada,\n` +
        `  sem história nenhuma por trás.\n` +
        `- FÁCIL DEMAIS: "Qual clube Drogba defendia na final da Champions de 2012?"\n` +
        `  — a própria pergunta entrega a resposta para quem viu o jogo.\n` +
        `- BOA: "Quem marcou o gol que eliminou o Brasil na Copa de 2006?"\n` +
        `- BOA: "Que seleção o Senegal derrotou na estreia da Copa de 2002?"\n` +
        `- BOA: "Qual seleção azarona ganhou a Eurocopa de 2004?"\n` +
        `\n` +
        `Regras:\n` +
        `- Cada pergunta tem exatamente 4 alternativas e apenas UMA correta.\n` +
        `- Superlativo só se for consagrado e estável ("maior artilheiro da Champions",\n` +
        `  "primeiro brasileiro a ganhar a Bola de Ouro"). PROIBIDO o superlativo que\n` +
        `  exige varrer uma lista obscura na memória: "o único time que nunca...",\n` +
        `  "quem mais venceu o estadual tal". É a principal fonte de resposta errada.\n` +
        `- Se você não tem CERTEZA da resposta, troque a pergunta. Uma pergunta ` +
        `mediana e certa vale mais que uma ótima e errada.\n` +
        `- Nada que dependa da temporada atual ou dos últimos 12 meses.\n` +
        `- As 3 alternativas erradas devem ser plausíveis, mas inequivocamente erradas: ` +
        `nenhuma pode ser defensável como também correta.\n` +
        `- Pergunta curta (até 100 caracteres) e alternativas curtas (até 40 caracteres).\n` +
        `- "correta" é o número da alternativa certa, de 1 a 4. Varie a posição da correta.\n` +
        `- "porque" é uma frase curta justificando a resposta. Escreva-a antes de decidir ` +
        `a alternativa: se não conseguir justificar em uma linha, troque a pergunta.`;

    const { perguntas } = await chamarModeloJogos({
        sistema: 'Você cria quizzes de futebol precisos e objetivos.',
        prompt,
        schema: QUIZ_SCHEMA,
        nomeSchema: 'quiz_futebol',
        temperatura: QUIZ_TEMPERATURA,
    });

    // Justificativas só no log. Quando alguém do grupo disser "o bot errou",
    // você vê aqui em que ele se baseou, sem poluir a conversa.
    for (const p of perguntas || []) {
        if (p?.porque) console.log(`🧠 [quiz] ${p.pergunta} → ${p.alternativas?.[p.correta - 1]} (${p.porque})`);
    }

    // O schema garante o formato, não o conteúdo. Validamos assim mesmo: uma
    // pergunta malformada aqui vira uma partida injusta valendo XP.
    if (!Array.isArray(perguntas) || perguntas.length !== QUIZ_TOTAL_PERGUNTAS) {
        throw new Error(`esperava ${QUIZ_TOTAL_PERGUNTAS} perguntas, veio ${perguntas?.length}`);
    }
    for (const p of perguntas) {
        if (!p.pergunta || !Array.isArray(p.alternativas) || p.alternativas.length !== 4) {
            throw new Error('pergunta sem 4 alternativas');
        }
        if (!Number.isInteger(p.correta) || p.correta < 1 || p.correta > 4) {
            throw new Error(`indice de resposta invalido: ${p.correta}`);
        }
    }
    return perguntas;
};

// ── Montagem da partida (com descarte de repetidas) ──────────────────────────
// Esta é a camada que GARANTE pergunta inédita para o grupo: o prompt pede, e
// aqui a gente confere. Perguntas repetidas são descartadas e o que sobra é
// acumulado entre as tentativas — assim um lote com 2 repetidas não joga fora
// as 3 boas, só busca as 2 que faltam.
//
// Também deduplica DENTRO do lote: o modelo às vezes devolve a mesma pergunta
// duas vezes na mesma resposta, e isso ninguém tinha notado porque só aparecia
// com o grupo já jogando.
const montarPerguntasQuiz = async (groupId) => {
    const historico = memLista('quiz', groupId);
    // A RESPOSTA entra na impressão digital junto com o enunciado. Duas
    // perguntas reescritas dividem pouca palavra no enunciado mas terminam na
    // mesma resposta — é ela que amarra as duas como sendo a mesma.
    const digital = (pergunta, resposta) => memTokens(`${pergunta} ${resposta || ''}`);
    const vistos = historico.map((h) => digital(h.p, h.r));
    const aceitas = [];
    let ultimoErro = null;

    for (let t = 1; t <= QUIZ_TENTATIVAS && aceitas.length < QUIZ_TOTAL_PERGUNTAS; t++) {
        let lote;
        try {
            lote = await gerarPerguntasQuiz(groupId, historico);
        } catch (err) {
            ultimoErro = err;
            console.warn(`⚠️ Quiz: tentativa ${t}/${QUIZ_TENTATIVAS} falhou (${err.message}).`);
            continue;
        }
        for (const p of lote) {
            if (aceitas.length >= QUIZ_TOTAL_PERGUNTAS) break;
            const tokens = digital(p.pergunta, p.alternativas[p.correta - 1]);
            const repetida = vistos.some((v) => memSemelhanca(tokens, v) >= QUIZ_SEMELHANCA_MAX);
            if (repetida) {
                console.log(`🔁 [quiz] descartada, já caiu neste grupo: ${p.pergunta}`);
                continue;
            }
            vistos.push(tokens);
            aceitas.push(p);
        }
    }

    if (aceitas.length < QUIZ_TOTAL_PERGUNTAS) {
        throw ultimoErro
            || new Error(`só ${aceitas.length} perguntas inéditas em ${QUIZ_TENTATIVAS} tentativas`);
    }

    // Grava só depois de fechar as 5: partida que não vai acontecer não queima
    // pergunta do repertório do grupo.
    await memRegistrar(
        'quiz', groupId,
        aceitas.map((p) => ({ p: p.pergunta, r: p.alternativas[p.correta - 1], t: Date.now() })),
        QUIZ_MEMORIA_MAX
    );
    return aceitas;
};

// ── Persistência do resultado ────────────────────────────────────────────────
// desafianteId/convidadoId vêm separados de vencedor/perdedor de propósito: o
// cooldown é sobre QUEM CHAMOU quem, e o resultado não diz isso.
const registrarQuiz = async ({ groupId, vencedor, perdedor, empate, desafianteId, convidadoId }) =>
    withPenaltisMutex(async () => {
        const fv = fichaPenalti(groupId, vencedor.id);
        const fp = fichaPenalti(groupId, perdedor.id);
        if (vencedor.nome) fv.nome = vencedor.nome;
        if (perdedor.nome) fp.nome = perdedor.nome;
        fv.quizzes = (fv.quizzes || 0) + 1;
        fp.quizzes = (fp.quizzes || 0) + 1;

        // Empate não move XP: os dois souberam o mesmo tanto, tirar de alguém
        // seria decidir no par ou ímpar o que o jogo não decidiu.
        const transferido = empate ? 0 : transferirXp(fv, fp);
        if (!empate) fv.quizVitorias = (fv.quizVitorias || 0) + 1;

        // As 6h contam a partir da partida JOGADA, não do convite — igual ao
        // pênalti. Convite ignorado ou recusado não queima o dia de ninguém.
        // Um sentido só (quem convidou → quem foi convidado): o convidado pode
        // chamar a revanche na hora, como o goleiro pode revidar o pênalti.

        await dbPenaltis.write();
        return { vencedor: fv, perdedor: fp, transferido };
    });

// ── Convite ──────────────────────────────────────────────────────────────────
const convidarQuiz = async (client, message) => {
    const groupId = message.from;
    const desafianteId = canonicalRankingId(message.author);

    // Antes de qualquer outra checagem: se o grupo está vendo jogo, nem começa.
    // Fica aqui em cima de propósito — não faz sentido validar menção, cooldown
    // e duelo para depois dizer que estava bloqueado o tempo todo.
    if (partidaAoVivoDoGrupo(groupId)) {
        await client.reply(groupId, AVISO_PARTIDA_AO_VIVO, message.id.toString());
        return;
    }

    if (quizAtivos.has(groupId)) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n⏳ Já tem um quiz rolando neste grupo. Espera terminar.`,
            message.id.toString());
        return;
    }

    const alvos = mencionadosDoPenalti(message);
    if (!alvos.length) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n❌ Marque contra quem você quer jogar.\n- Use: *!quiz @fulano*`,
            message.id.toString());
        return;
    }

    const convidado = alvos[0];
    const convidadoId = canonicalRankingId(convidado.id);

    if (convidadoId === desafianteId) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n❌ Jogar quiz sozinho não tem graça.`,
            message.id.toString());
        return;
    }

    const participantes = message.chat?.participants || [];
    if (participantes.length && !participantes.some(p => canonicalRankingId(p.id?._serialized) === convidadoId)) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n❌ Essa pessoa não está no grupo.`,
            message.id.toString());
        return;
    }

    if (quizConvites.has(chavePenalti(groupId, convidadoId))) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n⏳ Essa pessoa já tem um convite aberto.`,
            message.id.toString());
        return;
    }

    // Só um convite de quiz aberto por grupo. Não é intervalo de tempo: é a
    // mesma regra de "um quiz por vez", aplicada à fase do convite. Sem isso,
    // dez pessoas mandam "!quiz @fulano" de uma vez, o grupo recebe dez
    // convites e nove deles morrem em "outro quiz começou antes".
    if (quizConviteAbertoNoGrupo(groupId)) {
        await client.reply(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n⏳ Já tem um convite de quiz esperando resposta neste grupo.`,
            message.id.toString());
        return;
    }

    const desafianteNome = nomeExibivelPenalti(message, desafianteId);
    const tagConvidado = `@${String(convidado.raw).split('@')[0]}`;

    const timer = setTimeout(() => {
        quizConvites.delete(chavePenalti(groupId, convidadoId));
        client.sendText(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n😴 Ninguém aceitou o desafio. Quiz cancelado — nenhum XP em jogo.`
        ).catch(() => {});
    }, QUIZ_CONVITE_MS);
    timer.unref?.();

    quizConvites.set(chavePenalti(groupId, convidadoId), {
        desafiante: { id: desafianteId, nome: desafianteNome, raw: message._authorRaw || message.author },
        convidado: { id: convidadoId, raw: convidado.raw },
        timer,
    });

    const texto =
        `⊷「 🧠 Quiz 」⊷\n\n` +
        `*${desafianteNome}* desafiou ${tagConvidado} para um quiz de futebol!\n\n` +
        `${QUIZ_TOTAL_PERGUNTAS} perguntas · 30s cada · quem acertar mais leva *${XP_APOSTA} xp* do outro\n\n` +
        `${tagConvidado}, responda *SIM* para aceitar. Você tem 1 minuto.\n` +
        `_Se ignorar, o desafio é cancelado e ninguém perde XP._`;

    if (client.sendTextComMencoes) {
        await client.sendTextComMencoes(groupId, texto, [convidado.raw], message.id.toString());
    } else {
        await client.sendText(groupId, texto);
    }
};

// ── Aceite / recusa ──────────────────────────────────────────────────────────
const responderConviteQuiz = async (client, message) => {
    const groupId = message.from;
    const convidadoId = canonicalRankingId(message.author);
    const chave = chavePenalti(groupId, convidadoId);

    const convite = quizConvites.get(chave);
    if (!convite) return;

    quizConvites.delete(chave);
    clearTimeout(convite.timer);

    const convidadoNome = nomeExibivelPenalti(message, convidadoId);

    if (QUIZ_NAO.test(quizNormalizar(message.body))) {
        await client.sendText(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n🙅 *${convidadoNome}* recusou o desafio. Ninguém perde XP.`
        ).catch(() => {});
        return;
    }

    if (quizAtivos.has(groupId)) {
        await client.sendText(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n⏳ Outro quiz começou antes neste grupo. Tente de novo depois.`
        ).catch(() => {});
        return;
    }

    // Trava o grupo ANTES do await da API: sem isso, dois aceites simultâneos
    // iniciariam duas partidas e as respostas "2" ficariam ambíguas.
    quizAtivos.set(groupId, { carregando: true });

    await client.sendText(groupId,
        `⊷「 🧠 Quiz 」⊷\n\n✅ *${convidadoNome}* aceitou! Preparando as perguntas...`
    ).catch(() => {});

    let perguntas;
    try {
        // As tentativas (timeout, 5xx passageiro, lote repetido) são tratadas
        // dentro de montarPerguntasQuiz. Chegando erro aqui, acabou: cancelamos
        // limpo — melhor quiz indisponível que quiz quebrado valendo XP.
        perguntas = await montarPerguntasQuiz(groupId);
    } catch (err) {
        console.error(`❌ Quiz cancelado, geração falhou ${QUIZ_TENTATIVAS} vezes:`, err.message);
        quizAtivos.delete(groupId);
        await client.sendText(groupId,
            `⊷「 🧠 Quiz 」⊷\n\n❌ Não consegui montar as perguntas agora. Quiz cancelado — ninguém perde XP.`
        ).catch(() => {});
        return;
    }

    const partida = {
        a: { ...convite.desafiante, pontos: 0 },
        b: { id: convidadoId, nome: convidadoNome, raw: convite.convidado.raw, pontos: 0 },
        perguntas,
        indice: 0,
        perguntaAberta: null,
        timer: null,
    };
    quizAtivos.set(groupId, partida);
    await enviarPerguntaQuiz(client, groupId);
};

// ── Perguntas ────────────────────────────────────────────────────────────────
const enviarPerguntaQuiz = async (client, groupId) => {
    const partida = quizAtivos.get(groupId);
    if (!partida || partida.carregando) return;

    if (partida.indice >= partida.perguntas.length) {
        await finalizarQuiz(client, groupId);
        return;
    }

    const numero = partida.indice + 1;
    const q = partida.perguntas[partida.indice];
    partida.perguntaAberta = { respostas: {}, correta: q.correta, numero };

    const timer = setTimeout(() => {
        // Ninguém (ou só um) respondeu a tempo — segue o jogo.
        avancarQuiz(client, groupId, '⏰ Tempo!').catch(() => {});
    }, QUIZ_PERGUNTA_MS);
    timer.unref?.();
    partida.timer = timer;

    const tagA = `@${String(partida.a.raw).split('@')[0]}`;
    const tagB = `@${String(partida.b.raw).split('@')[0]}`;
    const alternativas = q.alternativas.map((alt, i) => ` *${i + 1}* - ${alt}`).join('\n');

    const texto =
        `⊷「 🧠 Quiz ${numero}/${partida.perguntas.length} 」⊷\n\n` +
        `${tagA} ${tagB}\n\n` +
        `*${q.pergunta}*\n\n${alternativas}\n\n` +
        `_30 segundos. Responda com o número._`;

    if (client.sendTextComMencoes) {
        await client.sendTextComMencoes(groupId, texto, [partida.a.raw, partida.b.raw]);
    } else {
        await client.sendText(groupId, texto);
    }
};

// Registra a resposta de um dos dois. Só o PRIMEIRO acerto pontua — por isso a
// pergunta fecha assim que alguém acerta, sem esperar os 30s.
const registrarRespostaQuiz = async (client, message) => {
    const groupId = message.from;
    const partida = quizAtivos.get(groupId);
    if (!partida || !partida.perguntaAberta) return;

    const eu = canonicalRankingId(message.author);
    const escolha = parseRespostaQuiz(message.body);
    const aberta = partida.perguntaAberta;

    // Uma resposta por pergunta, por pessoa. Sem isso bastaria mandar 1, 2, 3 e
    // 4 dentro dos 30s para acertar sempre — o quiz viraria um teste de quem
    // digita mais rápido. Responde com 🔒 em vez de mensagem: quem está
    // martelando o teclado geraria uma enxurrada de texto no grupo.
    if (eu in aberta.respostas) {
        try { await client.react(message.id.toString(), '🔒'); } catch {}
        return;
    }
    aberta.respostas[eu] = escolha;

    const jogador = eu === partida.a.id ? partida.a : partida.b;

    if (escolha === aberta.correta) {
        jogador.pontos++;
        await avancarQuiz(client, groupId, `✅ *${jogador.nome}* acertou primeiro!`);
        return;
    }

    // Errou. Se os dois já erraram, não há mais o que esperar.
    if (Object.keys(aberta.respostas).length >= 2) {
        await avancarQuiz(client, groupId, '❌ Os dois erraram!');
        return;
    }
    try { await client.react(message.id.toString(), '❌'); } catch {}
};

const avancarQuiz = async (client, groupId, motivo) => {
    const partida = quizAtivos.get(groupId);
    if (!partida || !partida.perguntaAberta) return; // já avançou

    const q = partida.perguntas[partida.indice];
    clearTimeout(partida.timer);
    partida.perguntaAberta = null;
    partida.indice++;

    // A justificativa (q.porque) NÃO vai para o grupo — de propósito. Ela existe
    // para obrigar o modelo a fundamentar a resposta antes de escolher a
    // alternativa, que é o que reduz alucinação; ler não era o objetivo. Custa
    // ~100 tokens por quiz (US$ 0,00025) e fica no log para você conferir
    // quando alguém contestar uma resposta.
    await client.sendText(groupId,
        `${motivo}\n_Resposta: *${q.correta}* - ${q.alternativas[q.correta - 1]}_\n\n` +
        `📊 ${partida.a.nome} *${partida.a.pontos}* x *${partida.b.pontos}* ${partida.b.nome}`
    ).catch(() => {});

    // Respiro entre perguntas: sem ele, três mensagens do bot chegam no mesmo
    // segundo e a próxima pergunta some no meio da rolagem.
    await new Promise((r) => setTimeout(r, 2500));
    await enviarPerguntaQuiz(client, groupId);
};

const finalizarQuiz = async (client, groupId) => {
    const partida = quizAtivos.get(groupId);
    if (!partida) return;
    quizAtivos.delete(groupId);
    clearTimeout(partida.timer);

    const { a, b } = partida;
    const empate = a.pontos === b.pontos;
    const [vencedor, perdedor] = a.pontos >= b.pontos ? [a, b] : [b, a];

    const placar = await registrarQuiz({
        groupId,
        vencedor: { id: vencedor.id, nome: vencedor.nome },
        perdedor: { id: perdedor.id, nome: perdedor.nome },
        empate,
        // partida.a é sempre quem mandou o !quiz; partida.b, quem aceitou.
        desafianteId: a.id,
        convidadoId: b.id,
    });

    const tagV = `@${String(vencedor.raw).split('@')[0]}`;
    const tagP = `@${String(perdedor.raw).split('@')[0]}`;

    const texto = empate
        ? `⊷「 🧠 Fim do Quiz 」⊷\n\n` +
          `🤝 *EMPATE* — ${a.pontos} a ${b.pontos}\n` +
          `${tagV} e ${tagP} sabem o mesmo tanto. Ninguém ganha nem perde XP.`
        : `⊷「 🧠 Fim do Quiz 」⊷\n\n` +
          `🏆 ${tagV} venceu por *${vencedor.pontos} a ${perdedor.pontos}*!\n\n` +
          `📈 ${tagV} *${placar.vencedor.xp} xp* _(+${placar.transferido})_\n` +
          `📉 ${tagP} *${placar.perdedor.xp} xp* _(-${placar.transferido})_`;

    if (client.sendTextComMencoes) {
        await client.sendTextComMencoes(groupId, texto, [vencedor.raw, perdedor.raw]);
    } else {
        await client.sendText(groupId, texto);
    }
};

export { QUIZ_MODELO, QUIZ_API_URL, QUIZ_CONVITE_MS, QUIZ_PERGUNTA_MS, QUIZ_TOTAL_PERGUNTAS, QUIZ_TIMEOUT_API_MS, QUIZ_TEMPERATURA, QUIZ_MEMORIA_MAX, QUIZ_MEMORIA_PROMPT, QUIZ_SEMELHANCA_MAX, QUIZ_TENTATIVAS, jogosAceitaTemperatura, jogosModeloConfirmado, chamarModeloJogos, quizConvites, quizAtivos, quizConviteAbertoNoGrupo, ehComandoQuiz, QUIZ_SIM, QUIZ_NAO, quizNormalizar, ehRespostaConviteQuiz, QUIZ_RESPOSTA_REGEX, parseRespostaQuiz, ehRespostaPerguntaQuiz, QUIZ_SCHEMA, QUIZ_TEMAS, QUIZ_RECORTES, QUIZ_FORMATOS, sortearDistintos, gerarPerguntasQuiz, montarPerguntasQuiz, registrarQuiz, convidarQuiz, responderConviteQuiz, enviarPerguntaQuiz, registrarRespostaQuiz, avancarQuiz, finalizarQuiz };
