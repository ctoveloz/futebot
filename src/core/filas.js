import { start } from '../bot/mensagens.js';
import { getRandomDelay } from './util.js';

// Fila de comandos por grupo para processar sequencialmente
const commandQueues = new Map();
const MAX_PARALLEL_GROUP_COMMANDS = 6;
let activeGroupCommandWorkers = 0;
const groupCommandWaiters = [];

const acquireGroupCommandSlot = () => new Promise(resolve => {
    if (activeGroupCommandWorkers < MAX_PARALLEL_GROUP_COMMANDS) {
        activeGroupCommandWorkers++;
        resolve();
        return;
    }

    groupCommandWaiters.push(resolve);
});

const releaseGroupCommandSlot = () => {
    if (groupCommandWaiters.length > 0) {
        const next = groupCommandWaiters.shift();
        next();
        return;
    }

    activeGroupCommandWorkers = Math.max(0, activeGroupCommandWorkers - 1);
};

// Ponteiro global de escalonamento entre grupos: garante que respostas
// para grupos diferentes nunca saiam no mesmo instante.
let _nextGlobalSlot = Date.now();

const claimGlobalSlot = () => {
    const now = Date.now();
    const start = Math.max(now, _nextGlobalSlot);
    const gap = 1200 + Math.floor((Math.random() + Math.random()) / 2 * 1800); // 1.2s–3s, concentrado no meio
    _nextGlobalSlot = start + gap;
    const waitMs = start - now;
    return waitMs > 0 ? new Promise(r => setTimeout(r, waitMs)) : Promise.resolve();
};

const processCommandQueue = async (groupId) => {
    const queue = commandQueues.get(groupId);
    if (!queue || queue.processing) return;
    queue.processing = true;

    while (queue.tasks.length > 0) {
        const task = queue.tasks.shift();
        try {
            await acquireGroupCommandSlot();
            await new Promise(resolve => setTimeout(resolve, getRandomDelay()));
            await task();
        } catch (err) {
            console.error(`Erro ao processar comando na fila do grupo ${groupId}:`, err.message);
        } finally {
            releaseGroupCommandSlot();
        }
    }

    queue.processing = false;
    if (queue.tasks.length === 0) {
        commandQueues.delete(groupId);
    }
};

const enqueueCommand = (groupId, task) => {
    if (!commandQueues.has(groupId)) {
        commandQueues.set(groupId, { tasks: [], processing: false });
    }
    commandQueues.get(groupId).tasks.push(task);
    processCommandQueue(groupId);
};

