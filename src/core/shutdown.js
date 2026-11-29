import { encerrarTudo as _zapoEncerrarTudo } from '../whatsapp/lifecycle.js';
import { _clients } from '../whatsapp/sockets.js';

let _isShuttingDown = false;

const gracefulShutdown = async (reason) => {
    if (_isShuttingDown) return;
    _isShuttingDown = true;
    console.log(`🛑 Shutdown iniciado: ${reason}`);
    try {
        await Promise.race([
            Promise.allSettled([
                ...Object.values(_clients).map(c => c?.kill?.()),
                _mainBrowser?.close?.(),
            ]),
            new Promise(r => setTimeout(r, 4000)),
        ]);
        // Solta os arquivos SQLite dos stores. No Windows um handle vivo impede
        // o próximo processo de escrever — sem isso o restart do PM2 subiria
        // sem conseguir gravar credencial nenhuma.
        await _zapoEncerrarTudo();
    } catch (err) {
        console.error('Erro no graceful shutdown:', err.message);
    }
    process.exit(reason.includes('SIG') ? 0 : 1);
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Browser principal (FlashScore/scraping geral)
let _mainBrowser = null;
 const definirNavegadorPrincipal = (b) => { _mainBrowser = b; };

export { _isShuttingDown, gracefulShutdown, _mainBrowser, definirNavegadorPrincipal };
