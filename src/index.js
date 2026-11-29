import './env.js'; // primeiro: carrega o .env e fixa o diretório de trabalho
import './core/console.js';
import { startDashboard } from './dashboard/server.js';
import { setPhoneNumber, declararSockets } from './dashboard/estado.js';
import puppeteer from 'puppeteer';
import { clearChats } from './bot/mensagens.js';
import { dbGrupos } from './core/db.js';
import { SUPER_ADMIN } from './core/identidade.js';
import { definirNavegadorPrincipal, gracefulShutdown } from './core/shutdown.js';
import { delay } from './core/util.js';
import { limparPalpitesAntigos, verificarRodadasParaEnviar } from './features/palpites.js';
import { jogosAoVivo } from './features/seguir.js';
import { clearBrowserLock } from './flashscore/busca-time.js';
import { extrairDadosDosJogos, verificarJogosFinalizados, verificarPlacarAlterado } from './flashscore/placar.js';
import { iniciarVerificadorJogosProximos, listarProximosJogosHoje } from './flashscore/prejogo.js';
import { adicionarSocketPeloPainel, atualizarAtividade, atualizarContagemGruposNoPainel, definirFilaPeloPainel, definirSocketsEsperados, inicializarWhatsApp, parearSocketPeloPainel, relatarGruposOrfaos, removerSocketPeloPainel, setupCliente, sincronizarGruposComSockets } from './whatsapp/setup.js';
import { SOCKETS_ATIVOS, SOCKETS_COM_FILA, SOCKETS_CONHECIDOS, caminhoSqliteDoSocket, getClientForGroup, socketAtivo, socketsFora } from './whatsapp/sockets.js';

// Watchdog da página do FlashScore: recarrega se ficar LOG_TIMEOUT sem atividade.
let lastLogTime = Date.now(); // Armazena o timestamp do último log
const LOG_TIMEOUT = 180000; // Tempo máximo sem logs (em ms) - 3 minutos
let restartCount = 0; // Contador de reinicializações


// ============================================================================
// BOOT — três sockets WhatsApp + Puppeteer compartilhado
// ============================================================================
startDashboard({
    // Chamados só depois do boot; as funções são definidas mais abaixo.
    adicionarSocket: () => adicionarSocketPeloPainel(),
    gerarQr: (id) => parearSocketPeloPainel(id),
    removerSocket: (id) => removerSocketPeloPainel(id),
    definirFila: (id, ligada) => definirFilaPeloPainel(id, ligada),
});

// Migra grupos existentes garantindo socketId (todos vão para sock1 por padrão)
{
    let migrated = 0;
    for (const groupId of Object.keys(dbGrupos.data.grupos)) {
        if (!dbGrupos.data.grupos[groupId].socketId) {
            dbGrupos.data.grupos[groupId].socketId = 1;
            migrated++;
        }
    }
    if (migrated > 0) {
        await dbGrupos.write();
        console.log(`✅ Migração: ${migrated} grupo(s) associados ao Sock1`);
    }
}
setInterval(() => atualizarAtividade(), 60000);
// Contagem de grupos por número no painel — só lê o banco em memória.
setInterval(() => { try { atualizarContagemGruposNoPainel(); } catch { /* painel */ } }, 60000);

// ============================================================================
// BOOT dos sockets
// ============================================================================
console.log(`📡 Sockets configurados: ${SOCKETS_ATIVOS.join(', ')}` +
    (socketsFora().length ? ` — fora desta execução: ${socketsFora().join(', ')}` : ''));
declararSockets(SOCKETS_CONHECIDOS, { ativos: SOCKETS_ATIVOS, fila: [...SOCKETS_COM_FILA] });

