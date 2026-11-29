// Primeiro módulo carregado (é o primeiro import do index.js). Imports ES são
// avaliados em ordem, então tudo que vem depois já encontra:
//  • o diretório de trabalho na RAIZ do projeto — ./data, ./logs e .env
//    resolvem sempre a partir dela, seja o bot iniciado por npm, node ou pm2;
//  • as variáveis do .env em process.env.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
mkdirSync('data', { recursive: true }); // bancos JSON, sessões do WhatsApp, perfis do Chrome

// Sem .env não é erro: as variáveis podem vir do próprio ambiente.
try {
    process.loadEnvFile('.env');
} catch {
    console.warn('ℹ️ .env não encontrado — usando apenas variáveis do ambiente.');
}
