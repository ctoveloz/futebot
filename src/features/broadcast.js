// Ritmo do broadcast. Os números são calibrados para parecer uma pessoa
// repassando um aviso grupo a grupo, não uma ferramenta de disparo:
//   • pausa base 1–3 min (média ~2), com distribuição concentrada no meio;
//   • a cada 8–12 envios, uma "pausa de café" de 5–10 min;
//   • cada número começa em momento diferente (os 3 recebem o comando no
//     mesmo segundo pelo "only me" — começar juntos é assinatura de automação);
//   • ordem dos grupos embaralhada a cada broadcast.
const _TODOS_RITMO = {
    pausaMinMs: 60000, pausaMaxMs: 180000,
    cafeCadaMin: 8, cafeCadaMax: 12, cafeMinMs: 300000, cafeMaxMs: 600000,
    escalonamentoPorSocketMs: [40000, 90000],   // atraso × (socketId − 1)
    backoffRateLimitMs: [600000, 900000],       // 10–15 min ao ser limitado
    maxRateLimits: 3,                           // depois disso, aborta
    relatarACada: 10,                           // progresso ao admin
};
const _entre = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
// Concentrado no meio do intervalo (soma de dois uniformes) — humano não
// sorteia uniforme.
const _entreHumano = (min, max) => min + Math.floor((Math.random() + Math.random()) / 2 * (max - min + 1));
const _embaralhar = (arr) => {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
};
const _min = (ms) => (ms / 60000).toFixed(1);

const _todosClaims = new Map(); // `${assinatura}::${groupId}` -> timestamp da reivindicação
const _TODOS_CLAIM_TTL = 6 * 60 * 60 * 1000; // 6h: cobre a duração total de um broadcast

// Assinatura do conteúdo do broadcast (texto + amostra da mídia). Mesmo conteúdo
// disparado nos 3 sockets gera a mesma assinatura → dedup entre eles.
const _assinaturaTodos = (texto, mediaBuffer, tipo = 'media') => {
    const media = mediaBuffer
        ? `${tipo}${mediaBuffer.length}:${mediaBuffer.slice(0, 64).toString('hex')}`
        : 'nomedia';
    return `${texto || ''}::${media}`;
};

// Reivindica (conteúdo, grupo). Retorna true se ESTE socket deve enviar; false se
// outro socket já reivindicou. Síncrono (get+set sem await no meio) ⇒ atômico
// entre os loops concorrentes dos 3 sockets (Node é single-thread no event loop).
const _reivindicarTodos = (assinatura, groupId) => {
    const key = `${assinatura}::${groupId}`;
    const now = Date.now();
    const prev = _todosClaims.get(key);
    if (prev && now - prev < _TODOS_CLAIM_TTL) return false; // já reivindicado
    _todosClaims.set(key, now);
    // Limpeza preguiçosa de reivindicações vencidas (evita crescimento indefinido)
    if (_todosClaims.size > 5000) {
        for (const [k, t] of _todosClaims) {
            if (now - t > _TODOS_CLAIM_TTL) _todosClaims.delete(k);
        }
    }
    return true;
};

export { _TODOS_RITMO, _entre, _entreHumano, _embaralhar, _min, _todosClaims, _TODOS_CLAIM_TTL, _assinaturaTodos, _reivindicarTodos };
