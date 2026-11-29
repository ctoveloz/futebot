// dashboard.js — servidor Express do painel do Futebot
import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { getSnapshot, addSseClient, removeSseClient } from './estado.js';

const PORT = Number(process.env.DASHBOARD_PORT) || 3050;

const HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Futebot Dashboard</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { background: #0d1117; color: #c9d1d9; font-family: 'Segoe UI', sans-serif; font-size: 13px; height: 100vh; display: flex; flex-direction: column; overflow: hidden; position: relative; }

  /* Header */
  header { background: #161b22; border-bottom: 1px solid #30363d; padding: 10px 20px; display: flex; align-items: center; gap: 12px 20px; flex-wrap: wrap; flex-shrink: 0; }
  header h1 { font-size: 16px; color: #58a6ff; font-weight: 600; }
  .stat { background: #21262d; border: 1px solid #30363d; border-radius: 6px; padding: 4px 12px; display: flex; align-items: center; gap: 6px; }
  .stat-label { color: #8b949e; font-size: 11px; }
  .stat-value { color: #e6edf3; font-weight: 600; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #3fb950; box-shadow: 0 0 6px #3fb950; animation: pulse 2s infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.4} }

  /* Layout principal */
  .main { display: grid; grid-template-columns: 1fr 1fr 320px; grid-template-rows: 1fr auto; gap: 1px; background: #30363d; flex: 1; overflow: hidden; }

  /* Painéis */
  .panel { background: #0d1117; display: flex; flex-direction: column; overflow: hidden; }
  .panel-header { background: #161b22; padding: 8px 14px; font-size: 11px; font-weight: 600; color: #8b949e; text-transform: uppercase; letter-spacing: .5px; border-bottom: 1px solid #30363d; flex-shrink: 0; }
  .panel-body { flex: 1; overflow-y: auto; padding: 6px 0; }
  .panel-body::-webkit-scrollbar { width: 4px; }
  .panel-body::-webkit-scrollbar-track { background: transparent; }
  .panel-body::-webkit-scrollbar-thumb { background: #30363d; border-radius: 2px; }

  /* PV - rodapé */
  .pv-panel { grid-column: 1 / 3; background: #0d1117; display: flex; flex-direction: column; overflow: hidden; max-height: 160px; }

  /* Itens */
  .item { padding: 5px 14px; border-bottom: 1px solid #161b22; display: flex; align-items: flex-start; gap: 8px; transition: background .15s; }
  .item:hover { background: #161b22; }
  .item-icon { font-size: 14px; flex-shrink: 0; margin-top: 1px; }
  .item-body { flex: 1; min-width: 0; }
  .item-title { color: #e6edf3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .item-sub { color: #8b949e; font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .item-time { color: #484f58; font-size: 10px; flex-shrink: 0; margin-top: 2px; }

  /* Tags de alerta */
  .tag { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 600; margin-right: 4px; }
  .tag-gol { background: #1a7f37; color: #aff5b4; }
  .tag-fim { background: #1c2e4a; color: #79c0ff; }
  .tag-prejogo { background: #3d2a1e; color: #ffa657; }
  .tag-palpite { background: #2d1f47; color: #d2a8ff; }
  .tag-menu { background: #21262d; color: #8b949e; }
  .tag-cmd { background: #21262d; color: #8b949e; }
  .tag-s1 { background: #1c2e4a; color: #79c0ff; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: 700; }
  .tag-s2 { background: #2d1a3d; color: #c9a0f5; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: 700; }
  .tag-s3 { background: #1a2e1a; color: #7ee787; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: 700; }
  .tag-sn { background: #3d2a1e; color: #ffa657; font-size: 10px; padding: 1px 5px; border-radius: 3px; font-weight: 700; }

  /* Botões */
  .btn { background: #21262d; border: 1px solid #30363d; color: #c9d1d9; border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  .btn:hover { background: #30363d; }
  .btn-primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  .btn-primary:hover { background: #388bfd; }
  .btn-danger { border-color: #da3633; color: #ff7b72; }
  .btn:disabled { opacity: .5; cursor: default; }

  /* Seção Números (sobrepõe o grid) */
  .numeros { display: none; position: absolute; inset: 49px 0 0 0; background: #0d1117; z-index: 10; overflow-y: auto; padding: 16px 20px; }
  .numeros.aberta { display: block; }
  .numeros-topo { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; flex-wrap: wrap; }
  .numeros-topo h2 { font-size: 15px; color: #e6edf3; }
  .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; }
  .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; }
  .card-head { display: flex; align-items: center; gap: 8px; }
  .card-head .id { font-weight: 700; color: #e6edf3; font-size: 14px; }
  .card-head .num { color: #8b949e; font-family: monospace; }
  .estado { display: inline-block; padding: 2px 8px; border-radius: 10px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; }
  .estado-conectado { background: #1a7f37; color: #aff5b4; }
  .estado-conectando, .estado-reconectando { background: #3d2a1e; color: #ffa657; }
  .estado-aguardando_qr { background: #1c2e4a; color: #79c0ff; }
  .estado-fora { background: #4a1c1c; color: #ff7b72; }
  .estado-desativado { background: #21262d; color: #8b949e; }
  .card .detalhe { color: #8b949e; font-size: 11px; min-height: 14px; word-break: break-word; }
  .card .acoes { display: flex; gap: 8px; margin-top: auto; }
  .qr-box { background: #fff; border-radius: 8px; padding: 8px; align-self: center; text-align: center; }
  .qr-box img { width: 240px; height: 240px; display: block; }
  .qr-box .ttl { color: #333; font-size: 11px; margin-top: 4px; }
  .passos { color: #8b949e; font-size: 11px; padding-left: 16px; }
  .toast { position: fixed; bottom: 16px; right: 16px; background: #21262d; border: 1px solid #30363d; color: #e6edf3; padding: 8px 12px; border-radius: 6px; font-size: 12px; display: none; z-index: 20; }

  /* Erros */
  .error-item { padding: 5px 14px; border-bottom: 1px solid #161b22; }
  .error-item:hover { background: #161b22; }
  .error-time { color: #484f58; font-size: 10px; display: block; margin-bottom: 2px; }
  .error-msg { color: #ff7b72; font-size: 11px; word-break: break-word; font-family: monospace; }

  /* PV items */
  .pv-item { padding: 5px 14px; border-bottom: 1px solid #161b22; display: flex; gap: 8px; }
  .pv-from { color: #58a6ff; font-weight: 600; white-space: nowrap; flex-shrink: 0; }
  .pv-body { color: #c9d1d9; flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pv-time { color: #484f58; font-size: 10px; flex-shrink: 0; }

  .item-group { color: #8b949e; font-size: 11px; }
  .item-response { color: #adbac7; font-size: 11px; margin-top: 3px; padding: 4px 6px; background: #161b22; border-left: 2px solid #30363d; border-radius: 2px; max-height: 80px; overflow-y: auto; word-break: break-word; }
  .empty { color: #484f58; text-align: center; padding: 20px; font-size: 12px; }
  .new-item { animation: flash .4s ease; }
  @keyframes flash { from { background: #1c2e4a; } to { background: transparent; } }
</style>
</head>
<body>

<header>
  <h1>⚽ Futebot Dashboard</h1>
  <div id="phones" style="display:flex;gap:8px;flex-wrap:wrap"></div>
  <div class="stat"><span class="stat-label">Grupos</span><span class="stat-value" id="groups">0</span></div>
  <button class="btn" id="btn-numeros" onclick="toggleNumeros()">📱 Números</button>
  <div class="stat" style="margin-left:auto"><span class="stat-label" id="conn-status">Conectando...</span></div>
</header>

<!-- Seção Números: estado de cada socket, QR de pareamento, adicionar número -->
<div class="numeros" id="numeros">
  <div class="numeros-topo">
    <h2>📱 Números do bot</h2>
    <button class="btn btn-primary" id="btn-add" onclick="adicionarNumero()">➕ Adicionar número</button>
    <button class="btn" onclick="toggleNumeros()">✕ Fechar</button>
    <span style="color:#8b949e;font-size:11px">Cada número é um socket. "Gerar QR" apaga a sessão atual daquele número e pede um QR novo.</span>
  </div>
  <div class="cards" id="cards"></div>
</div>
<div class="toast" id="toast"></div>

<div class="main">
  <!-- Comandos -->
  <div class="panel">
    <div class="panel-header">📋 Atividade por Grupo</div>
    <div class="panel-body" id="commands-list"><div class="empty">Aguardando comandos...</div></div>
  </div>

  <!-- Alertas -->
  <div class="panel">
    <div class="panel-header">📣 Alertas Enviados</div>
    <div class="panel-body" id="alerts-list"><div class="empty">Aguardando alertas...</div></div>
  </div>

  <!-- Erros -->
  <div class="panel">
    <div class="panel-header">🔴 Log de Erros</div>
    <div class="panel-body" id="errors-list"><div class="empty">Nenhum erro</div></div>
  </div>

  <!-- PV -->
  <div class="pv-panel panel">
    <div class="panel-header">💬 Mensagens Privadas</div>
    <div class="panel-body" id="pv-list"><div class="empty">Nenhuma mensagem</div></div>
  </div>

  <!-- Erros bottom (extensão visual) -->
  <div class="panel" style="grid-column:3; max-height:160px; overflow:hidden;"></div>
</div>

<script>
const fmt = ts => new Date(ts).toLocaleTimeString('pt-BR', { hour:'2-digit', minute:'2-digit', second:'2-digit' });

const alertConfig = {
  gol:     { tag: 'tag-gol',     icon: '⚽', label: 'GOL' },
  fim:     { tag: 'tag-fim',     icon: '🏴', label: 'FIM' },
  prejogo: { tag: 'tag-prejogo', icon: 'ℹ️', label: 'PRÉ-JOGO' },
  palpite: { tag: 'tag-palpite', icon: '🎯', label: 'PALPITE' },
  menu:    { tag: 'tag-menu',    icon: '📋', label: 'MENU' },
  conexao: { tag: 'tag-prejogo', icon: '📡', label: 'CONEXÃO' },
};

function cmdIcon(cmd) {
  if (cmd.startsWith('!gol') || cmd.includes('gol')) return '⚽';
  if (cmd === '!menu') return '📋';
  if (cmd.startsWith('!seguir')) return '➕';
  if (cmd.startsWith('!parar')) return '➖';
  if (cmd.startsWith('!info')) return 'ℹ️';
  if (cmd.startsWith('!placar')) return '🎯';
  if (cmd.startsWith('!ranking')) return '🏆';
  if (cmd.startsWith('!camp')) return '🗂️';
  return '💬';
}

const DOT_COLORS = ['#3fb950', '#c9a0f5', '#7ee787', '#ffa657', '#79c0ff', '#d2a8ff', '#ff7b72'];
const dotColor = id => DOT_COLORS[(Number(id) - 1) % DOT_COLORS.length];
const sockBadgeHtml = id => '<span class="' + (id <= 3 ? 'tag-s' + id : 'tag-sn') + '">S' + id + '</span> ';
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const ESTADO_LABEL = {
  conectado: 'Conectado', conectando: 'Conectando', reconectando: 'Reconectando',
  aguardando_qr: 'Aguardando QR', fora: 'Fora', desativado: 'Desativado',
};

function renderPhones(nums, sockets) {
  const ids = [...new Set([...Object.keys(nums), ...Object.keys(sockets)])].map(Number).sort((a, b) => a - b);
  document.getElementById('phones').innerHTML = ids.map(id => {
    const st = sockets[id]?.estado || 'conectando';
    const ok = st === 'conectado';
    const cor = ok ? dotColor(id) : (st === 'desativado' ? '#484f58' : '#ff7b72');
    const anim = ok ? '' : 'animation:none;';
    return '<div class="stat" title="' + esc(ESTADO_LABEL[st] || st) + '"><div class="dot" style="background:' + cor + ';box-shadow:0 0 6px ' + cor + ';' + anim + '"></div>' +
      '<span class="stat-label">Nº' + id + '</span><span class="stat-value">' + esc(nums[id] || (id === 1 ? '...' : '—')) + '</span></div>';
  }).join('');
}

function renderNumeros(sockets) {
  const ids = Object.keys(sockets).map(Number).sort((a, b) => a - b);
  const el = document.getElementById('cards');
  if (!ids.length) { el.innerHTML = '<div class="empty">Nenhum número declarado</div>'; return; }
  el.innerHTML = ids.map(id => {
    const s = sockets[id];
    const st = s.estado || 'conectando';
    const ocupado = st === 'conectando' || st === 'aguardando_qr';
    const rotuloBtn = st === 'conectado' ? 'Re-parear (QR novo)' : 'Gerar QR';
    let qr = '';
    if (st === 'aguardando_qr' && s.qr) {
      const resta = Math.max(0, Math.round((s.qrExpiraEm - Date.now()) / 1000));
      qr = '<div class="qr-box"><img src="' + s.qr + '" alt="QR"><div class="ttl" data-exp="' + s.qrExpiraEm + '">renova em ' + resta + 's</div></div>' +
        '<ol class="passos"><li>WhatsApp → ⋮ → Aparelhos conectados</li><li>Conectar aparelho</li><li>Aponte a câmera para o QR</li></ol>';
    } else if (st === 'conectando') {
      qr = '<div class="detalhe">⏳ ' + esc(s.detalhe || 'conectando...') + '</div>';
    }
    return '<div class="card">' +
      '<div class="card-head">' + sockBadgeHtml(id) + '<span class="id">Número ' + id + '</span>' +
        '<span class="num">' + esc(s.numero || '') + '</span>' +
        '<span class="estado estado-' + st + '" style="margin-left:auto">' + esc(ESTADO_LABEL[st] || st) + '</span>' +
      '</div>' +
      '<div class="detalhe">' + (s.grupos != null ? '👥 ' + s.grupos + ' grupo(s) · ' : '') +
        '<label style="cursor:pointer"><input type="checkbox" ' + (s.fila ? 'checked' : '') + (ocupado ? ' disabled' : '') +
        ' onchange="definirFila(' + id + ', this.checked)"> 🧵 fila de conversas (uma por vez)</label></div>' +
      (st !== 'conectando' ? '<div class="detalhe">' + esc(s.detalhe || '') + '</div>' : '') +
      qr +
      '<div class="acoes"><button class="btn ' + (st === 'conectado' ? 'btn-danger' : 'btn-primary') + '" ' + (ocupado ? 'disabled' : '') +
        ' onclick="gerarQr(' + id + ', &quot;' + st + '&quot;)">' + rotuloBtn + '</button>' +
        (id !== 1 ? '<button class="btn btn-danger" style="margin-left:auto" ' + (ocupado ? 'disabled' : '') +
          ' onclick="removerNumero(' + id + ', ' + (s.grupos || 0) + ')">🗑️ Remover</button>' : '') +
      '</div>' +
    '</div>';
  }).join('');
}

// Contador do QR: só o texto muda, sem re-render (o SSE já traz o QR novo).
setInterval(() => {
  document.querySelectorAll('.qr-box .ttl').forEach(t => {
    const resta = Math.max(0, Math.round((Number(t.dataset.exp) - Date.now()) / 1000));
    t.textContent = resta > 0 ? 'renova em ' + resta + 's' : 'renovando...';
  });
}, 1000);

function toggleNumeros() {
  document.getElementById('numeros').classList.toggle('aberta');
}

let _toastTimer = null;
function toast(msg, erro) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.style.borderColor = erro ? '#da3633' : '#30363d';
  t.style.display = 'block';
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { t.style.display = 'none'; }, 5000);
}

async function post(url) {
  const r = await fetch(url, { method: 'POST', headers: { 'X-Futebot': '1' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.erro || ('HTTP ' + r.status));
  return j;
}

async function adicionarNumero() {
  if (!confirm('Adicionar um número novo? Vai aparecer um QR para parear o próximo id.')) return;
  const b = document.getElementById('btn-add');
  b.disabled = true;
  try {
    const j = await post('/sockets/novo');
    toast('Pareando o número ' + (j.socketId || '') + ' — aguarde o QR.');
    document.getElementById('numeros').classList.add('aberta');
  } catch (e) { toast('Erro: ' + e.message, true); }
  finally { b.disabled = false; }
}

async function gerarQr(id, estado) {
  const aviso = estado === 'conectado'
    ? 'O número ' + id + ' está CONECTADO. Re-parear apaga a sessão atual e ele fica fora até você ler o QR novo. Continuar?'
    : 'Gerar um QR novo para o número ' + id + '? A sessão antiga (se houver) é descartada.';
  if (!confirm(aviso)) return;
  try {
    await post('/sockets/' + id + '/qr');
    toast('Pedindo QR para o número ' + id + '...');
  } catch (e) { toast('Erro: ' + e.message, true); }
}

async function removerNumero(id, grupos) {
  const aviso = 'Remover o número ' + id + '? Ele sai do ar e da lista de números (a sessão fica guardada no disco).' +
    (grupos ? '\\n\\n' + grupos + ' grupo(s) apontam para ele — a reconciliação migra para um número que esteja dentro do grupo.' : '');
  if (!confirm(aviso)) return;
  try {
    const j = await post('/sockets/' + id + '/remover');
    toast('Número ' + id + ' removido' + (j.orfaos ? ' — ' + j.orfaos + ' grupo(s) para migrar' : '') + '.');
  } catch (e) { toast('Erro: ' + e.message, true); }
}

async function definirFila(id, ligada) {
  try {
    await post('/sockets/' + id + '/fila/' + (ligada ? '1' : '0'));
    toast('Fila do número ' + id + (ligada ? ' ligada.' : ' desligada.'));
  } catch (e) { toast('Erro: ' + e.message, true); }
}

function renderCommands(list) {
  const el = document.getElementById('commands-list');
  if (!list.length) { el.innerHTML = '<div class="empty">Aguardando comandos...</div>'; return; }
  el.innerHTML = list.map((c, i) => {
    const resp = c.response ? '<div class="item-response">' + esc(c.response).replace(/\\n/g, '<br>') + '</div>' : '';
    const sockBadge = sockBadgeHtml(c.socketId || 1);
    return '<div class="item ' + (i === 0 ? 'new-item' : '') + '">' +
      '<div class="item-icon">' + cmdIcon(String(c.command)) + '</div>' +
      '<div class="item-body">' +
        '<div class="item-title">' + sockBadge + '<span class="tag tag-cmd">' + esc(c.command) + '</span> <span class="item-group">' + esc(c.groupName) + '</span></div>' +
        resp +
      '</div>' +
      '<div class="item-time">' + fmt(c.timestamp) + '</div>' +
    '</div>';
  }).join('');
}

function renderAlerts(list) {
  const el = document.getElementById('alerts-list');
  if (!list.length) { el.innerHTML = '<div class="empty">Aguardando alertas...</div>'; return; }
  el.innerHTML = list.map((a, i) => {
    const cfg = alertConfig[a.type] || { tag: 'tag-cmd', icon: '📢', label: esc(String(a.type).toUpperCase()) };
    return \`
      <div class="item \${i === 0 ? 'new-item' : ''}">
        <div class="item-icon">\${cfg.icon}</div>
        <div class="item-body">
          <div class="item-title"><span class="tag \${cfg.tag}">\${cfg.label}</span></div>
          <div class="item-sub">\${esc(a.description)}</div>
        </div>
        <div class="item-time">\${fmt(a.timestamp)}</div>
      </div>
    \`;
  }).join('');
}

function renderErrors(list) {
  const el = document.getElementById('errors-list');
  if (!list.length) { el.innerHTML = '<div class="empty">Nenhum erro</div>'; return; }
  el.innerHTML = list.map((e, i) => \`
    <div class="error-item \${i === 0 ? 'new-item' : ''}">
      <span class="error-time">\${fmt(e.timestamp)}</span>
      <span class="error-msg">\${esc(e.message)}</span>
    </div>
  \`).join('');
}

function renderPv(list) {
  const el = document.getElementById('pv-list');
  if (!list.length) { el.innerHTML = '<div class="empty">Nenhuma mensagem</div>'; return; }
  el.innerHTML = list.map((m, i) => \`
    <div class="pv-item \${i === 0 ? 'new-item' : ''}">
      <span class="pv-from">\${esc(m.from)}</span>
      <span class="pv-body">\${esc(m.body)}</span>
      <span class="pv-time">\${fmt(m.timestamp)}</span>
    </div>
  \`).join('');
}

function applySnapshot(data) {
  const nums = data.phoneNumbers || {};
  renderPhones(nums, data.sockets || {});
  renderNumeros(data.sockets || {});
  document.getElementById('groups').textContent = data.groupCount || 0;
  renderCommands(data.lastCommands || []);
  renderAlerts(data.alerts || []);
  renderErrors(data.errors || []);
  renderPv(data.pvMessages || []);
}

// SSE
const connStatus = document.getElementById('conn-status');
function connect() {
  const es = new EventSource('/events');
  es.onopen = () => { connStatus.textContent = '🟢 Conectado'; connStatus.style.color = '#3fb950'; };
  es.onmessage = e => { try { applySnapshot(JSON.parse(e.data)); } catch {} };
  es.onerror = () => {
    connStatus.textContent = '🔴 Reconectando...';
    connStatus.style.color = '#ff7b72';
    es.close();
    setTimeout(connect, 3000);
  };
}
connect();

// Snapshot inicial
fetch('/snapshot').then(r => r.json()).then(applySnapshot).catch(() => {});
</script>
</body>
</html>`;

// `acoes` vem do bot: { adicionarSocket(), gerarQr(id) }. As duas devolvem uma
// promessa que só resolve quando o pareamento termina (minutos) — a rota
// responde na hora e o progresso chega pelo SSE, como o resto do painel.
export function startDashboard(acoes = {}) {
    const app = express();

    // ── Senha (HTTP Basic) — DASHBOARD_SENHA no ambiente ─────────────────────
    // Vale para TODAS as rotas, inclusive o SSE e os POSTs de pareamento: o
    // painel troca sessão de WhatsApp, não pode ficar aberto na porta. O
    // navegador pede usuário/senha uma vez e reenvia sozinho nas demais
    // requisições (o usuário é livre; só a senha conta). Sem a variável o
    // painel recusa tudo — melhor trancado do que aberto por esquecimento.
    const SENHA = process.env.DASHBOARD_SENHA || '';
    if (!SENHA) console.warn('⚠️ DASHBOARD_SENHA não definida — o painel vai recusar acesso até você configurar.');
    // Compara os hashes (tamanho fixo): timingSafeEqual sozinho exige tamanhos
    // iguais, e checar o tamanho antes revelaria o comprimento da senha.
    const hash = (v) => createHash('sha256').update(String(v)).digest();
    const senhaConfere = (tentativa) => timingSafeEqual(hash(tentativa), hash(SENHA));

    // Cabeçalhos de proteção: o painel não pode ser embutido em outro site
    // (clickjacking) nem ter o tipo de conteúdo "adivinhado" pelo navegador.
    app.use((req, res, next) => {
        res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        next();
    });

    app.use((req, res, next) => {
        if (!SENHA) return res.status(503).type('text/plain').send('Painel bloqueado: defina DASHBOARD_SENHA no ambiente do bot e reinicie.');
        const [tipo, cred] = (req.headers.authorization || '').split(' ');
        if (tipo === 'Basic' && cred) {
            const senha = Buffer.from(cred, 'base64').toString('utf8').split(':').slice(1).join(':');
            if (senhaConfere(senha)) return next();
        }
        res.set('WWW-Authenticate', 'Basic realm="Futebot Dashboard", charset="UTF-8"');
        res.status(401).type('text/plain').send('Senha necessária.');
    });

    // CSRF: o navegador reenvia a senha Basic sozinho, inclusive num formulário
    // de OUTRO site que aponte para cá. Exigir um cabeçalho próprio barra isso:
    // site de fora não consegue enviá-lo sem a permissão de CORS, que não damos.
    app.use((req, res, next) => {
        if (req.method === 'POST' && req.get('X-Futebot') !== '1') {
            return res.status(403).json({ erro: 'requisição recusada' });
        }
        next();
    });

    app.get('/', (req, res) => res.send(HTML));

    const disparar = (res, nome, fn) => {
        if (typeof fn !== 'function') return res.status(501).json({ erro: `${nome} indisponível` });
        let p;
        try { p = Promise.resolve(fn()); }
        catch (e) { return res.status(400).json({ erro: e.message }); }
        // Erro imediato de validação (pareamento já em curso, id inválido)
        // chega em milissegundos; o resto é acompanhado pelo painel via SSE.
        const corrida = new Promise((resolve) => setTimeout(() => resolve(null), 300));
        Promise.race([p.then(r => ({ ok: true, r }), e => ({ ok: false, e })), corrida]).then((v) => {
            if (v && !v.ok) return res.status(400).json({ erro: v.e.message });
            res.status(202).json({ ok: true, ...(v?.r || {}) });
        });
        p.catch(e => console.error(`❌ [Painel] ${nome}: ${e.message}`));
    };

    app.post('/sockets/novo', (req, res) => disparar(res, 'adicionarSocket', acoes.adicionarSocket));
    app.post('/sockets/:id/qr', (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ erro: 'id inválido' });
        disparar(res, 'gerarQr', () => acoes.gerarQr(id));
    });

    // Remover e fila são rápidos: respondem com o resultado de verdade.
    const executar = async (res, nome, fn) => {
        if (typeof fn !== 'function') return res.status(501).json({ erro: `${nome} indisponível` });
        try { res.json({ ok: true, ...((await fn()) || {}) }); }
        catch (e) { res.status(400).json({ erro: e.message }); }
    };
    app.post('/sockets/:id/remover', (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ erro: 'id inválido' });
        executar(res, 'removerSocket', () => acoes.removerSocket(id));
    });
    app.post('/sockets/:id/fila/:ligada', (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || id < 1) return res.status(400).json({ erro: 'id inválido' });
        executar(res, 'definirFila', () => acoes.definirFila(id, req.params.ligada === '1'));
    });

    app.get('/snapshot', (req, res) => {
        res.json(getSnapshot());
    });

    app.get('/events', (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        // Envia snapshot imediato ao conectar
        res.write(`data: ${JSON.stringify(getSnapshot())}\n\n`);

        addSseClient(res);
        req.on('close', () => removeSseClient(res));
    });

    // Por padrão só aceita conexões do próprio computador. Num servidor, o
    // acesso é pelo túnel SSH (ver README). DASHBOARD_HOST=0.0.0.0 abre para a
    // rede — a senha trafega sem criptografia (HTTP), então só com firewall/HTTPS.
    const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
    app.listen(PORT, HOST, () => {
        console.log(`📊 Dashboard disponível em http://localhost:${PORT}` + (HOST === '127.0.0.1' ? '' : ` (aberto em ${HOST})`));
    });
}
