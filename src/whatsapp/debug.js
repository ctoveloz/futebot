// ============================================================================
// debug.js — rastreamento por etapa da camada Zapo
// ----------------------------------------------------------------------------
// Desligado por padrão. Liga com:
//
//   ZAPO_DEBUG=1            → rastro das nossas etapas (conexão, mensagem, envio)
//   ZAPO_DEBUG=1 ZAPO_LIB_LOG=debug  → + o log interno da lib (protocolo, Signal)
//
// Níveis de ZAPO_LIB_LOG: trace | debug | info | warn | error
// `trace` mostra cada stanza no fio — útil para "a mensagem chegou no socket?",
// caro demais para deixar ligado.
// ============================================================================

export const DEBUG = process.env.ZAPO_DEBUG === '1' || process.env.ZAPO_DEBUG === 'true';
export const LIB_LOG = process.env.ZAPO_LIB_LOG || null;

const t0 = Date.now();
const rel = () => `+${((Date.now() - t0) / 1000).toFixed(2).padStart(7, ' ')}s`;

// Encurta valores para o log não virar um despejo de proto.
function resumir(v, max = 120) {
    if (v === null || v === undefined) return String(v);
    if (typeof v === 'string') return v.length > max ? v.slice(0, max) + `…(${v.length})` : v;
    if (v instanceof Uint8Array) return `<bytes ${v.length}>`;
    if (Array.isArray(v)) return `[${v.length}]`;
    if (typeof v === 'object') {
        try {
            const s = JSON.stringify(v, (_k, x) =>
                x instanceof Uint8Array ? `<bytes ${x.length}>` : x);
            return s.length > max ? s.slice(0, max) + `…` : s;
        } catch { return '<obj>'; }
    }
    return String(v);
}

/**
 * dbg('conexao', 'abrindo socket', { socketId: 2 })
 *   → [zapo +  1.24s] conexao      abrindo socket  socketId=2
 */
export function dbg(escopo, mensagem, dados = null) {
    if (!DEBUG) return;
    let linha = `[zapo ${rel()}] ${String(escopo).padEnd(12)} ${mensagem}`;
    if (dados && typeof dados === 'object') {
        const partes = Object.entries(dados).map(([k, v]) => `${k}=${resumir(v)}`);
        if (partes.length) linha += '  ' + partes.join(' ');
    }
    console.log(linha);
}

/** Marca início de etapa e devolve uma função que registra a duração. */
export function etapa(escopo, nome, dados = null) {
    if (!DEBUG) return () => {};
    const inicio = Date.now();
    dbg(escopo, `▶ ${nome}`, dados);
    return (extra = null) => dbg(escopo, `◀ ${nome}`, { ms: Date.now() - inicio, ...(extra || {}) });
}

/** Logger para o WaClient: silencioso salvo se ZAPO_LIB_LOG estiver setado. */
export async function loggerDaLib() {
    const { createNoopLogger, ConsoleLogger } = await import('zapo-js');
    if (!LIB_LOG) return createNoopLogger();
    console.log(`[zapo] log interno da lib LIGADO em nível "${LIB_LOG}"`);
    return new ConsoleLogger(LIB_LOG);
}
