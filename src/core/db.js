// ============================================================================
// BANCO DE DADOS — SQLite nativo do Node (node:sqlite), arquivo data/futebot.db
// ----------------------------------------------------------------------------
// Cada "banco" do bot (grupos, palpites, rodadas…) é um documento JSON numa
// linha da tabela `documentos`. O resto do código continua usando a mesma
// interface de sempre:
//
//     db.data           objeto em memória, alterado direto pelo código
//     await db.write()  grava db.data no SQLite
//     await db.read()   recarrega db.data do SQLite
//
// Por que documento e não tabelas normalizadas: todo o bot já trabalha com
// esses objetos em memória; trocar a persistência sem reescrever centenas de
// acessos é a mudança de menor risco. O ganho vem do SQLite: um arquivo só,
// gravação atômica (transação) e backup consistente com VACUUM INTO.
//
// Migração: na primeira vez que um banco é aberto, se existir o JSON antigo
// (data/grupos.json, data/palpites.json…), o conteúdo é importado e o arquivo
// vira .json.migrado — nada é apagado.
// ============================================================================
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, renameSync, statSync, mkdirSync } from 'node:fs';

const ARQUIVO = './data/futebot.db';
const sqlite = new DatabaseSync(ARQUIVO);
sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS documentos (
        nome          TEXT PRIMARY KEY,
        dados         TEXT NOT NULL,
        atualizado_em INTEGER NOT NULL
    );
`);
const sqlLer = sqlite.prepare('SELECT dados FROM documentos WHERE nome = ?');
const sqlGravar = sqlite.prepare(`
    INSERT INTO documentos (nome, dados, atualizado_em) VALUES (?, ?, ?)
    ON CONFLICT(nome) DO UPDATE SET dados = excluded.dados, atualizado_em = excluded.atualizado_em
`);

const abrirBanco = (nome, padrao) => {
    const db = {
        data: null,
        async read() {
            const linha = sqlLer.get(nome);
            this.data = linha ? JSON.parse(linha.dados) : structuredClone(padrao);
        },
        async write() {
            sqlGravar.run(nome, JSON.stringify(this.data), Date.now());
        },
    };
    const jsonAntigo = `./data/${nome}.json`;
    if (!sqlLer.get(nome) && existsSync(jsonAntigo)) {
        sqlGravar.run(nome, JSON.stringify(JSON.parse(readFileSync(jsonAntigo, 'utf8'))), Date.now());
        renameSync(jsonAntigo, `${jsonAntigo}.migrado`);
        console.log(`📦 ${jsonAntigo} importado para o SQLite (original renomeado para .json.migrado)`);
    }
    db.read();
    return db;
};

const dbGrupos = abrirBanco('grupos', { grupos: {} });

// Quais números o bot conhece. `ids` cresce quando um número novo é pareado
// pelo painel; `fila` lista os que atendem uma conversa por vez (ver
// criarFilaConversas).
const dbSockets = abrirBanco('sockets', { ids: [1], fila: [] });

// ============================================================================
// BACKUP — cópia do banco inteiro no MÁXIMO uma vez por dia, 3 gerações
// ----------------------------------------------------------------------------
// O caso que o backup cobre: alguém (ou um bug) estragou os dados e só se
// percebe horas depois. Queda no meio da gravação não precisa de backup — a
// transação do SQLite nunca deixa o arquivo pela metade.
// Disparado por salvarGrupos (o banco mais alterado). VACUUM INTO gera uma
// cópia consistente mesmo com o bot gravando.
// ============================================================================
const BACKUP_INTERVALO_MS = 24 * 60 * 60 * 1000;
const PASTA_BACKUP = './data/backup';
const backupN = (n) => `${PASTA_BACKUP}/futebot.${n}.db`;

// Semeado pela data do backup mais recente, não por 0: com autorestart do pm2,
// zerar aqui faria cada boot girar as gerações — um ciclo de crash queimaria as
// três em minutos, exatamente quando elas importam.
let _ultimoBackup = existsSync(backupN(1)) ? statSync(backupN(1)).mtimeMs : 0;

const fazerBackup = () => {
    mkdirSync(PASTA_BACKUP, { recursive: true });
    for (const [de, para] of [[2, 3], [1, 2]]) {
        if (existsSync(backupN(de))) renameSync(backupN(de), backupN(para));
    }
    sqlite.exec(`VACUUM INTO '${backupN(1)}'`);
};

const salvarGrupos = async () => {
    const agora = Date.now();
    if (agora - _ultimoBackup >= BACKUP_INTERVALO_MS) {
        // Marca ANTES: se o backup falhar, a próxima gravação não tenta de novo
        // em cima do estado meio girado.
        _ultimoBackup = agora;
        try { fazerBackup(); } catch (e) { console.error(`❌ Backup do banco falhou: ${e.message}`); }
    }
    await dbGrupos.write();
};

const dbHorarios = abrirBanco('horarios', { horarios: [] });
const dbJogosHoje = abrirBanco('hoje', { jogos: [] });
const dbGruposIlimitados = abrirBanco('grupos_ilimitados', { grupos: [] });

// Grupo `suspenso` (envio falhando, bot fora do grupo) não recebe nada. A flag
// se auto-limpa quando chega mensagem do grupo ou quando um envio dá certo.
const grupoBloqueado = (groupId) => !!dbGrupos.data.grupos?.[groupId]?.suspenso;

// Pênalti e XP — separado dos palpites de propósito: palpites são regravados a
// cada !placar e a cada fim de jogo.
const dbPenaltis = abrirBanco('penaltis', { jogadores: {}, duelos: {} });
dbPenaltis.data.duelos ??= {};

// Memória de quiz e forca: o que já caiu em CADA grupo, para não repetir.
// A lógica está em jogos/memoria.js.
const dbJogosMemoria = abrirBanco('jogos_memoria', { quiz: {}, forca: {}, temaQuiz: {}, categoriaForca: {} });

const dbPalpites = abrirBanco('palpites', { palpites: {}, ranking: {}, rankingCopa: {} });
dbPalpites.data.rankingCopa ??= {};

// RODADAS DA COPA — cada dia com pelo menos um jogo da Copa é uma rodada.
// 5 min após o último jogo do dia, a estatística vai para os grupos.
const dbRodadas = abrirBanco('rodadas', { rodadaAtual: 0, dataRodadaAtual: null, rodadas: {} });

export {
    dbGrupos, dbSockets, salvarGrupos, dbHorarios, dbJogosHoje, dbGruposIlimitados,
    grupoBloqueado, dbPenaltis, dbJogosMemoria, dbPalpites, dbRodadas,
};
