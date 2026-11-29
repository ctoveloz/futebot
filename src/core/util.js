const getRandomDelay = () => {
    const r = (Math.random() + Math.random()) / 2; // distribuição concentrada no meio, mais humano
    return Math.floor(r * (1500 - 400 + 1)) + 400; // range 400–1500ms
};

// Espaçamento entre grupos num fan-out. Os caminhos de RESPOSTA já usavam
// getRandomDelay; os de BROADCAST usavam constantes fixas (1500 / 2000 ms), e
// N grupos recebendo a mesma mensagem em intervalos idênticos é justamente o
// formato que um detector de broadcast procura.
//
// A MÉDIA é preservada de propósito: o agendamento do pré-jogo assume um
// orçamento de tempo (~2s/grupo), então mexer na média atrasaria alerta. O que
// muda é a forma — 0,6× a 1,4× da base, triangular como o getRandomDelay.
// Pior caso de 20 grupos: ~56s em vez de 40s.
const jitterEntreGrupos = (baseMs) => {
    const r = (Math.random() + Math.random()) / 2;
    return Math.round(baseMs * (0.6 + r * 0.8));
};

const typingDelay = (content = '') => {
    const base = 800;
    const msPerChar = 28;
    const computed = base + content.length * msPerChar;
    const capped = Math.min(computed, 4000);
    const jitter = (Math.random() - 0.5) * 400;
    return new Promise(r => setTimeout(r, Math.max(800, capped + jitter)));
};

function delay(time) {
    return new Promise(resolve => setTimeout(resolve, time));
}

export { getRandomDelay, jitterEntreGrupos, typingDelay, delay };
