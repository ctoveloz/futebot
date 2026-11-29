import { JSONFilePreset } from 'lowdb/node';
import { copyFile, stat } from 'fs/promises';

const defaultGrupos = { grupos: {} };
const dbGrupos = await JSONFilePreset('./data/grupos.json', defaultGrupos);

// Quais números o bot conhece. `ids` cresce quando um número novo é pareado
// pelo painel; `fila` lista os que atendem uma conversa por vez (ver
// criarFilaConversas). Números novos entram na fila por padrão — número recém
// vinculado é o que mais precisa parecer humano.
const dbSockets = await JSONFilePreset('./data/sockets.json', { ids: [1], fila: [] });

// ============================================================================
// SALVAR GRUPOS — write + rotação de backup no MÁXIMO uma vez por dia
// ----------------------------------------------------------------------------
// A rotação rodava antes de CADA write: três cópias do arquivo inteiro por
// gravação (~470 KB em produção, com 156 KB de grupos.json), disparada de 12
// pontos do código.
//
// Além do custo, ela protegia menos do que parecia:
//  • O write do lowdb já é atômico — o steno grava num ".grupos.json.tmp" e faz
//    rename. Uma queda no meio da gravação nunca deixou JSON pela metade, então
//    o backup nunca serviu para esse caso.
//  • A rotação em si NÃO é atômica: morrer entre a segunda e a terceira cópia
//    deixa bak1 idêntico ao arquivo atual — a geração some justamente no
//    cenário em que ela seria usada.
//
// O caso real que o backup cobre é outro: alguém (ou um bug) estragou os dados
// e só se percebe horas depois. Para isso, uma geração por dia é melhor que
// três da última hora — e custa 1/12 do I/O.
const BACKUP_GRUPOS_INTERVALO_MS = 24 * 60 * 60 * 1000;

// Semeado pelo mtime do bak1 em disco, não por 0. Com autorestart do pm2, zerar
// aqui faria cada boot rodar uma rotação: um ciclo de crash queimaria as três
// gerações em minutos, exatamente quando elas importam.
let _ultimoBackupGrupos = await stat('./data/grupos.json.bak1')
    .then((s) => s.mtimeMs)
    .catch(() => 0);

const salvarGrupos = async () => {
    const agora = Date.now();
    if (agora - _ultimoBackupGrupos >= BACKUP_GRUPOS_INTERVALO_MS) {
        // Marca ANTES de copiar: se a rotação falhar no meio, a próxima
        // gravação não tenta de novo em cima do estado meio rodado.
        _ultimoBackupGrupos = agora;
        await copyFile('./data/grupos.json.bak2', './data/grupos.json.bak3').catch(() => {});
        await copyFile('./data/grupos.json.bak1', './data/grupos.json.bak2').catch(() => {});
        await copyFile('./data/grupos.json', './data/grupos.json.bak1').catch(() => {});
    }
    await dbGrupos.write();
};


const defaultHorariosData = { horarios: [] };
const dbHorarios = await JSONFilePreset('./data/horarios.json', defaultHorariosData);

const defaultJogosHojeData = { jogos: [] };
const dbJogosHoje = await JSONFilePreset('./data/hoje.json', defaultJogosHojeData);

const defaultGruposIlimitados = { grupos: [] };
const dbGruposIlimitados = await JSONFilePreset('./data/grupos_ilimitados.json', defaultGruposIlimitados);

// Grupo `suspenso` (envio falhando, bot fora do grupo) não recebe nada. A flag
// se auto-limpa quando chega mensagem do grupo ou quando um envio dá certo.
const grupoBloqueado = (groupId) => !!dbGrupos.data.grupos?.[groupId]?.suspenso;

// Banco do pênalti (interação social) — separado de palpites.json de propósito:
// palpites.json é reescrito inteiro a cada !placar e a cada resolução de jogo;
// misturar placar de brincadeira ali só aumenta a chance de perder rodada num
// write concorrente.
const defaultPenaltisData = { jogadores: {}, duelos: {} };
const dbPenaltis = await JSONFilePreset('./data/penaltis.json', defaultPenaltisData);
// `duelos` nasceu depois de `jogadores`: banco já em uso no servidor não tem o
// campo, e sem esta linha o primeiro cooldown de dupla estouraria em undefined.
if (!dbPenaltis.data.duelos) {
    dbPenaltis.data.duelos = {};
    await dbPenaltis.write();
}

// Memória de quiz e forca: o que já caiu em CADA grupo, para não cair de novo.
// A lógica e o porquê estão na seção "MEMÓRIA DE JOGOS", junto do quiz.
// Banco próprio, e não um campo em penaltis.json: aquele arquivo é reescrito a
// cada letra acertada na forca, e é o que guarda o XP de todo mundo — não vale
// aumentar a superfície de um write concorrente por causa de histórico.
const dbJogosMemoria = await JSONFilePreset('./data/jogos_memoria.json', {
    quiz: {}, forca: {}, temaQuiz: {}, categoriaForca: {},
});

const defaultPalpitesData = { palpites: {}, ranking: {}, rankingCopa: {} };
const dbPalpites = await JSONFilePreset('./data/palpites.json', defaultPalpitesData);
// Garante a estrutura mesmo em bancos antigos (criados antes do ranking da Copa)
if (!dbPalpites.data.rankingCopa) {
    dbPalpites.data.rankingCopa = {};
    await dbPalpites.write();
}

// ============================================================================
// RODADAS DA COPA
// Cada dia com pelo menos um jogo da Copa = uma rodada (dias sem jogo não contam).
// Banco exclusivo: numera as rodadas e acumula estatísticas por rodada.
// 5 min após o fim do último jogo do dia, dispara a estatística para os grupos.
// ============================================================================
const defaultRodadasData = { rodadaAtual: 0, dataRodadaAtual: null, rodadas: {} };
const dbRodadas = await JSONFilePreset('./data/rodadas.json', defaultRodadasData);

export { defaultGrupos, dbGrupos, dbSockets, BACKUP_GRUPOS_INTERVALO_MS, _ultimoBackupGrupos, salvarGrupos, defaultHorariosData, dbHorarios, defaultJogosHojeData, dbJogosHoje, defaultGruposIlimitados, dbGruposIlimitados, grupoBloqueado, defaultPenaltisData, dbPenaltis, dbJogosMemoria, defaultPalpitesData, dbPalpites, defaultRodadasData, dbRodadas };
