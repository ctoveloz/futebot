import { addError } from '../dashboard/estado.js';

// Espelha console.error no dashboard.
//
// A contagem de falhas de descriptografia que ficava aqui saiu: ela existia
// porque o libsignal do Baileys escrevia "Session error:" / "Failed to decrypt
// message" DIRETO no console, e raspar essas strings era a única forma de
// enxergar palpite perdido. O Zapo não escreve no console — emite o evento
// tipado `message_unavailable`, tratado em zapo/adapter.js, que ainda informa
// se o reenvio foi pedido. Distinguir "vai chegar" de "perdeu-se de vez" era
// impossível pela raspagem de log.
const _origError = console.error.bind(console);
console.error = (...args) => {
    _origError(...args);
    addError(args.map(a => (a instanceof Error ? a.message : String(a))).join(' '));
};

// A supressão de "Closing session:" / "Opening session:" saiu junto: eram
// logs do libsignal (dependência do Baileys) escritos direto no console.
// O Zapo roteia tudo pelo Logger, e passamos createNoopLogger().
const _origStdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str.startsWith('Closing session:') || str.startsWith('Opening session:')) return true;
    return _origStdoutWrite(chunk, ...rest);
};
