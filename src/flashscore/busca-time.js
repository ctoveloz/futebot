import { unlink } from 'fs/promises';
import { COMMANDS } from '../bot/comandos.js';
import { traduzirPais, traduzirTime } from '../dados/futebol.js';

// ============================================================================
// SISTEMA !INFO - BUSCA DE TIMES NO FLASHSCORE
// ============================================================================

const infoStates = new Map(); // key: `${groupId}_${userId}`, value: { resultados, timestamp }

const clearBrowserLock = async (userDataDir) => {
    try { await unlink(`${userDataDir}/SingletonLock`); } catch {}
};

// O !info não abre navegador: usa a API de busca do FlashScore e os feeds que
// já vêm embutidos no HTML da página do time (cjs.initialFeeds["summary-results"]
// e ["summary-fixtures"]). Duas requisições HTTP, ~2s no total.
const FS_UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' };

// "Flamengo RJ (Bra)" → "Flamengo RJ" (sufixo de país em torneios internacionais)
const limparNomeFS = (n = '') => n.replace(/\s\([A-Z][a-z]{2}\)$/, '');

// Feed FlashScore: registros separados por "¬~", campos "CHAVE÷valor" separados por "¬".
// ZA = cabeçalho do campeonato; AA = jogo (AD timestamp, AE/AF times, AG/AH placar, PX id do mandante).
const parseFeedFS = (feed) => {
    let liga = { liga: '', pais: '' };
    const jogos = [];
    for (const reg of feed.split('¬~')) {
        const f = {};
        for (const par of reg.split('¬')) {
            const i = par.indexOf('÷');
            if (i > 0) f[par.slice(0, i)] = par.slice(i + 1);
        }
        if (f.ZA) liga = { liga: f.ZA.split(': ').slice(1).join(': ') || f.ZK || '', pais: f.ZY || '' };
        else if (f.AA) jogos.push({ ...liga, ts: Number(f.AD), casa: limparNomeFS(f.AE), fora: limparNomeFS(f.AF), golsCasa: f.AG, golsFora: f.AH, idCasa: f.PX });
    }
    return jogos;
};

const feedDoHtmlFS = (html, nome) => {
    const i = html.indexOf(`cjs.initialFeeds["${nome}"]`);
    if (i < 0) return '';
    const a = html.indexOf('`', i) + 1;
    return html.slice(a, html.indexOf('`', a));
};

// Horário sempre no fuso de Brasília (o servidor roda nos EUA): "08/10 - 19:30"
const dataBrFS = (ts) => new Date(ts * 1000).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
}).replace(',', ' -');

const buscarTimeInfo = async (client, message) => {
    const nomeTime = message.body.slice(COMMANDS.INFO.length).trim();
    if (!nomeTime) {
        await client.reply(message.from, '❌ Informe o nome do time.\nExemplo: *!info flamengo*', message.id.toString());
        return;
    }

    try {
        await client.react(message.id.toString(), '🔍');
        console.log(`🔍 [!info] Buscando: "${nomeTime}"`);

        // type-ids=2 → só times; sport-ids=1 → só futebol
        const url = `https://s.livesport.services/api/v2/search/?q=${encodeURIComponent(nomeTime)}&lang-id=1&type-ids=2&sport-ids=1&project-id=2&project-type-id=1`;
        const resp = await fetch(url, { headers: FS_UA, signal: AbortSignal.timeout(10000) });
        if (!resp.ok) throw new Error(`busca HTTP ${resp.status}`);
        const resultados = (await resp.json()).slice(0, 5).map(t => ({
            id: t.id,
            nome: t.name,
            pais: t.defaultCountry?.name || '',
            href: `/team/${t.url}/${t.id}/`
        }));
        console.log(`🔍 [!info] ${resultados.length} resultado(s)`);

        if (resultados.length === 0) {
            await client.reply(message.from, `❌ Nenhum resultado encontrado para *${nomeTime}*.`, message.id.toString());
            return;
        }

        let msg = `🔍 *Resultados para "${nomeTime}":*\n\n`;
        resultados.forEach((r, i) => {
            msg += `*${i + 1}* - ${r.nome}`;
            if (r.pais) msg += ` _(${traduzirPais(r.pais)})_`;
            msg += `\n`;
        });
        msg += `\n_Responda essa mensagem com o número da opção desejada_`;

        await client.reply(message.from, msg, message.id.toString());

        // Salva o estado para este usuário neste grupo; expira em 5 minutos
        const stateKey = `${message.from}_${message.author}`;
        infoStates.set(stateKey, { resultados, timestamp: Date.now() });
        setTimeout(() => infoStates.delete(stateKey), 5 * 60 * 1000);
    } catch (error) {
        console.error('❌ Erro ao buscar time:', error.message);
        await client.reply(message.from, '❌ Erro ao pesquisar. Tente novamente.', message.id.toString());
    }
};

