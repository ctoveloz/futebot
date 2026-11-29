import { addAlert } from '../dashboard/estado.js';
import { anonymizeProxy, closeAnonymizedProxy } from 'proxy-chain';
import puppeteer from 'puppeteer';
import { dbGrupos, dbJogosHoje, grupoBloqueado } from '../core/db.js';
import { SUPER_ADMIN } from '../core/identidade.js';
import { delay, jitterEntreGrupos } from '../core/util.js';
import { bandeiraDoCodigo, traduzirTime } from '../dados/futebol.js';
import { COPA_CONFIG, jogoEhCopa } from '../features/copa.js';
import { grupoSegueCampeonato, grupoSegueTimes } from '../features/seguir.js';
import { clearBrowserLock } from './busca-time.js';
import { invalidarCacheJogos } from './estado.js';
import { traduzirComGemini } from '../servicos/gemini.js';
import { getClientForGroup, getRawSendForGroup, suspenderSeSemAcesso } from '../whatsapp/sockets.js';

/**
 * Função para listar partidas de "Hoje" que ainda vão começar.
 * DESABILITADA: Precisa ser adaptada para FlashScore
 * TODO: Reimplementar usando seletores do FlashScore
 */
async function listarProximosJogosHoje(page) {
    try {
        // Verifica se está no FlashScore antes de executar
        if (!page.url().includes('flashscore.com')) {
            console.log('⚠️ Não está no FlashScore, pulando listagem de jogos de hoje');
            return;
        }

        console.log('🔍 Iniciando busca por jogos de CAMPEONATOS PINADOS de hoje...');

        // Extrai jogos apenas de campeonatos pinados
        const jogosHoje = await page.evaluate(() => {
            const results = [];

            // Busca todos os headers de ligas que estão pinados
            const ligasPinadas = document.querySelectorAll('.headerLeague[data-pinned="true"]');

            console.log(`📌 Encontradas ${ligasPinadas.length} ligas pinadas`);

            ligasPinadas.forEach((headerLiga) => {
                // Extrai informações da liga
                const nomeCampeonatoEl = headerLiga.querySelector('.headerLeague__title-text');
                const paisEl = headerLiga.querySelector('.headerLeague__category-text');

                const campeonato = nomeCampeonatoEl ? nomeCampeonatoEl.textContent.trim() : '';
                const pais = paisEl ? paisEl.textContent.trim() : '';

                console.log(`\n📋 Processando liga: ${pais} - ${campeonato}`);

                // Busca o wrapper que contém essa liga
                const wrapper = headerLiga.closest('.headerLeague__wrapper');
                if (!wrapper) {
                    console.log('⚠️ Wrapper não encontrado para esta liga');
                    return;
                }

                // Busca todos os jogos dentro desse wrapper (até encontrar o próximo wrapper)
                let nextElement = wrapper.nextElementSibling;

                // Itera pelos próximos elementos até encontrar outro headerLeague__wrapper ou fim
                while (nextElement && !nextElement.classList.contains('headerLeague__wrapper')) {
                    // Verifica se é um jogo
                    if (nextElement.classList.contains('event__match') && nextElement.hasAttribute('data-event-row')) {
                        try {
                            // Extrai URL do jogo
                            const linkEl = nextElement.querySelector('a.eventRowLink');
                            const url = linkEl ? linkEl.getAttribute('href') : '';

                            // Extrai horário
                            const horarioEl = nextElement.querySelector('.event__time');
                            const horario = horarioEl ? horarioEl.textContent.trim() : '';

                            // Extrai times (casa e visitante) (usando classe sem hash dinâmico)
                            const timeEls = nextElement.querySelectorAll('[class*="wcl-name"]');
                            const timeCasa = timeEls[0] ? timeEls[0].textContent.trim() : '';
                            const timeVisitante = timeEls[1] ? timeEls[1].textContent.trim() : '';

                            if (timeCasa && timeVisitante && horario && url) {
                                const jogoData = {
                                    campeonato: campeonato,
                                    pais: pais,
                                    timeCasa: timeCasa,
                                    timeVisitante: timeVisitante,
                                    horario: horario,
                                    url: url.startsWith('http') ? url : `https://www.flashscore.com${url}`
                                };

                                console.log(`  ⚽ ${horario} - ${timeCasa} x ${timeVisitante}`);
                                results.push(jogoData);
                            }
                        } catch (error) {
                            console.log('Erro ao processar jogo:', error);
                        }
                    }

                    nextElement = nextElement.nextElementSibling;
                }
            });

            return { results: results };
        });

        if (!jogosHoje || !jogosHoje.results) {
            console.log('❌ Nenhum jogo encontrado ou erro na extração');
            return;
        }

        console.log(`\n✅ Total de ${jogosHoje.results.length} jogos encontrados em campeonatos pinados`);

        // Salvar os jogos no arquivo hoje.json
        const dataAtual = new Date();
        const dataAtualFormatada = `${dataAtual.getDate()}/${dataAtual.getMonth() + 1}/${dataAtual.getFullYear()}`;

        await dbJogosHoje.read();
        dbJogosHoje.data.jogos = jogosHoje.results;
        dbJogosHoje.data.data = dataAtualFormatada;
        await dbJogosHoje.write();
        invalidarCacheJogos();

        console.log(`💾 Jogos salvos em hoje.json (${jogosHoje.results.length} jogos)`);

        return;

    } catch (error) {
        console.error('❌ Função listarProximosJogosHoje desabilitada:', error);
    }
}