try {
    // === Sock 1 (número principal) ===
    const client1 = await inicializarWhatsApp(caminhoSqliteDoSocket(1), 1);
    await setupCliente(client1, 1);
    try {
        const hostNumber = await client1.getHostNumber();
        if (hostNumber) setPhoneNumber(`+${hostNumber}`, 1);
    } catch (_e) {}
    atualizarContagemGruposNoPainel();

    // Números secundários: a falha de um não pode abortar o boot nem levar os
    // outros junto. Sem este isolamento, um Sock3 sem pareamento travava a
    // sequência por minutos e depois matava o processo — Puppeteer, scraper e
    // sincronização de grupos ficavam para trás, sem nada disso aparecer no log.
    const iniciarSocketOpcional = async (caminhoSqlite, socketId, rotulo) => {
        console.log(`🔄 Inicializando ${rotulo} número WhatsApp...`);
        try {
            const client = await inicializarWhatsApp(caminhoSqlite, socketId);
            await setupCliente(client, socketId);
            try {
                const hostNumber = await client.getHostNumber();
                if (hostNumber) setPhoneNumber(`+${hostNumber}`, socketId);
            } catch (_e) {}
            return true;
        } catch (e) {
            console.error(`⚠️ [Sock${socketId}] Não subiu (${e.message}) — bot segue sem este número.`);
            return false;
        }
    };

    let ativos = 1;
    for (const id of SOCKETS_ATIVOS) {
        if (id === 1) continue;
        if (await iniciarSocketOpcional(caminhoSqliteDoSocket(id), id, `${id}º`)) ativos++;
    }

    definirSocketsEsperados(ativos); // migração de grupos passa a exigir só o que existe
    console.log(`✅ ${ativos} de ${SOCKETS_ATIVOS.length} socket(s) ativo(s)!`);

    // Grupos apontando para um socket que não subiu ficam órfãos: o roteamento
    // cai no sock1 e o envio falha se o sock1 não estiver no grupo. Quem
    // conserta é a reconciliação logo abaixo — troca o socketId para o número
    // que ainda participa. Aqui só medimos o tamanho do estrago no log.
    {
        const orfaos = Object.values(dbGrupos.data.grupos)
            .filter(g => !socketAtivo(g?.socketId ?? 1)).length;
        if (orfaos > 0) {
            console.warn(`⚠️ ${orfaos} grupo(s) apontam para socket desativado — a reconciliação vai migrá-los para o número que estiver no grupo.`);
        }
    }
    if (ativos < SOCKETS_ATIVOS.length) {
        console.warn(`⚠️ ${SOCKETS_ATIVOS.length - ativos} número(s) não subiram — o bot opera com ${ativos}.`);
    }

    // Limpeza das conversas nos aparelhos do bot, 90s após TODOS os números
    // subirem (antes ficava logo após o Sock1 — os outros ainda não estavam
    // conectados e eram pulados).
    setTimeout(() => clearChats().catch(e => console.error('❌ clearChats erro:', e.message)), 90000);

    // Reconciliação central + detecção de grupos com mais de um número do bot.
    // Espera ~30s para os 3 sockets sincronizarem as listas de grupos antes de cruzar.
    setTimeout(() => {
        sincronizarGruposComSockets('boot')
            // Só depois da migração dá para saber quem ficou de fato órfão:
            // antes dela, todo grupo do número ausente ainda aponta para ele.
            .then(() => relatarGruposOrfaos())
            .catch(e => console.error('❌ [Sync] Erro na sincronização de boot:', e.message));
    }, 30000);

    // Auto-cura contínua: repete a reconciliação central a cada 30 min (migra grupos
    // cujo número dono saiu, reativa suspensos e re-alerta multi-bot). Como migra só
    // quando o dono saiu de fato, não há ping-pong.
    setInterval(() => {
        sincronizarGruposComSockets('periódico').catch(e =>
            console.error('❌ [Sync] Erro na sincronização periódica:', e.message)
        );
    }, 30 * 60 * 1000);

    // === Puppeteer (único, compartilhado) ===
    const userDataDir = './data/chrome';
    await clearBrowserLock(userDataDir);
    const navegador = await puppeteer.launch({
        headless: process.env.CHROME_HEADLESS === '1', // padrão: com janela, como o bot sempre rodou
        userDataDir,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-web-security',
            '--disable-blink-features=AutomationControlled',
            '--no-first-run',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-renderer-backgrounding'
        ]
    });
    definirNavegadorPrincipal(navegador); const page = await navegador.newPage();
    await page.setViewport({ width: 1366, height: 768 });

    const adminClient = () => getClientForGroup(null);

    // Login opcional no FlashScore — só com FLASHSCORE_EMAIL e FLASHSCORE_SENHA no .env.
    const fazerLoginFlashScore = async () => {
        const email = process.env.FLASHSCORE_EMAIL;
        const senha = process.env.FLASHSCORE_SENHA;
        if (!email || !senha) return;
        try {
            console.log('🔐 Verificando se precisa fazer login no FlashScore...');

            // Aguarda um pouco para a página carregar
            await delay(3000);

            // Verifica se já está logado (procura pelo botão de usuário com nome ou avatar)
            const jaLogado = await page.evaluate(() => {
                const userMenu = document.querySelector('#user-menu');
                if (userMenu) {
                    const text = userMenu.textContent;
                    return text && !text.includes('LOGIN');
                }
                return false;
            });

            if (jaLogado) {
                console.log('✅ Já está logado no FlashScore');
                return;
            }

            console.log('🔑 Iniciando processo de login...');

            // 1. Clica no botão de login
            const loginButton = await page.$('#user-menu');
            if (!loginButton) {
                console.log('⚠️ Botão de login não encontrado');
                return;
            }

            await loginButton.click();
            console.log('✅ Clicou no botão de login');

            // 2. Aguarda o modal abrir e clica em "Continue with email"
            let emailButton = null;
            try {
                await page.waitForSelector('button.social__button.email', { timeout: 8000 });
                emailButton = await page.$('button.social__button.email');
            } catch (_) {
                console.log('⚠️ Botão "Continue with email" não encontrado após aguardar');
                return;
            }
            if (!emailButton) {
                console.log('⚠️ Botão "Continue with email" não encontrado');
                return;
            }

            await emailButton.click();
            console.log('✅ Clicou em "Continue with email"');
            await delay(2000);

            // 3. Preenche o email
            const emailInput = await page.$('#email');
            if (!emailInput) {
                console.log('⚠️ Campo de email não encontrado');
                return;
            }

            await emailInput.click();
            await emailInput.type(email, { delay: 100 });
            console.log('✅ Email preenchido');
            await delay(1000);

            // 4. Preenche a senha
            const passwordInput = await page.$('#passwd');
            if (!passwordInput) {
                console.log('⚠️ Campo de senha não encontrado');
                return;
            }

            await passwordInput.click();
            await passwordInput.type(senha, { delay: 100 });
            console.log('✅ Senha preenchida');
            await delay(1000);

            // 5. Clica no botão de login
            const submitButton = await page.$('button[data-testid="wcl-button"][class*="wcl-fullWidth"]');
            if (!submitButton) {
                console.log('⚠️ Botão de submit não encontrado');
                return;
            }

            await submitButton.click();
            console.log('✅ Clicou no botão de login');
            await delay(5000); // Aguarda o login processar

            // Verifica se o login foi bem-sucedido
            const loginSucesso = await page.evaluate(() => {
                const userMenu = document.querySelector('#user-menu');
                if (userMenu) {
                    const text = userMenu.textContent;
                    return text && !text.includes('LOGIN');
                }
                return false;
            });

            if (loginSucesso) {
                console.log('🎉 Login realizado com sucesso!');
            } else {
                console.log('⚠️ Login pode não ter sido realizado corretamente');
            }

        } catch (error) {
            console.error('❌ Erro ao fazer login no FlashScore:', error.message);
        }
    };

    // Função para verificar se está no horário de monitoramento.
    // FlashScore fica online das 07:30 até as 03:30 do dia seguinte.
    // Entre 03:30 e 07:30 o bot vai para o Google (janela de descanso).
    const isHorarioMonitoramento = () => {
        const now = new Date();
        const minutos = now.getHours() * 60 + now.getMinutes();
        const INICIO = 7 * 60 + 30; // 07:30 → volta ao FlashScore
        const FIM = 3 * 60 + 30;    // 03:30 → sai para o Google
        // Janela cruza a meia-noite: ativo se for >= 07:30 OU antes de 03:30.
        return minutos >= INICIO || minutos < FIM;
    };

    // Função para navegar para a página apropriada
    const navegarParaPaginaCorreta = async () => {
        const currentUrl = page.url();
        const flashscoreUrl = 'https://www.flashscore.com/';
        const googleUrl = 'https://www.google.com';
        const now = new Date();
        const horarioAtual = now.toLocaleTimeString('pt-BR');

        if (isHorarioMonitoramento()) {
            if (!currentUrl.includes('flashscore.com')) {
                console.log(`🔄 [${horarioAtual}] Navegando para FlashScore`);
                await page.goto(flashscoreUrl, {
                    waitUntil: 'domcontentloaded',
                    timeout: 60000
                });
                await delay(5000);

                await fazerLoginFlashScore();
                await listarProximosJogosHoje(page);
            }
        } else {
            if (!currentUrl.includes('google.com')) {
                await page.goto(googleUrl);
                await delay(2000);

                try {
                    await clearChats(client1);
                } catch (error) {
                    console.error('❌ Erro ao limpar chats:', error.message);
                }
            }
        }
    };

    // Navegação inicial
    await navegarParaPaginaCorreta();

    let monitorarPlacarInterval;
    let monitorarBotoesInterval;

    const monitorarBotoes = async (page) => {
        if (monitorarBotoesInterval) return; // Verifica se o intervalo já está configurado
        monitorarBotoesInterval = setInterval(async () => {
            try {
                if (!page.isClosed() && page.mainFrame().isDetached() === false) {
                    // Só monitora se estiver no FlashScore e no horário correto
                    atualizarAtividade(); // Atualiza o monitor de processo travado SEMPRE
                }
            } catch (error) {
                await adminClient().sendText(SUPER_ADMIN,'Erro ao monitorar página de jogos');
                console.error('Erro ao monitorar página:', error);
            }
        }, 1500); // Verifica a cada 1.5 segundos
    };

    monitorarBotoes(page);

    await delay(2000);

    // Só aguarda seletor se estiver no FlashScore
    if (page.url().includes('flashscore.com')) {
        // Aguarda elementos de jogos carregarem (novo seletor FlashScore)
        try {
            await page.waitForSelector('.event__match[data-event-row="true"]', { timeout: 30000 });
            console.log('✅ Jogos do FlashScore carregados');
        } catch (e) {
            console.log('⚠️ Timeout aguardando jogos FlashScore, mas continuando...');
        }

        await delay(1000);
    }

    // Intervalo para verificar e trocar de página conforme o horário
    setInterval(async () => {
        try {
            await navegarParaPaginaCorreta();
        } catch (error) {
            console.error('Erro ao navegar para página correta:', error);
        }
    }, 60000); // Verifica a cada 1 minuto

     // Chama a função para listar os jogos de hoje (só se estiver no FlashScore)
     if (page.url().includes('flashscore.com')) {
        listarProximosJogosHoje(page);
     }

     // Configurar atualização automática dos jogos de hoje a cada 30 minutos
     setInterval(async () => {
        if (page.url().includes('flashscore.com')) {
            console.log('🔄 Atualizando lista de jogos de hoje...');
            await listarProximosJogosHoje(page);
        }
     }, 30 * 60 * 1000);

     await delay(5000);

     // Iniciar verificador de jogos próximos
    iniciarVerificadorJogosProximos();

    // Limpeza de palpites antigos: roda ao iniciar e depois a cada 24h
    limparPalpitesAntigos();
    setInterval(() => limparPalpitesAntigos(), 24 * 60 * 60 * 1000);

    // Verifica a cada 60s se há estatística de rodada da Copa a ser disparada
    setInterval(() => verificarRodadasParaEnviar(), 60 * 1000);

    let jogosAnteriores = [];
    
    const monitorarPlacar = async () => {
        if (monitorarPlacarInterval) clearInterval(monitorarPlacarInterval); // Ensure no duplicate intervals
        monitorarPlacarInterval = setInterval(async () => {
            try {
                if (!page.isClosed() && page.mainFrame().isDetached() === false) {
                    // Só monitora placar se estiver no FlashScore e no horário correto
                    if (page.url().includes('flashscore.com') && isHorarioMonitoramento()) {
                        // Aguarda elementos de jogos carregarem com timeout menor e tratamento de erro
                        try {
                            await page.waitForSelector('.event__match[data-event-row="true"]', { timeout: 10000 });
                        } catch (e) {
                            console.log('⚠️ Timeout aguardando jogos no monitoramento, pulando ciclo...');
                            return;
                        }

                        const jogos = await extrairDadosDosJogos(page);

                        // Espelha o que está ao vivo para quem não monitora placar
                        // (hoje: o bloqueio de quiz e forca). Escrever aqui é de
                        // graça — a varredura já aconteceu para o alerta de gol.
                        jogosAoVivo.lista = jogos.filter(j => j.isLive);
                        jogosAoVivo.atualizadoEm = Date.now();

        
                        jogos.forEach((jogo) => {
                            const jogoAnterior = jogosAnteriores.find(j => j.id === jogo.id);
                            if (jogoAnterior) {
                                // ====== PARA PRODUÇÃO ======
                                // Para PRODUÇÃO: descomentar a linha abaixo e comentar a função de teste acima
                                verificarPlacarAlterado(dbGrupos, jogo, jogoAnterior);
                                // ========================
                            }
                        });

                        // Verifica jogos que finalizaram (com 2 confirmações)
                        verificarJogosFinalizados(dbGrupos, jogos, jogosAnteriores);

                        // console.log(jogos); // Log comentado para limpar console

                        // Atualiza jogosAnteriores preservando o placar quando o scraper
                        // retorna um valor menor (ruído do FlashScore DOM re-render).
                        // Isso evita que a recuperação do placar real gere um falso "Goool!".
                        jogosAnteriores = jogos.map(jogo => {
                            const anterior = jogosAnteriores.find(j => j.id === jogo.id);
                            if (!anterior) return jogo;
                            const cA = parseInt(jogo.placarCasa, 10);
                            const cB = parseInt(anterior.placarCasa, 10);
                            const vA = parseInt(jogo.placarVisitante, 10);
                            const vB = parseInt(anterior.placarVisitante, 10);
                            // Se o FlashScore marcou highlight, o placar atual é real — não substituir
                            if (jogo.goalHighlight) return jogo;
                            if (!isNaN(cA) && !isNaN(cB) && !isNaN(vA) && !isNaN(vB)) {
                                const homeDrop = cB - cA;
                                const awayDrop = vB - vA;
                                if (homeDrop > 1 || awayDrop > 1) {
                                    // Ruído clássico (queda > 1): mantém o anterior
                                    return { ...jogo, placarCasa: anterior.placarCasa, placarVisitante: anterior.placarVisitante };
                                }
                                // Queda de exatamente 1: aceita o novo score (anulado real)
                            }
                            return jogo;
                        });
                    }
                    lastLogTime = Date.now(); // Atualiza o lastLogTime
                    atualizarAtividade(); // Atualiza o monitor de processo travado SEMPRE
                }
            } catch (error) {
                console.error('Erro ao monitorar o placar:', error);
                lastLogTime = Date.now(); // Considera o erro como uma atualização para evitar recarga imediata
                atualizarAtividade(); // Atualiza mesmo em caso de erro
                console.log('Tentando recarregar a página...');
    
                // Handling specific error cases
                if (error.message.includes('Execution context was destroyed')) {
                    console.log('Execution context destroyed. Waiting for page to reload...');
                    await page.waitForNavigation({ waitUntil: 'networkidle0' });
                }
                // Opcional: Pode forçar a recarga imediata em caso de TimeoutError
                if (error.name === 'TimeoutError') {
                    console.log('TimeoutError detectado. Recarregando a página...');
                    try {
                        await adminClient().sendText(SUPER_ADMIN,'Erro TimeoutError o bot vai ser reiniciado.');
                    } catch (reloadError) {
                        console.error('Erro ao recarregar o pm2');
                    }
                    gracefulShutdown('TimeoutError');
                }
            }
        }, 1000);
    };
    
    setInterval(monitorarPlacar, 1000);

    // Função para verificar se os logs estão sendo atualizados
    const monitorLogs = async () => {
        const currentTime = Date.now();
        const timeDifference = currentTime - lastLogTime;
        atualizarAtividade(); // Atualiza o monitor de processo travado SEMPRE

        if (timeDifference > LOG_TIMEOUT) {
            console.warn('Nenhum log detectado nas últimas 3 minutos. Verificando necessidade de recarga...');

            // Só recarrega se estiver no FlashScore
            if (page.url().includes('flashscore.com') && isHorarioMonitoramento()) {
                console.log('Recarregando página do FlashScore...');
                try {
                    // Verifica se a página não está fechada antes de tentar recarregar
                    if (page.isClosed()) {
                        console.log('⚠️ Página está fechada, não é possível recarregar');
                        lastLogTime = Date.now();
                        return;
                    }

                    // Verifica se o mainFrame não está detached
                    const mainFrame = page.mainFrame();
                    if (mainFrame.isDetached()) {
                        console.log('⚠️ Frame principal está detached, pulando reload');
                        lastLogTime = Date.now();
                        return;
                    }

                    await page.reload({ waitUntil: ['networkidle0', 'domcontentloaded'], timeout: 30000 });
                    lastLogTime = Date.now(); // Resetar o lastLogTime após recarregar
                    restartCount++; // Incrementa o contador de reinicializações
                    atualizarAtividade(); // Atualiza após reload
                    console.log(`Página recarregada com sucesso. Total de reinicializações: ${restartCount}`);
                } catch (error) {
                    console.error('Erro ao recarregar a página:', error);
                    // Reseta o timer mesmo com erro para não ficar tentando infinitamente
                    lastLogTime = Date.now();
                }
            } else {
                console.log('Não recarregando - não está no FlashScore ou fora do horário de monitoramento');
                lastLogTime = Date.now(); // Reseta o timer para evitar tentativas constantes
            }
        }
    };

    // Iniciar a verificação de logs a cada 30 segundos (meio termo entre 10 e 60)
    setInterval(monitorLogs, 30000);

    page.on('load', async () => {
        console.log('A página foi recarregada');
    
        // Limpar intervalos antigos
        if (monitorarPlacarInterval) clearInterval(monitorarPlacarInterval);
        if (monitorarBotoesInterval) clearInterval(monitorarBotoesInterval);
    
        // Navegar para a página correta se necessário
        await navegarParaPaginaCorreta();
    
        // Reiniciar os monitoramentos
        monitorarBotoes(page);
        monitorarPlacar();
    });

    // start() já foi chamado por setupCliente para cada socket

} catch (error) {
    console.error('💥 Erro fatal na inicialização:', error);
    console.log('🔄 Reiniciando o processo em 15 segundos...');
    setTimeout(() => gracefulShutdown('erro-fatal-init'), 15000);
}