// ============================================================================
// FILA DE CONVERSAS (uma conversa por vez) — usada APENAS pelo Sock3
// ----------------------------------------------------------------------------
// CONCEITO
// Os demais sockets intercalam conversas: se chegam comandos dos grupos A e B ao
// mesmo tempo, as respostas saem alternadas (A1, B1, A2, B2...) — só espaçadas
// pelo claimGlobalSlot. Isso deixa o número "falando" em vários chats no mesmo
// segundo, padrão que destoa de um humano.
//
// Esta fila serializa por CONVERSA, não por mensagem: enquanto o bot está
// atendendo a conversa A, nada é enviado para a conversa B. Só depois que A
// termina (última mensagem enviada + janela de espera sem novas mensagens para
// A) é que a vez passa para B.
//
//   chegam:  A1  B1  A2  B2
//   saem:    A1  A2  ──(A terminou)──  B1  B2
//
// Regras:
//  • FIFO por conversa — quem pediu a vez primeiro é atendido primeiro.
//  • Enquanto uma conversa detém a vez, novas mensagens PARA ELA entram no mesmo
//    bloco (respostas em várias partes, ex.: !info, saem coladas, sem furar fila).
//  • SETTLE_MS: após esvaziar o bloco, segura a vez por mais um instante à espera
//    de continuação da mesma conversa. Evita cortar uma resposta em duas ao meio.
//  • MAX_BLOCO_MS: teto de posse da vez. Impede que uma conversa muito falante
//    (ou um loop de broadcast) deixe as outras esperando indefinidamente.
//  • TAREFA_TIMEOUT_MS: um envio travado nunca congela a fila inteira — estoura o
//    timeout, loga e a fila segue.
// ============================================================================
const criarFilaConversas = (nome, {
    settleMs = 1000,
    maxBlocoMs = 60000,
    tarefaTimeoutMs = 90000,
} = {}) => {
    const blocos = new Map();   // chatId -> { tarefas: [], ativo: bool }
    const ordem = [];           // chatIds aguardando a vez, em ordem de chegada
    let conversaAtual = null;   // chatId que detém a vez agora
    let rodando = false;

    const proximaConversa = () => {
        while (ordem.length > 0) {
            const chatId = ordem.shift();
            if (blocos.has(chatId)) return chatId;
        }
        // Rede de segurança: bloco criado exatamente na troca de vez pode não ter
        // entrado em `ordem`. Sem isto, suas tarefas ficariam órfãs na fila.
        return blocos.size > 0 ? blocos.keys().next().value : null;
    };

    const atenderConversa = async (chatId) => {
        const bloco = blocos.get(chatId);
        const inicio = Date.now();

        while (bloco.tarefas.length > 0) {
            const { fn, resolve, reject } = bloco.tarefas.shift();
            try {
                const resultado = await Promise.race([
                    fn(),
                    new Promise((_, rej) => setTimeout(
                        () => rej(new Error(`[${nome}] timeout de ${tarefaTimeoutMs}ms na conversa ${chatId}`)),
                        tarefaTimeoutMs
                    )),
                ]);
                resolve(resultado);
            } catch (err) {
                reject(err);
            }

            // Estourou o teto de posse: devolve a vez, o resto do bloco continua
            // depois (o chatId volta para o fim da fila, sem perder as tarefas).
            if (bloco.tarefas.length > 0 && Date.now() - inicio > maxBlocoMs) {
                console.log(`⏱️ [${nome}] Conversa ${chatId} atingiu ${maxBlocoMs}ms — cedendo a vez (${bloco.tarefas.length} pendente(s))`);
                ordem.push(chatId);
                return;
            }

            // Bloco esvaziou: segura a vez por SETTLE_MS esperando continuação
            // da MESMA conversa antes de liberar para a próxima.
            if (bloco.tarefas.length === 0 && settleMs > 0) {
                await new Promise(r => setTimeout(r, settleMs));
            }
        }

        blocos.delete(chatId);
    };

    const bombear = async () => {
        if (rodando) return;
        rodando = true;
        try {
            let chatId;
            while ((chatId = proximaConversa()) !== null) {
                conversaAtual = chatId;
                try {
                    await atenderConversa(chatId);
                } catch (err) {
                    console.error(`❌ [${nome}] Erro inesperado na conversa ${chatId}: ${err.message}`);
                    blocos.delete(chatId);
                }
            }
        } finally {
            conversaAtual = null;
            rodando = false;
        }
    };

    return {
        // Enfileira um envio para `chatId`. Resolve com o retorno de `fn` — do
        // ponto de vista de quem chama é indistinguível de um await direto.
        enfileirar(chatId, fn) {
            const key = chatId || 'sem-chat';
            return new Promise((resolve, reject) => {
                if (!blocos.has(key)) {
                    blocos.set(key, { tarefas: [] });
                    // Só entra na fila de espera se não for a conversa da vez —
                    // caso contrário a tarefa entra no bloco que já está aberto.
                    if (key !== conversaAtual) ordem.push(key);
                }
                blocos.get(key).tarefas.push({ fn, resolve, reject });
                bombear();
            });
        },
        estado() {
            return { conversaAtual, aguardando: ordem.length, blocos: blocos.size };
        },
    };
};

// Uma instância por socket listado em data/sockets.json → `fila`.
// Os demais continuam com o comportamento antigo (intercalam conversas,
// espaçadas apenas pelo claimGlobalSlot).
const _filasConversas = {};
const obterFilaConversas = (socketId) => (_filasConversas[socketId] ||= criarFilaConversas(`Sock${socketId}/fila`, {
    settleMs: 1200,
    maxBlocoMs: 60000,
    tarefaTimeoutMs: 90000,
}));

// ============================================================================
// MUTEX GLOBAL PARA PALPITES (evita race condition entre grupos simultâneos)
// ============================================================================
let _palpitesMutexChain = Promise.resolve();

const withPalpitesMutex = (fn) => {
    const result = _palpitesMutexChain.then(() => fn());
    _palpitesMutexChain = result.then(() => {}, () => {});
    return result;
};

export { commandQueues, MAX_PARALLEL_GROUP_COMMANDS, activeGroupCommandWorkers, groupCommandWaiters, acquireGroupCommandSlot, releaseGroupCommandSlot, _nextGlobalSlot, claimGlobalSlot, processCommandQueue, enqueueCommand, criarFilaConversas, _filasConversas, obterFilaConversas, _palpitesMutexChain, withPalpitesMutex };
