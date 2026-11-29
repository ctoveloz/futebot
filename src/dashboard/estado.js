// shared-data.js — store em memória compartilhado entre o bot e o dashboard
// O bot importa as funções de escrita, o dashboard lê via getSnapshot()

const MAX = 100;

const store = {
    // socketId -> número exibido no cabeçalho. Preenchido em declararSockets()
    // pelo boot — a quantidade de números não é mais fixa.
    phoneNumbers: {},
    // socketId -> { estado, detalhe, numero, fila, qr, qrExpiraEm, atualizadoEm }
    // estado: 'conectando' | 'aguardando_qr' | 'conectado' | 'reconectando' | 'fora' | 'desativado'
    sockets: {},
    groupCount: 0,
    lastCommands: [],  // { groupId, groupName, command, socketId, timestamp }
    alerts: [],        // { type, description, timestamp }
    pvMessages: [],    // { from, body, timestamp }
    errors: [],        // { message, timestamp }
    sseClients: [],    // response objects do SSE
};

function broadcast() {
    const snapshot = getSnapshot();
    const payload = `data: ${JSON.stringify(snapshot)}\n\n`;
    store.sseClients = store.sseClients.filter(res => {
        try { res.write(payload); return true; } catch (_e) { return false; }
    });
}

export function setPhoneNumber(num, socketId = 1) {
    store.phoneNumbers[socketId] = num;
    if (store.sockets[socketId]) store.sockets[socketId].numero = num;
    broadcast();
}

// Lista inicial: quais números existem e quais sobem nesta execução.
export function declararSockets(ids, { ativos = ids, fila = [] } = {}) {
    for (const id of ids) {
        const ativo = ativos.includes(id);
        store.phoneNumbers[id] ??= ativo ? 'Conectando...' : '—';
        store.sockets[id] = {
            estado: ativo ? 'conectando' : 'desativado',
            detalhe: ativo ? '' : 'fora desta execução (SOCKETS)',
            numero: null, fila: fila.includes(id),
            qr: null, qrExpiraEm: null, atualizadoEm: Date.now(),
            ...(store.sockets[id] || {}),
        };
    }
    broadcast();
}

// Transição de estado de um número. Qualquer estado que não seja
// 'aguardando_qr' descarta o QR — ele já não vale.
export function setSocketEstado(socketId, estado, detalhe = '') {
    const s = (store.sockets[socketId] ||= { numero: null, fila: false, qr: null, qrExpiraEm: null });
    s.estado = estado;
    s.detalhe = detalhe || '';
    s.atualizadoEm = Date.now();
    if (estado !== 'aguardando_qr') { s.qr = null; s.qrExpiraEm = null; }
    broadcast();
}

export function setSocketQr(socketId, dataUrl, ttlMs) {
    const s = (store.sockets[socketId] ||= { numero: null, fila: false });
    s.estado = 'aguardando_qr';
    s.qr = dataUrl;
    s.qrExpiraEm = Date.now() + (ttlMs || 20000);
    s.atualizadoEm = Date.now();
    broadcast();
}

export function setSocketFila(socketId, fila) {
    if (store.sockets[socketId]) { store.sockets[socketId].fila = !!fila; broadcast(); }
}

export function getSocketsEstado() {
    return JSON.parse(JSON.stringify(store.sockets));
}

export function setGroupCount(count, porSocket = null) {
    store.groupCount = count;
    if (porSocket) {
        for (const s of Object.values(store.sockets)) s.grupos = 0;
        for (const [id, n] of Object.entries(porSocket)) {
            if (store.sockets[id]) store.sockets[id].grupos = n;
        }
    }
    broadcast();
}

export function removerSocket(socketId) {
    delete store.sockets[socketId];
    delete store.phoneNumbers[socketId];
    broadcast();
}

export function addCommand(groupId, groupName, command, socketId = 1) {
    store.lastCommands.unshift({ groupId, groupName: groupName || groupId, command, socketId, response: null, timestamp: Date.now() });
    if (store.lastCommands.length > MAX) store.lastCommands.length = MAX;
    broadcast();
}

export function updateCommandResponse(groupId, response) {
    // Atualiza a resposta do comando mais recente desse grupo (dentro de 10s)
    const agora = Date.now();
    const cmd = store.lastCommands.find(c => c.groupId === groupId && agora - c.timestamp < 10000);
    if (cmd && !cmd.response) {
        cmd.response = String(response).slice(0, 400);
        broadcast();
    }
}

export function addAlert(type, description) {
    store.alerts.unshift({ type, description, timestamp: Date.now() });
    if (store.alerts.length > MAX) store.alerts.length = MAX;
    broadcast();
}

export function addPvMessage(from, body) {
    store.pvMessages.unshift({ from, body, timestamp: Date.now() });
    if (store.pvMessages.length > 50) store.pvMessages.length = 50;
    broadcast();
}

export function addError(message) {
    store.errors.unshift({ message: String(message), timestamp: Date.now() });
    if (store.errors.length > MAX) store.errors.length = MAX;
    broadcast();
}

export function addSseClient(res) {
    store.sseClients.push(res);
}

export function removeSseClient(res) {
    store.sseClients = store.sseClients.filter(c => c !== res);
}

export function getSnapshot() {
    return {
        phoneNumbers: { ...store.phoneNumbers },
        sockets: getSocketsEstado(),
        groupCount: store.groupCount,
        lastCommands: store.lastCommands.slice(0, MAX),
        alerts: store.alerts.slice(0, MAX),
        pvMessages: store.pvMessages.slice(0, 50),
        errors: store.errors.slice(0, MAX),
    };
}