const processarSelecaoInfo = async (client, message) => {
    const stateKey = `${message.from}_${message.author}`;
    const state = infoStates.get(stateKey);

    if (!state) return false;

    // Verifica se está respondendo à lista de times
    if (!message.quotedMsg || !message.quotedMsg.body?.includes('Responda essa mensagem com o número da opção desejada')) {
        return false;
    }

    const numero = parseInt(message.body.trim(), 10);
    if (isNaN(numero) || numero < 1 || numero > state.resultados.length) {
        await client.reply(message.from, `❌ Número inválido. Escolha entre *1* e *${state.resultados.length}*.`, message.id.toString());
        return true;
    }

    const selecionado = state.resultados[numero - 1];
    infoStates.delete(stateKey);

    try {
        await client.react(message.id.toString(), '⏳');

        const teamUrl = `https://www.flashscore.com${selecionado.href}`;
        console.log(`🔍 [!info] Abrindo página do time: ${teamUrl}`);
        const resp = await fetch(teamUrl, { headers: FS_UA, signal: AbortSignal.timeout(15000) });
        if (!resp.ok) throw new Error(`página do time HTTP ${resp.status}`);
        const html = await resp.text();

        // Resultados vêm do mais recente pro mais antigo; próximos jogos em ordem de data
        const ultimos = parseFeedFS(feedDoHtmlFS(html, 'summary-results')).filter(j => j.golsCasa !== undefined).slice(0, 3);
        const proximos = parseFeedFS(feedDoHtmlFS(html, 'summary-fixtures')).slice(0, 3);
        console.log(`🔍 [!info] Extraído: ${ultimos.length} resultados, ${proximos.length} próximas`);

        // Formato "app de placar": cada jogo do ponto de vista do time escolhido —
        // linha 1 = resultado/placar/adversário + 🏠 casa / ✈️ fora; linha 2 =
        // data e campeonato em itálico. Tabela de verdade (richResponseMessage)
        // não é renderizada pelo WhatsApp quando não vem da Meta AI.
        const ligaCurta = (l) => (l || '').split(' - ')[0]; // "Copa Sudamericana - Play Offs" → "Copa Sudamericana"
        const diaSemana = (ts) => {
            const d = new Date(ts * 1000).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'short' }).replace('.', '');
            return d.charAt(0).toUpperCase() + d.slice(1);
        };

        let msg = `⚽ *${selecionado.nome}*`;
        if (selecionado.pais) msg += ` · _${traduzirPais(selecionado.pais)}_`;
        msg += `\n\n`;

        if (ultimos.length > 0) {
            msg += `*ÚLTIMOS RESULTADOS*\n`;
            ultimos.forEach(j => {
                const mandante = j.idCasa === selecionado.id;
                const pro = Number(mandante ? j.golsCasa : j.golsFora);
                const contra = Number(mandante ? j.golsFora : j.golsCasa);
                const indicador = pro > contra ? '✅' : pro < contra ? '❌' : '🟡';
                const adversario = traduzirTime(mandante ? j.fora : j.casa);
                msg += `${indicador} *${pro} x ${contra}* ${adversario} ${mandante ? '🏠' : '✈️'}\n`;
                msg += `_${dataBrFS(j.ts).split(' - ')[0]} · ${ligaCurta(j.liga)}_\n`;
            });
            msg += `\n`;
        }

        if (proximos.length === 0) {
            msg += `_Nenhuma partida agendada._\n`;
        } else {
            msg += `*PRÓXIMOS JOGOS*\n`;
            proximos.forEach(j => {
                const mandante = j.idCasa === selecionado.id;
                const adversario = traduzirTime(mandante ? j.fora : j.casa);
                msg += `${mandante ? '🏠' : '✈️'} ${adversario}\n`;
                msg += `_${diaSemana(j.ts)} ${dataBrFS(j.ts).replace(' - ', ' ')} · ${ligaCurta(j.liga)}_\n`;
            });
        }

        msg += `\n_🏠 casa · ✈️ fora · horário de Brasília_`;

        await client.reply(message.from, msg, message.id.toString());
    } catch (error) {
        console.error('❌ Erro ao buscar info do time:', error.message);
        await client.reply(message.from, '❌ Erro ao buscar informações. Tente novamente.', message.id.toString());
    }

    return true;
};

export { infoStates, clearBrowserLock, FS_UA, limparNomeFS, parseFeedFS, feedDoHtmlFS, dataBrFS, buscarTimeInfo, processarSelecaoInfo };