async function verificarJogosProximosDeIniciar() {
    console.log('Verificando jogos próximos de iniciar...');

    try {
        // Certifique-se de ter os dados mais recentes
        await dbJogosHoje.read();

        const jogos = dbJogosHoje.data.jogos;
        const dadosData = dbJogosHoje.data.data;
        
        // Verificar se os dados são do dia atual
        const dataAtual = new Date();
        const dataAtualFormatada = `${dataAtual.getDate()}/${dataAtual.getMonth() + 1}/${dataAtual.getFullYear()}`;
        
        if (dadosData !== dataAtualFormatada) {
            console.log(`⚠️ Os dados do arquivo hoje.json são do dia ${dadosData}, mas hoje é ${dataAtualFormatada}. Limpando dados antigos.`);
            
            // Limpar dados antigos
            dbJogosHoje.data.jogos = [];
            dbJogosHoje.data.data = dataAtualFormatada;
            await dbJogosHoje.write();
            invalidarCacheJogos();

            console.log('✅ Dados antigos removidos. Aguardando próxima atualização da lista de jogos.');
            return;
        }

        if (!jogos || jogos.length === 0) {
            console.log('ℹ️ Nenhum jogo encontrado para hoje.');
            return;
        }

        const agora = new Date();

        for (const jogo of jogos) {
            // Converte o horário do jogo para um objeto Date
            const [horaJogo, minutoJogo] = jogo.horario.split(':').map(Number);

            const dataJogo = new Date();
            dataJogo.setHours(horaJogo, minutoJogo, 0, 0);

            // Calcula a diferença em minutos
            const diferencaEmMinutos = Math.floor((dataJogo - agora) / (1000 * 60));

            console.log(`Jogo: ${jogo.timeCasa} x ${jogo.timeVisitante} | Tempo restante: ${diferencaEmMinutos} minutos`);

            // Se faltar entre 100 e 120 minutos para o jogo começar.
            // Janela ampla garante que jogos simultâneos (fila) e reinicializações do bot não percam o envio.
            // A guarda jogosInfoJaProcessados impede envio duplicado.
            if (diferencaEmMinutos >= 100 && diferencaEmMinutos <= 120) {
                console.log(`🚨 ALERTA: Faltam aproximadamente ${diferencaEmMinutos} minutos para o jogo ${jogo.timeCasa} x ${jogo.timeVisitante}!`);

                // Fire-and-forget: não bloqueia o verificador nem o handler de mensagens
                abrirSofaDetalhes(jogo).catch(err =>
                    console.error(`❌ Erro em abrirSofaDetalhes (${jogo.timeCasa} x ${jogo.timeVisitante}):`, err.message)
                );
            }
        }
    } catch (error) {
        console.error('Erro ao verificar jogos próximos de iniciar:', error);
    }
}

const infoJogosEnviadas = new Map();
const navegadorDetalhesAberto = { emUso: false };
// Jogos cujo scrape já foi concluído com sucesso — impede reabrir o puppeteer
const jogosInfoJaProcessados = new Set();
// Fila de jogos aguardando o browser de detalhes ficar livre
const filaDetalhesJogos = [];


// Fallback de info pré-jogo: envia apenas dados básicos do hoje.json quando o
// scraping do FlashScore falha. Garante que os grupos recebam a mensagem e
// possam dar palpite mesmo sem árbitro / odds / transmissão.
async function enviarFallbackPreJogo(jogo) {
    const jogoProcessadoId = `${jogo.timeCasa}_${jogo.timeVisitante}_${jogo.horario}`;
    const DELAY_MS = 2000;

    // Pré-jogo especial para a Copa (mesmo padrão da versão completa) — só DISPLAY.
    const ehCopaFb = jogoEhCopa(jogo.campeonato);
    const tituloFb = ehCopaFb ? '🕗 *INFO PRÉ-JOGO* _Copa 2026_' : '🕗 *INFO PRÉ-JOGO*';
    let mensagemBase = `${tituloFb}\n\n_${traduzirTime(jogo.timeCasa)} x ${traduzirTime(jogo.timeVisitante)}_\n\n`;
    mensagemBase += `*Horário:* ${jogo.horario}\n`;
    if (jogo.campeonato) mensagemBase += `*Campeonato:* _${ehCopaFb ? COPA_CONFIG.nome : jogo.campeonato}_\n`;

    const gruposParaEnviar = [];
    for (const groupId in dbGrupos.data.grupos) {
        const grupoInfo = dbGrupos.data.grupos[groupId];
        if (grupoBloqueado(groupId)) continue;
        if (!grupoSegueCampeonato(grupoInfo, jogo.campeonato, jogo.pais) &&
            !grupoSegueTimes(grupoInfo, jogo.timeCasa, jogo.timeVisitante)) continue;

        const infoId = `${jogo.timeCasa}_${jogo.timeVisitante}_${groupId}`;
        if (infoJogosEnviadas.has(infoId)) continue;

        gruposParaEnviar.push({ groupId, grupoInfo, infoId });
    }

    if (gruposParaEnviar.length === 0) {
        console.log(`⏭️ [Fallback pré-jogo] Nenhum grupo pendente para ${jogo.timeCasa} x ${jogo.timeVisitante}`);
        jogosInfoJaProcessados.add(jogoProcessadoId);
        return;
    }

    addAlert('prejogo', `${jogo.timeCasa} x ${jogo.timeVisitante} — ${gruposParaEnviar.length} grupos (fallback)`);

    let enviados = 0;
    for (const { groupId, grupoInfo, infoId } of gruposParaEnviar) {
        const mensagemFinal = mensagemBase +
            `\n🎯 Dê seu palpite para esta partida! Responda essa mensagem com seu placar.\nEx: *!placar 2x1* · *!2x1* · *.2a1*`;

        try {
            await getRawSendForGroup(groupId)(groupId, mensagemFinal);
            infoJogosEnviadas.set(infoId, {
                timeCasa: jogo.timeCasa,
                timeVisitante: jogo.timeVisitante,
                horario: jogo.horario,
                enviado: true,
                timestamp: Date.now(),
                fallback: true,
            });
            console.log(`📨 [Fallback pré-jogo] Enviado para ${grupoInfo.nome || groupId}`);
            enviados++;
        } catch (e) {
            console.error(`❌ [Fallback pré-jogo] Erro ao enviar para ${groupId}:`, e.message);
            await suspenderSeSemAcesso(groupId, e);
        }
        await new Promise(r => setTimeout(r, jitterEntreGrupos(DELAY_MS)));
    }

    jogosInfoJaProcessados.add(jogoProcessadoId);
    console.log(`✅ [Fallback pré-jogo] ${jogo.timeCasa} x ${jogo.timeVisitante} — ${enviados}/${gruposParaEnviar.length} grupos notificados`);
}

