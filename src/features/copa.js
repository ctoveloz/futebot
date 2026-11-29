import { dbRodadas } from '../core/db.js';
import { traduzirPais } from '../dados/futebol.js';

// ============================================================================
// CONFIGURAÇÃO DO RANKING EXCLUSIVO DA COPA (!rank-copa)
// Campeonato principal de curta duração (~1 mês). Os acertos são acumulados
// em dbPalpites.data.rankingCopa separadamente do ranking geral, contando
// apenas jogos cujo `campeonato` casar com COPA_CONFIG.matches.
// Para trocar de torneio, basta editar este bloco.
// ============================================================================
const COPA_CONFIG = {
    titulo: 'Ranking Copa do Mundo 2026',  // título do !rank-copa (acumulado)
    nome: 'Copa do Mundo 2026',            // nome curto usado no cabeçalho das rodadas
    // Nomes (em minúsculas) que o campo `campeonato` do jogo deve conter
    matches: ['world championship', 'world cup', 'copa do mundo'],
    // Exclui eliminatórias/qualificatórias (ex.: "World Championship Qual. CONMEBOL")
    // e o Mundial de Clubes (ex.: "FIFA Club World Cup"), que NÃO é a Copa do Mundo.
    excludes: ['qual', 'eliminat', 'club'],
    maxLugares: 10, // nº máximo de colocações exibidas em cada lista
    minutosEstatistica: 5 // minutos após o último jogo do dia para disparar a estatística
};

// Verifica se um jogo (pelo nome do campeonato) faz parte da Copa configurada
const jogoEhCopa = (campeonato) => {
    if (!campeonato) return false;
    const c = campeonato.toLowerCase();
    if (COPA_CONFIG.excludes.some(e => c.includes(e))) return false;
    return COPA_CONFIG.matches.some(m => c.includes(m));
};

// Texto do campeonato para EXIBIÇÃO nos alertas (gol/anulado/pré-jogo).
// Copa → "Copa do Mundo 2026" (sem país). Demais → "Campeonato (País traduzido)".
// Apenas display: jogoEhCopa/ranking/grupoSegueCampeonato continuam usando o
// campo interno jogo.campeonato em inglês, então palpites/rankings não mudam.
const campeonatoDisplay = (campeonato, pais) => {
    if (!campeonato) return '';
    if (jogoEhCopa(campeonato)) return COPA_CONFIG.nome;
    const paisPT = traduzirPais(pais);
    return paisPT ? `${campeonato} (${paisPT})` : campeonato;
};

// "Dia lógico" da rodada da Copa (formato d/m/aaaa).
// O dia NÃO vira à meia-noite: vira às 05:00, que cai dentro da janela de
// descanso do bot (03:30 → 07:30). Por quê: um jogo que começa 23:00 e termina
// ~01:00 do dia seguinte deve continuar na MESMA rodada dos jogos da tarde.
// Só quando o bot volta às 07:30 e varre os jogos do dia é que abre nova rodada.
const getDataHoje = () => {
    const d = new Date(Date.now() - 5 * 60 * 60 * 1000); // desloca -5h → o dia "vira" às 05:00
    return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
};

// Normaliza nome de time/seleção para comparação resiliente entre fontes diferentes
// (agenda do banco `hoje` vs página ao vivo): remove acentos, caixa e espaços extras.
// Ex.: "São Paulo" / "SAO  PAULO" / "são paulo" → "sao paulo".
const normNomeTime = (s) => (s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .trim().toLowerCase().replace(/\s+/g, ' ');

// Chave normalizada de um jogo (apenas pelos times)
const jogoKeyCopa = (timeCasa, timeVisitante) =>
    `${normNomeTime(timeCasa)}_x_${normNomeTime(timeVisitante)}`;

// Garante que exista uma rodada para o dia de hoje. Se hoje for um novo dia com
// jogo da Copa, abre a próxima rodada. Deve ser chamada dentro do withPalpitesMutex
// (o caller é responsável por persistir com dbRodadas.write()).
const ensureRodadaHoje = () => {
    const hoje = getDataHoje();
    if (dbRodadas.data.dataRodadaAtual !== hoje) {
        const novo = (dbRodadas.data.rodadaAtual || 0) + 1;
        dbRodadas.data.rodadaAtual = novo;
        dbRodadas.data.dataRodadaAtual = hoje;
        dbRodadas.data.rodadas[novo] = {
            numero: novo,
            data: hoje,
            totalPalpites: 0,         // palpites em jogos da Copa nesta rodada (todos os grupos)
            gruposParticipantes: {},  // groupId -> true (grupos que palpitaram, p/ contagem)
            jogos: {},                // chave do jogo -> { times, placar, palpites, acertos, grupos }
            jogosFinalizados: {},     // chave do jogo -> true (controla "último jogo do dia")
            campeonatos: [],          // "campeonato|pais" dos jogos da Copa vistos na rodada
            grupos: {},               // groupId -> { nome, usuarios: { userId: { nome, acertos } } }
            enviada: false,
            enviarEm: null            // timestamp para disparo da estatística (+5min)
        };
    }
    return dbRodadas.data.rodadas[dbRodadas.data.rodadaAtual];
};

export { COPA_CONFIG, jogoEhCopa, campeonatoDisplay, getDataHoje, normNomeTime, jogoKeyCopa, ensureRodadaHoje };
