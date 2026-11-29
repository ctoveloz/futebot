import { dbJogosMemoria } from '../core/db.js';

// ============================================================================

// ============================================================================
// MEMÓRIA DE JOGOS — o que já caiu em cada grupo (anti-repetição)
// ----------------------------------------------------------------------------
// Sortear tema (quiz) e categoria (forca) diminui a repetição, mas não impede:
// o quiz roda a temperature 0.3 de propósito — temperatura alta numa tarefa
// factual inventa, e isso já custou pergunta errada valendo XP — e temperatura
// baixa com o mesmo tema devolve quase sempre a mesma pergunta. O sorteio
// também não tem memória: nada impedia o mesmo tema sair duas vezes seguidas.
//
// Pergunta repetida é o pior caso do quiz, pior que pergunta difícil: quem já
// jogou aquela responde de memória e TIRA XP do outro sem saber futebol. Deixa
// de ser jogo de conhecimento e vira jogo de quem estava online semana passada.
//
// POR QUE POR GRUPO, E NÃO GLOBAL
// Dois grupos não conversam entre si: a mesma pergunta em grupos diferentes é
// conteúdo novo para cada um. Memória global gastaria o repertório do bot
// inteiro para resolver um problema que só existe dentro de um grupo.
//
// DUAS CAMADAS, PORQUE UMA SÓ NÃO BASTA
//   1. O prompt recebe o que já caiu e é mandado não repetir. Barato e melhora
//      muito a variedade — mas é um PEDIDO, e o modelo rápido desobedece.
//   2. A validação DESCARTA o que voltou repetido. Essa é a garantia: não
//      depende de o modelo obedecer, e é ela que faz a promessa se cumprir.
//
// COMPARAÇÃO POR SEMELHANÇA, NÃO POR TEXTO IGUAL
// Texto igual não pega nada: o modelo reescreve. "Quem foi campeão da Copa de
// 1970?" e "Qual seleção venceu a Copa do Mundo de 1970?" são a mesma pergunta
// para quem joga e dois textos diferentes para um ===. Comparo o conjunto de
// palavras de conteúdo: acima de QUIZ_SEMELHANCA_MAX é a mesma pergunta
// reescrita e cai fora.
//
// Duas decisões que vieram de testar a conta em perguntas de verdade:
//   • Sobreposição (interseção ÷ conjunto menor), não Jaccard. Pergunta é texto
//     curto: reescrever "Por qual clube Romário virou ídolo?" muda quase todas
//     as palavras, e o Jaccard das duas dá 0.33 — passaria batido.
//   • Ano diferente é veto. "Copa de 1970" e "Copa de 1982" compartilham TODAS
//     as palavras menos o ano, batem 0.75 de sobreposição e são perguntas
//     completamente diferentes. Sem essa regra o bot descartaria pergunta nova.
// ============================================================================

// Palavras que aparecem em quase toda pergunta de futebol e por isso não
// distinguem nada — se entrassem na conta, duas perguntas sobre assuntos
// completamente diferentes pareceriam parecidas só por serem perguntas.
const JOGOS_STOPWORDS = new Set([
    'QUAL', 'QUEM', 'QUANDO', 'ONDE', 'COMO', 'QUANTOS', 'QUANTAS', 'QUAIS',
    'PARA', 'PELO', 'PELA', 'COMO', 'ESSE', 'ESSA', 'ISSO', 'MAIS', 'MENOS',
    'FOTO', 'TIME', 'CLUBE', 'JOGO', 'JOGOU', 'ANOS', 'CONTRA', 'SOBRE',
    'FUTEBOL', 'JOGADOR', 'SELECAO', 'SEGUNDO', 'PRIMEIRO', 'ENTRE', 'FORAM',
]);

// Texto → conjunto de palavras de conteúdo, sem acento e sem caixa. Corte em 4
// letras: abaixo disso é artigo, preposição e número solto.
const memTokens = (texto) => new Set(
    String(texto || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toUpperCase()
        .split(/[^A-Z0-9]+/)
        .filter((t) => t.length >= 4 && !JOGOS_STOPWORDS.has(t))
);

// 1 = uma pergunta contém todas as palavras da outra, 0 = nada em comum.
const memSemelhanca = (a, b) => {
    // Menos de 2 palavras de conteúdo não dá para comparar: 1 palavra em comum
    // daria 1.0 e descartaria qualquer pergunta sobre o mesmo craque.
    if (a.size < 2 || b.size < 2) return 0;

    // Veto do ano: se as duas citam ano e nenhum coincide, são perguntas
    // diferentes, por mais palavras que dividam.
    const anos = (s) => [...s].filter((t) => /^(1[89]|20)\d{2}$/.test(t));
    const anosA = anos(a);
    const anosB = anos(b);
    if (anosA.length && anosB.length && !anosA.some((t) => anosB.includes(t))) return 0;

    let inter = 0;
    for (const t of a) if (b.has(t)) inter++;
    return inter / Math.min(a.size, b.size);
};

// Acessores tolerantes a banco antigo/parcial: qualquer chave que falte nasce
// aqui, então nunca é preciso migrar o arquivo na mão.
const memLista = (jogo, groupId) => {
    const raiz = (dbJogosMemoria.data[jogo] ||= {});
    return (raiz[groupId] ||= []);
};

// Guarda os itens novos e corta os mais antigos. O teto existe porque a lista
// vai inteira para o prompt: sem limite, o histórico acabaria custando mais
// tokens que a própria pergunta, e o modelo perde o que importa no meio.
const memRegistrar = async (jogo, groupId, itens, teto) => {
    const lista = memLista(jogo, groupId);
    lista.push(...itens);
    if (lista.length > teto) lista.splice(0, lista.length - teto);
    await dbJogosMemoria.write();
};

// Sorteio sem repetir o anterior DAQUELE grupo. Com 8 temas, o sorteio cego
// devolvia o mesmo tema duas partidas seguidas uma vez a cada oito — e duas
// partidas seguidas no mesmo tema é exatamente quando a repetição aparece.
const memSortear = (opcoes, jogo, groupId) => {
    const mapa = (dbJogosMemoria.data[jogo] ||= {});
    const anterior = mapa[groupId];
    const pool = opcoes.length > 1 ? opcoes.filter((o) => o !== anterior) : opcoes;
    const escolha = pool[Math.floor(Math.random() * pool.length)];
    mapa[groupId] = escolha;   // persistido no próximo memRegistrar
    return escolha;
};

export { JOGOS_STOPWORDS, memTokens, memSemelhanca, memLista, memRegistrar, memSortear };