async function abrirSofaDetalhes(jogo, isTeste = false) {
    const jogoProcessadoId = `${jogo.timeCasa}_${jogo.timeVisitante}_${jogo.horario}`;

    // Guarda principal: impede reabrir o puppeteer para um jogo já processado
    if (!isTeste && jogosInfoJaProcessados.has(jogoProcessadoId)) {
        console.log(`⏭️ Info do jogo ${jogo.timeCasa} x ${jogo.timeVisitante} já foi enviada. Puppeteer não será aberto novamente.`);
        return;
    }

    console.log(`Abrindo navegador para verificar detalhes do jogo: ${jogo.timeCasa} x ${jogo.timeVisitante}`);

    // Verifica se já existe um navegador em uso — enfileira em vez de descartar
    if (navegadorDetalhesAberto.emUso) {
        const jaNaFila = filaDetalhesJogos.some(j => j.timeCasa === jogo.timeCasa && j.timeVisitante === jogo.timeVisitante);
        if (!jaNaFila) {
            console.log(`⏳ Navegador ocupado — enfileirando: ${jogo.timeCasa} x ${jogo.timeVisitante}`);
            filaDetalhesJogos.push(jogo);
        }
        return;
    }

    navegadorDetalhesAberto.emUso = true;
    let browser = null;
    let localProxyUrl = null; // proxy local (proxy-chain) a fechar no finally

    try {
        // Verifica se o jogo tem uma URL específica
        if (!jogo.url) {
            console.log('URL do jogo não disponível — enviando fallback para os grupos');
            if (!isTeste) {
                await enviarFallbackPreJogo(jogo).catch(e =>
                    console.error('❌ [Fallback pré-jogo] Erro:', e.message)
                );
            }
            await getClientForGroup(null).sendText(SUPER_ADMIN, `⚠️ Não foi possível verificar detalhes do jogo ${jogo.timeCasa} x ${jogo.timeVisitante}: URL não disponível`);
            return;
        }

        const userDataDir = './data/chrome-detalhes'; // Pasta específica para detalhes dos jogos

        // PROXY (geo): o FlashScore mostra odds e canais conforme o IP. Em servidor
        // fora do Brasil, odds são escondidas e os canais saem em inglês (Usa).
        // Por isso o navegador de DETALHES (só o INFO PRÉ-JOGO) saía por um proxy
        // BRASILEIRO — assim a página carregava odds + canais BR.
        // ⚠️ DESATIVADO por padrão.
        // Agora o INFO PRÉ-JOGO roda com o IP direto do servidor. Para religar,
        // defina FS_PROXY_ENABLED=1 + FS_PROXY / FS_PROXY_USER / FS_PROXY_PASS.
        const FS_PROXY_ENABLED = ['1', 'true', 'sim'].includes(String(process.env.FS_PROXY_ENABLED || '').toLowerCase());
        const FS_PROXY_HOSTPORT = FS_PROXY_ENABLED ? (process.env.FS_PROXY || '') : '';
        const FS_PROXY_USER = FS_PROXY_ENABLED ? (process.env.FS_PROXY_USER || '') : '';
        const FS_PROXY_PASS = FS_PROXY_ENABLED ? (process.env.FS_PROXY_PASS || '') : '';
        const launchArgs = [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-default-apps',
            '--mute-audio',
            '--no-first-run',
            '--disable-blink-features=AutomationControlled'
        ];

        // proxy-chain: cria um proxy LOCAL sem senha que repassa para o proxy BR
        // autenticado. O Chrome conecta no proxy local (sem auth), então o bug de
        // auth de proxy do Puppeteer (ERR_INVALID_AUTH_CREDENTIALS) deixa de existir.
        if (FS_PROXY_HOSTPORT && FS_PROXY_USER) {
            try {
                const upstream = `http://${encodeURIComponent(FS_PROXY_USER)}:${encodeURIComponent(FS_PROXY_PASS)}@${FS_PROXY_HOSTPORT}`;
                localProxyUrl = await anonymizeProxy(upstream);
                launchArgs.push(`--proxy-server=${localProxyUrl}`);
                console.log(`🌐 [DEBUG] Proxy BR via proxy-chain: ${FS_PROXY_HOSTPORT} → local ${localProxyUrl}`);
            } catch (e) {
                console.error(`❌ [DEBUG] Falha ao preparar proxy-chain: ${e.message} — seguindo SEM proxy`);
                localProxyUrl = null;
            }
        } else {
            console.log('🌐 [DEBUG] Proxy DESATIVADO — INFO PRÉ-JOGO usando conexão direta');
        }

        // Lança um navegador separado para não interferir com o navegador principal
        await clearBrowserLock(userDataDir);
        browser = await puppeteer.launch({
            headless: true, // headless reduz CPU drasticamente vs. modo com janela
            userDataDir,
            args: launchArgs
        });

        const page = await browser.newPage();

        // 🔎 Encaminha os console.log do CONTEXTO DO NAVEGADOR (page.evaluate) para o Node.
        // Sem isso, todos os logs [DEBUG-ARBITRO], [DEBUG-BETTING], [DEBUG-TRANSMISSAO],
        // [DEBUG-ODDS] ficam invisíveis (rodam dentro do Chrome, não no terminal/PM2).
        page.on('console', (msg) => {
            const txt = msg.text();
            if (txt.includes('[DEBUG-')) console.log(`   🌐 ${txt}`);
        });
        page.on('pageerror', (err) => console.log(`   🌐 [PAGE-ERROR] ${err.message}`));
        page.on('requestfailed', (req) => {
            const u = req.url();
            // Só loga falhas de documentos/scripts/xhr (ignora abortos intencionais de img/css/font)
            if (['document', 'script', 'xhr', 'fetch'].includes(req.resourceType())) {
                console.log(`   🌐 [REQ-FAILED] ${req.resourceType()} ${u.slice(0, 80)} — ${req.failure()?.errorText || ''}`);
            }
        });

        await page.setViewport({ width: 1366, height: 768 });

        // Define um User-Agent mais realista
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

        // Interceptação para bloquear recursos pesados (img/css/fonte) — economia de
        // CPU e de banda.
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const tipo = req.resourceType();
            if (['image', 'media', 'font', 'stylesheet'].includes(tipo)) {
                req.abort();
            } else {
                req.continue();
            }
        });

        // Acessa a página específica do jogo no FlashScore
        console.log(`🌐 [DEBUG] Acessando página: ${jogo.url}`);

        // Orçamento total de carregamento. Em produção a página do FlashScore pode
        // demorar de segundos a vários minutos para renderizar os widgets (árbitro,
        // odds, transmissão, análise). Esperamos o conteúdo aparecer até 7 minutos;
        // só depois disso desistimos e caímos no fallback (times + horário).
        const DEADLINE_MS = 7 * 60 * 1000;
        const scrapeStart = Date.now();
        const restanteMs = () => Math.max(0, DEADLINE_MS - (Date.now() - scrapeStart));
        // Espera um seletor aparecer dentro do orçamento restante (capado por maxMs).
        // Retorna o elemento, ou null se não apareceu a tempo. Nunca lança.
        const esperarSeletor = async (sel, label, maxMs) => {
            const t = Math.min(restanteMs(), maxMs);
            if (t <= 0) { console.log(`⏱️ [DEBUG] Sem orçamento restante para ${label}`); return null; }
            const el = await page.waitForSelector(sel, { timeout: t }).catch(() => null);
            console.log(el
                ? `✅ [DEBUG] ${label} apareceu (restam ~${Math.round(restanteMs() / 1000)}s do orçamento)`
                : `⚠️ [DEBUG] ${label} não apareceu em ${Math.round(t / 1000)}s`);
            return el;
        };

        // Yield antes de iniciar operação pesada — garante que mensagens pendentes do WA sejam processadas
        await new Promise(resolve => setImmediate(resolve));

        try {
            await page.goto(jogo.url, {
                waitUntil: 'domcontentloaded',
                timeout: Math.min(restanteMs(), 120000)
            });
            console.log('✅ [DEBUG] Navegação inicial concluída');
        } catch (navError) {
            // NÃO aborta: o domcontentloaded pode estourar enquanto a página ainda
            // está carregando. Seguimos e deixamos os waitForSelector (com orçamento
            // de até 7 min) cuidarem de esperar o conteúdo real aparecer.
            console.warn(`⚠️ [DEBUG] goto não completou (${navError.message}) — seguindo e aguardando o conteúdo`);
        }

        await new Promise(resolve => setImmediate(resolve));

        // Gate principal: aguarda o BLOCO DE INFORMAÇÕES da partida renderizar.
        // Usa todo o orçamento restante — é isto que tolera a página lenta de produção.
        // O bloco wcl-infoValue contém árbitro/estádio; se ele aparece, a página carregou.
        console.log('🔍 [DEBUG] Aguardando conteúdo da partida (até 7 min)...');
        const seletorEncontrado = await esperarSeletor(
            '.wcl-summaryMatchInformation_U4gpU, [class*="wcl-infoValue"]',
            'Bloco de informações da partida',
            restanteMs()
        );

        if (seletorEncontrado) {
            console.log('✅ [DEBUG] Seletores encontrados na página');
        } else {
            console.log('⚠️ [DEBUG] Continuando sem encontrar seletores principais');
            // Diagnóstico de página: muro de cookies/consentimento, Cloudflare ou idioma
            // diferente fazem TODAS as extrações falharem de uma vez. Captura o estado real.
            try {
                const estado = await page.evaluate(() => ({
                    titulo: document.title,
                    url: location.href,
                    temConsent: !!document.querySelector('#onetrust-banner-sdk, [id*="consent"], [class*="consent"]'),
                    temCloudflare: /just a moment|checking your browser|cloudflare/i.test(document.body?.innerText || ''),
                    lang: document.documentElement.lang || '?',
                    bodySnippet: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 200),
                }));
                console.log(`   🔎 [PAGE-STATE] título="${estado.titulo}" lang=${estado.lang} consent=${estado.temConsent} cloudflare=${estado.temCloudflare}`);
                console.log(`   🔎 [PAGE-STATE] url=${estado.url}`);
                console.log(`   🔎 [PAGE-STATE] body="${estado.bodySnippet}"`);
            } catch (e) {
                console.log(`   🔎 [PAGE-STATE] Falha ao inspecionar página: ${e.message}`);
            }
        }

        await new Promise(resolve => setImmediate(resolve));
        // Pequena folga para os textos do bloco de informações hidratarem
        if (seletorEncontrado) await delay(1000);

        console.log('📋 [DEBUG] Iniciando extração de árbitro...');

        // Extrai árbitro (nome + país) E estádio do bloco "Match Information".
        // Identifica cada linha pelo data-testid do ícone (à prova de idioma):
        //   wcl-icon-incidents-whistle → árbitro | wcl-icon-other-venue → estádio
        const arbitroInfo = await page.evaluate(() => {
            const resultado = { arbitro: '', arbitroPais: '', estadio: '', debug: '' };

            try {
                const section = document.querySelector('.wcl-summaryMatchInformation_U4gpU, [class*="wcl-summaryMatchInformation"]');
                if (!section) {
                    console.log('[DEBUG-ARBITRO] ⚠️ Seção "Match Information" não encontrada');
                    resultado.debug = 'Seção Match Information não encontrada';
                    return resultado;
                }

                // Os filhos alternam: label (wcl-infoLabel...) seguido do valor (wcl-infoValue...)
                const filhos = Array.from(section.children);
                const tiposVistos = [];
                for (let i = 0; i < filhos.length; i++) {
                    const el = filhos[i];
                    if (!(el.className || '').includes('wcl-infoLabel')) continue;
                    const icon = el.querySelector('svg[data-testid]');
                    const tipo = icon ? (icon.getAttribute('data-testid') || '') : '';
                    tiposVistos.push(tipo || '(sem ícone)');

                    const valueEl = filhos[i + 1];
                    if (!valueEl || !(valueEl.className || '').includes('wcl-infoValue')) continue;
                    const spans = Array.from(valueEl.querySelectorAll('span'))
                        .map(s => s.textContent.trim())
                        .filter(Boolean);

                    if (tipo.includes('whistle')) {
                        resultado.arbitro = spans[0] || '';
                        const m = (spans[1] || '').match(/\(([^)]+)\)/);
                        resultado.arbitroPais = m ? m[1].trim() : '';
                        console.log(`[DEBUG-ARBITRO] ✅ Árbitro: ${resultado.arbitro} (${resultado.arbitroPais})`);
                    } else if (tipo.includes('venue')) {
                        resultado.estadio = spans[0] || '';
                        console.log(`[DEBUG-ARBITRO] ✅ Estádio: ${resultado.estadio}`);
                    }
                }

                if (!resultado.arbitro && !resultado.estadio) {
                    resultado.debug = `Nada extraído. Ícones vistos: ${JSON.stringify(tiposVistos)}`;
                }
            } catch (e) {
                console.error('[DEBUG-ARBITRO] ❌ Erro:', e.message);
                resultado.debug = `Erro: ${e.message}`;
            }

            return resultado;
        });

        if (arbitroInfo.arbitro || arbitroInfo.estadio) {
            console.log(`✅ [DEBUG] Árbitro: ${arbitroInfo.arbitro || '—'} (${arbitroInfo.arbitroPais || '?'}) | Estádio: ${arbitroInfo.estadio || '—'}`);
        } else {
            console.log(`⚠️ [DEBUG] Árbitro/Estádio não encontrados. Info: ${arbitroInfo.debug}`);
        }

        console.log('📊 [DEBUG] Iniciando extração de Betting Analysis...');

        // Yield antes da extração de apostas
        await new Promise(resolve => setImmediate(resolve));

        // Espera o widget de análise renderizar (lazy-load). Cap próprio para não
        // travar todo o orçamento caso este jogo simplesmente não tenha análise.
        await esperarSeletor(
            'article[class*="fp-article"][data-analytics-context="widget-news-article"]',
            'Widget de análise (Betting)',
            Math.min(restanteMs(), 90000)
        );

        // Extrai a análise de apostas (Betting Analysis) ANTES de navegar para outras abas
        let bettingAnalysis = '';
        let bettingDebug = '';
        try {
            const bettingResult = await page.evaluate(() => {
                let analise = '';
                let debugInfo = '';

                try {
                    // Busca o artigo com a análise (usando classe sem hash dinâmico)
                    const article = document.querySelector('article[class*="fp-article"][data-analytics-context="widget-news-article"]');

                    if (article) {
                        console.log('[DEBUG-BETTING] ✅ Article encontrado');
                        // Busca o body do artigo (usando classe sem hash dinâmico)
                        const articleBody = article.querySelector('[class*="fp-body"][itemprop="articleBody"]');

                        if (articleBody) {
                            console.log('[DEBUG-BETTING] ✅ Article body encontrado');
                            // Busca o h2 "Betting Analysis"
                            const headings = Array.from(articleBody.querySelectorAll('h2'));
                            console.log(`[DEBUG-BETTING] Total de headings: ${headings.length}`);
                            headings.forEach(h => console.log(`[DEBUG-BETTING]   - ${h.textContent.trim()}`));

                            const bettingHeading = headings.find(h => h.textContent.trim() === 'Betting Analysis');

                            if (bettingHeading) {
                                console.log('[DEBUG-BETTING] ✅ Heading "Betting Analysis" encontrado');
                                // Pega o próximo elemento <p> após o heading
                                let nextElement = bettingHeading.nextElementSibling;

                                while (nextElement) {
                                    // Se for um <p> e não contém "Author:", extrai o texto
                                    if (nextElement.tagName === 'P' && !nextElement.textContent.includes('Author:')) {
                                        // Remove tags HTML mas mantém o texto
                                        const tempDiv = document.createElement('div');
                                        tempDiv.innerHTML = nextElement.innerHTML;

                                        // Remove links mas mantém o texto
                                        const links = tempDiv.querySelectorAll('a');
                                        links.forEach(link => {
                                            link.replaceWith(link.textContent);
                                        });

                                        // Remove tags <b>, <i> mas mantém texto
                                        const bolds = tempDiv.querySelectorAll('b, i');
                                        bolds.forEach(bold => {
                                            bold.replaceWith(bold.textContent);
                                        });

                                        analise = tempDiv.textContent.trim();
                                        console.log('[DEBUG-BETTING] ✅ Texto extraído:', analise.substring(0, 100) + '...');
                                        break;
                                    }

                                    // Se encontrar outro h2 ou chegou ao fim, para
                                    if (nextElement.tagName === 'H2') {
                                        break;
                                    }

                                    nextElement = nextElement.nextElementSibling;
                                }

                                if (!analise) {
                                    debugInfo = 'Nenhum <p> encontrado após heading';
                                }
                            } else {
                                console.log('[DEBUG-BETTING] ⚠️ Heading "Betting Analysis" não encontrado');
                                debugInfo = 'Heading Betting Analysis não encontrado';
                            }
                        } else {
                            console.log('[DEBUG-BETTING] ⚠️ Article body não encontrado');
                            debugInfo = 'Article body não encontrado';
                        }
                    } else {
                        console.log('[DEBUG-BETTING] ⚠️ Article não encontrado');
                        debugInfo = 'Article não encontrado';
                    }
                } catch (e) {
                    console.error('[DEBUG-BETTING] ❌ Erro:', e.message);
                    debugInfo = `Erro: ${e.message}`;
                }

                return { analise, debugInfo };
            });

            bettingAnalysis = bettingResult.analise;
            bettingDebug = bettingResult.debugInfo;

            if (bettingAnalysis) {
                console.log(`✅ [DEBUG] Análise extraída (${bettingAnalysis.length} caracteres)`);
                // Traduz a análise usando Gemini
                console.log('🌐 [DEBUG] Traduzindo análise com Gemini...');
                try {
                    const traducao = await traduzirComGemini(bettingAnalysis);
                    if (traducao) {
                        bettingAnalysis = traducao;
                        console.log(`✅ [DEBUG] Tradução concluída (${bettingAnalysis.length} caracteres)`);
                    } else {
                        console.log('⚠️ [DEBUG] Gemini não traduziu (limite diário?). Análise IA não será enviada.');
                        bettingAnalysis = '';
                    }
                } catch (tradError) {
                    console.error(`❌ [DEBUG] Erro na tradução: ${tradError.message}`);
                    bettingDebug += ` | Erro tradução: ${tradError.message}`;
                    bettingAnalysis = '';
                }
            } else {
                console.log(`⚠️ [DEBUG] Nenhuma análise encontrada. Info: ${bettingDebug}`);
            }
        } catch (e) {
            console.error(`❌ [DEBUG] Erro ao extrair análise: ${e.message}`);
            bettingDebug = `Erro geral: ${e.message}`;
        }

        console.log('📺 [DEBUG] Iniciando extração de canais de transmissão...');

        // Canais: o DOM mostra só os canais do país do IP (feed df_dos, filtrado pelo
        // header X-Geoip2-Country-Code) — servidor nos EUA via canais dos EUA.
        // O feed df_sui traz a lista GLOBAL (campo TA÷), independente do IP; dali
        // filtramos os "(Bra)".
        let transmissaoInfo = { transmissao: [] };
        let transmissaoDebug = '';
        try {
            transmissaoInfo = await page.evaluate(async () => {
                const resultado = { transmissao: [], debug: '' };

                try {
                    const mid = window.environment?.event_id_c || new URL(location.href).searchParams.get('mid');
                    const resp = await fetch(`https://global.flashscore.ninja/2/x/feed/df_sui_1_${mid}`, { headers: { 'x-fsign': 'SW9D1eZo' } });
                    const feed = await resp.text();
                    const ta = (feed.match(/TA÷([^¬]*)/) || [])[1] || '';
                    const todos = ta.split(',').map(s => s.trim()).filter(Boolean);
                    resultado.transmissao = todos.filter(c => c.includes('(Bra)')).map(c => c.replace('(Bra)', '').trim());
                    console.log(`[DEBUG-TRANSMISSAO] mid=${mid} HTTP ${resp.status} | ${todos.length} canais globais | BR: ${JSON.stringify(resultado.transmissao)}`);

                    resultado.debug = `feed df_sui mid=${mid}, HTTP ${resp.status}, ${todos.length} canais globais, ${resultado.transmissao.length} (Bra)`;
                } catch (e) {
                    console.error('[DEBUG-TRANSMISSAO] ❌ Erro:', e.message);
                    resultado.debug = `Erro: ${e.message}`;
                }

                return resultado;
            });

            // Remove canais duplicados preservando ordem de aparição
            if (Array.isArray(transmissaoInfo.transmissao)) {
                const vistos = new Set();
                transmissaoInfo.transmissao = transmissaoInfo.transmissao.filter(canal => {
                    const chave = String(canal || '').trim().toLowerCase();
                    if (!chave || vistos.has(chave)) return false;
                    vistos.add(chave);
                    return true;
                });
            }

            transmissaoDebug = transmissaoInfo.debug || '';
            console.log(`✅ [DEBUG] Canais brasileiros: ${transmissaoInfo.transmissao.length}`);
        } catch (e) {
            console.error(`❌ [DEBUG] Erro ao extrair transmissão: ${e.message}`);
            transmissaoDebug = `Erro: ${e.message}`;
        }

        console.log('🎲 [DEBUG] Iniciando extração de odds...');

        // Navega para a aba de Odds (aba principal da página de comparação de odds)
        let oddsInfo = { odds: { casa: '', empate: '', visitante: '' } };
        let oddsDebug = '';
        try {
            const oddsTab = await page.$('a[data-analytics-alias="odds-comparison"] button[data-testid="wcl-tab"]');

            if (oddsTab) {
                await oddsTab.click();
                console.log('✅ [DEBUG] Aba "Odds" clicada');
                console.log(`🌐 [DEBUG] URL após clicar na aba Odds: ${page.url()}`);

                // Espera as CÉLULAS de odds renderizarem (não só a linha-esqueleto).
                // O atributo data-analytics-element é estável (não muda com hash de build).
                // Usa o orçamento restante (capado em 2 min) para tolerar a página lenta.
                console.log('⏳ [DEBUG] Aguardando as células de odds renderizarem...');
                const cellsReady = await esperarSeletor(
                    '[data-analytics-element="ODDS_COMPARISONS_ODD_CELL_1"]',
                    'Células de odds',
                    Math.min(restanteMs(), 120000)
                );
                // Pequena folga para os 3 valores (1/X/2) estabilizarem após o 1º aparecer
                await new Promise(resolve => setImmediate(resolve));
                await delay(cellsReady ? 1500 : 5000);
                await new Promise(resolve => setImmediate(resolve));

                // Extrai as odds da primeira casa de apostas usando os atributos estáveis
                // ODDS_COMPARISONS_ODD_CELL_1/2/3 → 1 (casa) / X (empate) / 2 (visitante).
                oddsInfo = await page.evaluate(() => {
                    const resultado = { odds: { casa: '', empate: '', visitante: '' }, debug: '' };

                    try {
                        // Pega o valor numérico da célula: 1º span com dígito (ignora svg/ícones).
                        const getNum = (cell) => {
                            if (!cell) return '';
                            const span = Array.from(cell.querySelectorAll('span'))
                                .find(s => /\d/.test(s.textContent || ''));
                            return span ? span.textContent.trim() : '';
                        };

                        // Vai DIRETO na célula "1" (não depende de achar a "linha", cuja classe
                        // varia no headless). Pega as irmãs "X"/"2" pela linha mais próxima.
                        const cell1 = document.querySelector('[data-analytics-element="ODDS_COMPARISONS_ODD_CELL_1"]');
                        if (!cell1) {
                            const total = document.querySelectorAll('[data-analytics-element^="ODDS_COMPARISONS_ODD_CELL"]').length;
                            console.log(`[DEBUG-ODDS] ⚠️ Célula ODD_CELL_1 não encontrada (total no doc=${total})`);
                            resultado.debug = `Sem ODD_CELL_1 (total células=${total})`;
                            return resultado;
                        }

                        // Linha-pai da 1ª célula (closest cobre qualquer wrapper intermediário).
                        const row = cell1.closest('.ui-table__row') || cell1.parentElement;
                        const pick = (n) =>
                            (row && row.querySelector(`[data-analytics-element="ODDS_COMPARISONS_ODD_CELL_${n}"]`)) ||
                            document.querySelector(`[data-analytics-element="ODDS_COMPARISONS_ODD_CELL_${n}"]`);

                        resultado.odds.casa = getNum(pick(1));       // coluna "1"
                        resultado.odds.empate = getNum(pick(2));     // coluna "X"
                        resultado.odds.visitante = getNum(pick(3));  // coluna "2"

                        console.log('[DEBUG-ODDS] ✅ Odds extraídas:', JSON.stringify(resultado.odds));

                        if (!resultado.odds.casa || !resultado.odds.empate || !resultado.odds.visitante) {
                            const ctx = (row && row.outerHTML ? row.outerHTML : cell1.outerHTML || '')
                                .replace(/\s+/g, ' ').slice(0, 500);
                            console.log(`[DEBUG-ODDS] ⚠️ Algum valor vazio. Contexto: ${ctx}`);
                            resultado.debug = `Valor(es) vazio(s): ${JSON.stringify(resultado.odds)}`;
                        }
                    } catch (e) {
                        console.error('[DEBUG-ODDS] ❌ Erro:', e.message);
                        resultado.debug = `Erro: ${e.message}`;
                    }

                    return resultado;
                });

                oddsDebug = oddsInfo.debug || '';
                if (oddsInfo.odds.casa && oddsInfo.odds.empate && oddsInfo.odds.visitante) {
                    console.log(`✅ [DEBUG] Odds extraídas: ${oddsInfo.odds.casa} | ${oddsInfo.odds.empate} | ${oddsInfo.odds.visitante}`);
                } else {
                    console.log(`⚠️ [DEBUG] Odds incompletas. Info: ${oddsDebug}`);
                }
            } else {
                // Lista as abas disponíveis para entender por que o seletor não casou
                const abas = await page.evaluate(() =>
                    Array.from(document.querySelectorAll('a[data-analytics-alias]'))
                        .map(a => a.getAttribute('data-analytics-alias'))
                        .filter(Boolean)
                );
                console.log(`⚠️ [DEBUG] Aba "Odds" não encontrada. Abas disponíveis: ${JSON.stringify(abas)}`);
                oddsDebug = `Aba Odds não encontrada. Abas: ${JSON.stringify(abas)}`;
            }
        } catch (e) {
            console.error(`❌ [DEBUG] Erro ao extrair odds: ${e.message}`);
            oddsDebug = `Erro: ${e.message}`;
        }

        // Combina todas as informações extraídas.
        // Anexa a bandeira do país da arbitragem ao nome do árbitro (ex.: "Sampaio W. 🇧🇷").
        const bandeiraArb = bandeiraDoCodigo(arbitroInfo.arbitroPais);
        const detalhesJogo = {
            arbitro: arbitroInfo.arbitro
                ? `${arbitroInfo.arbitro}${bandeiraArb ? ' ' + bandeiraArb : ''}`
                : '',
            estadio: arbitroInfo.estadio || '',
            transmissao: transmissaoInfo.transmissao,
            odds: oddsInfo.odds,
            bettingAnalysis: bettingAnalysis
        };

        // Adicionar informações do jogo ao objeto detalhesJogo
        detalhesJogo.campeonato = jogo.campeonato;
        detalhesJogo.timeCasa = jogo.timeCasa;
        detalhesJogo.timeVisitante = jogo.timeVisitante;

        console.log('✅ [DEBUG] === RESUMO DA EXTRAÇÃO ===');
        console.log(`   Jogo: ${jogo.timeCasa} x ${jogo.timeVisitante} | URL: ${jogo.url}`);
        console.log(`   Árbitro: ${detalhesJogo.arbitro || 'NÃO ENCONTRADO ➜ ' + (arbitroInfo.debug || 'sem motivo')}`);
        console.log(`   Estádio: ${detalhesJogo.estadio || 'NÃO ENCONTRADO'}`);
        console.log(`   Análise IA: ${detalhesJogo.bettingAnalysis ? detalhesJogo.bettingAnalysis.substring(0, 50) + '...' : 'NÃO ENCONTRADA ➜ ' + (bettingDebug || 'sem motivo')}`);
        console.log(`   Transmissão: ${detalhesJogo.transmissao?.length || 0} canais${detalhesJogo.transmissao?.length ? '' : ' ➜ ' + (transmissaoDebug || 'sem motivo')}`);
        console.log(`   Odds: ${(detalhesJogo.odds.casa && detalhesJogo.odds.empate && detalhesJogo.odds.visitante) ? `${detalhesJogo.odds.casa} | ${detalhesJogo.odds.empate} | ${detalhesJogo.odds.visitante}` : 'INCOMPLETAS ➜ ' + (oddsDebug || 'sem motivo')}`);
        console.log('================================');

        // No modo teste (!testeinfo), manda o diagnóstico completo no PV do admin
        if (isTeste) {
            const diag =
                `🔧 *DIAGNÓSTICO EXTRAÇÃO*\n${jogo.timeCasa} x ${jogo.timeVisitante}\n\n` +
                `*Árbitro:* ${detalhesJogo.arbitro || '❌ ' + (arbitroInfo.debug || '?')}\n\n` +
                `*Estádio:* ${detalhesJogo.estadio || '❌'}\n\n` +
                `*Odds:* ${(detalhesJogo.odds.casa && detalhesJogo.odds.empate && detalhesJogo.odds.visitante) ? `${detalhesJogo.odds.casa}/${detalhesJogo.odds.empate}/${detalhesJogo.odds.visitante}` : '❌ ' + (oddsDebug || '?')}\n\n` +
                `*Transmissão:* ${detalhesJogo.transmissao?.length ? detalhesJogo.transmissao.join(', ') : '❌'}\n_${transmissaoDebug || '?'}_\n\n` +
                `*Análise IA:* ${detalhesJogo.bettingAnalysis ? '✅ ok' : '❌ ' + (bettingDebug || '?')}`;
            try { await getClientForGroup(null).sendText(SUPER_ADMIN, diag.slice(0, 3500)); } catch {}
        }

        // Prepara a mensagem com as informações encontradas.
        // Pré-jogo especial para a Copa: título com sufixo "Copa 2026" e o nome do
        // campeonato exibido como "Copa do Mundo 2026" (apenas DISPLAY — o campo
        // interno jogo.campeonato continua "World Championship" p/ !placar e ranking).
        const ehCopaPre = jogoEhCopa(jogo.campeonato);
        const tituloInfo = ehCopaPre ? '🕗 *INFO PRÉ-JOGO* _Copa 2026_' : '🕗 *INFO PRÉ-JOGO*';
        let mensagem = `${tituloInfo}\n\n_${traduzirTime(jogo.timeCasa)} x ${traduzirTime(jogo.timeVisitante)}_\n\n`;
        mensagem += `*Horário:* ${jogo.horario}\n`;

        // Campeonato: nome amigável na Copa, original nos demais
        if (jogo.campeonato) {
            mensagem += `*Campeonato:* _${ehCopaPre ? COPA_CONFIG.nome : jogo.campeonato}_\n`;
        }

        // Adiciona informações de árbitro se disponível
        if (detalhesJogo.arbitro) {
            mensagem += `*Árbitro:* _${detalhesJogo.arbitro}_\n`;
        }

        // Adiciona o estádio (Venue) se disponível
        if (detalhesJogo.estadio) {
            mensagem += `*Estádio:* _${detalhesJogo.estadio}_\n`;
        }

        // Adiciona informações das odds se disponível

        if (detalhesJogo.odds.casa && detalhesJogo.odds.empate && detalhesJogo.odds.visitante) {
            mensagem += `*Odd:*\n`;
            mensagem += `- ${traduzirTime(jogo.timeCasa)}: ${detalhesJogo.odds.casa}\n`;
            mensagem += `- Empate: ${detalhesJogo.odds.empate}\n`;
            mensagem += `- ${traduzirTime(jogo.timeVisitante)}: ${detalhesJogo.odds.visitante}\n`;
        }

        // Adiciona informações de transmissão se disponíveis
        if (detalhesJogo.transmissao && detalhesJogo.transmissao.length > 0) {
            mensagem += `*Transmissão:*\n`;
            detalhesJogo.transmissao.forEach(canal => {
                mensagem += `- ${canal}\n`;
            });
        }

        // Adiciona análise de apostas traduzida se disponível
        if (detalhesJogo.bettingAnalysis && detalhesJogo.bettingAnalysis.trim().length > 0) {
            mensagem += `*Análise IA:*\n${detalhesJogo.bettingAnalysis}\n\n`;
        }

        // Se for teste, envia apenas para o admin
        if (isTeste) {
            console.log('🧪 [TESTE] Enviando resultado para o admin...');
            await getClientForGroup(null).sendText(SUPER_ADMIN, `🧪 *TESTE - DETALHES EXTRAÍDOS*\n\n${mensagem}`);
            console.log('✅ [TESTE] Mensagem enviada para o admin');
            return;
        }

        // Enviar para cada grupo que tem o campeonato cadastrado
        let mensagemEnviada = false;

        // Monta lista de grupos pendentes com suas mensagens
        const gruposPreJogo = [];
        for (const groupId in dbGrupos.data.grupos) {
            const grupoInfo = dbGrupos.data.grupos[groupId];
            if (grupoBloqueado(groupId)) continue;
            if (!grupoSegueCampeonato(grupoInfo, jogo.campeonato, jogo.pais) &&
                !grupoSegueTimes(grupoInfo, jogo.timeCasa, jogo.timeVisitante)) continue;

            const infoId = `${jogo.timeCasa}_${jogo.timeVisitante}_${groupId}`;
            if (infoJogosEnviadas.has(infoId)) {
                console.log(`Informação do jogo ${jogo.timeCasa} x ${jogo.timeVisitante} já foi enviada ao grupo ${groupId}`);
                continue;
            }

            const mensagemFinal = mensagem +
                `\n🎯 Dê seu palpite para esta partida! Responda essa mensagem com seu placar.\nEx: *!placar 2x1* · *!2x1* · *.2a1*`;

            gruposPreJogo.push({ groupId, grupoInfo, mensagemFinal, infoId });
        }

        // Envia sequencialmente com ~2s entre grupos (média) → 20 grupos ≤ ~56s
        // no pior caso do jitter. Usa getRawSendForGroup (sem typing delay) para
        // não bloquear alertas de gol simultâneos.
        if (gruposPreJogo.length > 0) {
            addAlert('prejogo', `${jogo.timeCasa} x ${jogo.timeVisitante} — ${gruposPreJogo.length} grupos`);
        }
        const DELAY_ENTRE_GRUPOS_PREJOGO = 2000; // média; jitterEntreGrupos espalha 1,2–2,8s
        for (const { groupId, grupoInfo, mensagemFinal, infoId } of gruposPreJogo) {
            try {
                await getRawSendForGroup(groupId)(groupId, mensagemFinal);
                console.log(`Informações pré-jogo enviadas para o grupo ${groupId} (${grupoInfo.nome})`);
                mensagemEnviada = true;
                infoJogosEnviadas.set(infoId, {
                    timeCasa: jogo.timeCasa,
                    timeVisitante: jogo.timeVisitante,
                    horario: jogo.horario,
                    enviado: true,
                    timestamp: Date.now()
                });
            } catch (error) {
                console.error(`Erro ao enviar pré-jogo para o grupo ${groupId}:`, error);
                await suspenderSeSemAcesso(groupId, error);
            }
            await new Promise(r => setTimeout(r, jitterEntreGrupos(DELAY_ENTRE_GRUPOS_PREJOGO)));
        }

        if (!mensagemEnviada) {
            console.log(`Nenhum grupo acompanha o campeonato ${jogo.campeonato}`);
        }

        // Marca o jogo como processado para não reabrir o puppeteer nas próximas verificações
        if (!isTeste) {
            jogosInfoJaProcessados.add(jogoProcessadoId);
            console.log(`✅ Jogo ${jogo.timeCasa} x ${jogo.timeVisitante} marcado como processado. Puppeteer não será reaberto.`);
        }

    } catch (error) {
        console.error('❌ [DEBUG] Erro GERAL ao abrir detalhes do jogo:', error);

        // Fallback: garante que os grupos recebam ao menos horário e times
        if (!isTeste) {
            await enviarFallbackPreJogo(jogo).catch(e =>
                console.error('❌ [Fallback pré-jogo] Erro:', e.message)
            );
        }

        // Monta mensagem de erro detalhada para o admin
        let mensagemErro = `❌ *Erro detalhes jogo*\n\n`;
        mensagemErro += `*Jogo:* ${jogo.timeCasa} x ${jogo.timeVisitante}\n`;
        mensagemErro += `*Campeonato:* ${jogo.campeonato || 'N/A'}\n`;
        mensagemErro += `*URL:* ${jogo.url || 'N/A'}\n\n`;
        mensagemErro += `*Erro principal:* ${error.message}\n\n`;

        // Envia mensagem para o admin
        try {
            await getClientForGroup(null).sendText(SUPER_ADMIN, mensagemErro);
        } catch (sendError) {
            console.error('❌ [DEBUG] Erro ao enviar mensagem de erro para admin:', sendError);
        }
    } finally {
        // Fecha o navegador independentemente do resultado
        if (browser) {
            try {
                await browser.close();
                console.log('Navegador fechado com sucesso');
            } catch (closeError) {
                console.error('Erro ao fechar navegador:', closeError);
            }
        }

        // Fecha o proxy local do proxy-chain (libera a porta/processo)
        if (localProxyUrl) {
            try {
                await closeAnonymizedProxy(localProxyUrl, true);
                console.log('🌐 [DEBUG] Proxy local (proxy-chain) fechado');
            } catch (e) {
                console.warn(`⚠️ [DEBUG] Erro ao fechar proxy local: ${e.message}`);
            }
        }

        // Libera o flag para permitir novos acessos
        navegadorDetalhesAberto.emUso = false;
        console.log('✅ Navegador de detalhes liberado para próximo uso');

        // Processa o próximo jogo da fila, se houver
        if (filaDetalhesJogos.length > 0) {
            const proximo = filaDetalhesJogos.shift();
            console.log(`▶️ Processando próximo da fila: ${proximo.timeCasa} x ${proximo.timeVisitante}`);
            abrirSofaDetalhes(proximo).catch(err =>
                console.error(`❌ Erro ao processar fila de detalhes (${proximo.timeCasa} x ${proximo.timeVisitante}):`, err.message)
            );
        }
    }
}

// Iniciar o verificador de partidas próximas a cada 1 minuto
function iniciarVerificadorJogosProximos() {
    console.log('Iniciando verificador de jogos próximos de começar...');
    setInterval(() => verificarJogosProximosDeIniciar(), 60 * 1000);
}

export { listarProximosJogosHoje, verificarJogosProximosDeIniciar, infoJogosEnviadas, navegadorDetalhesAberto, jogosInfoJaProcessados, filaDetalhesJogos, enviarFallbackPreJogo, abrirSofaDetalhes, iniciarVerificadorJogosProximos };
