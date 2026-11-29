import { dbJogosHoje } from '../core/db.js';

// ============================================================================
// CACHE DE JOGOS DE HOJE (evita releitura constante do disco)
// ============================================================================
let _jogosHojeCache = null;
let _jogosHojeCacheTimestamp = 0;
const JOGOS_CACHE_TTL_MS = 60000; // 1 minuto

const getJogosHoje = async () => {
    const now = Date.now();
    if (_jogosHojeCache && _jogosHojeCache.length > 0 && (now - _jogosHojeCacheTimestamp) < JOGOS_CACHE_TTL_MS) {
        return _jogosHojeCache;
    }
    await dbJogosHoje.read();
    const jogos = dbJogosHoje.data.jogos ? [...dbJogosHoje.data.jogos] : [];

    // Só sobrescreve o cache se a leitura retornou dados válidos.
    // Evita armazenar lista vazia causada por leitura durante escrita do scraper.
    if (jogos.length > 0) {
        _jogosHojeCache = jogos;
        _jogosHojeCacheTimestamp = now;
    } else if (!_jogosHojeCache) {
        _jogosHojeCache = [];
        _jogosHojeCacheTimestamp = now;
    }
    // Se jogos.length === 0 mas já havia cache, mantém o cache anterior

    return _jogosHojeCache;
};

const invalidarCacheJogos = () => {
    _jogosHojeCache = null;
    _jogosHojeCacheTimestamp = 0;
};

// Armazena os campeonatos pinned extraídos do FlashScore
const campeonatosPinned = [];

export { _jogosHojeCache, _jogosHojeCacheTimestamp, JOGOS_CACHE_TTL_MS, getJogosHoje, invalidarCacheJogos, campeonatosPinned };
