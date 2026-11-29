const COMMANDS = {
    MENU: '!menu',
    ADD_CAMP: '!add-camp ', // Adiciona campeonato pelo número
    DEL_CAMP: '!del-camp ', // Remove campeonato pelo número
    REGISTRADOS: '!registrados', // Lista campeonatos e times seguidos pelo grupo
    CAMP_DISPONIVEIS: '!campeonatos', // Lista campeonatos pinned no FlashScore
    ADD_ILIMITADO: '!add-ilimitado ', // Super admin: adiciona grupo ilimitado
    REMOVE_ILIMITADO: '!remove-ilimitado ', // Super admin: remove grupo ilimitado
    LISTAR_ILIMITADOS: '!listar-ilimitados', // Super admin: lista grupos ilimitados
    PALPITE: '!placar ', // Registrar palpite de placar (responder msg INFO PRÉ-JOGO)
    RANKING: '!ranking', // Mostrar ranking de palpites do grupo
    RANKING_GERAL: '!rank-geral', // Ranking geral de acertos por grupo
    RANKING_COPA: '!rank-copa', // Ranking exclusivo do campeonato principal (Copa)
    ESTAT: '!estat', // Estatística agregada da última rodada da Copa
    INFO: '!info ', // Buscar informações de um time no FlashScore
    TIMES: '!times', // Lista times da Série A disponíveis para seguir
    ADD_TIME: '!add-time ', // Segue time(s) da Série A por número
    DEL_TIME: '!del-time ', // Para de seguir time(s) da Série A
    PENALTI: '.penalti', // Cobra pênalti contra outro membro (marcado na mensagem)
    XP: '!xp', // Ranking de XP do grupo (um só, não por joguinho). Aceita .xp
};

// ============================================================================
// NORMALIZAÇÃO DO CORPO DA MENSAGEM
// ----------------------------------------------------------------------------
// Comando digitado no celular quase nunca chega "limpo":
//  • o teclado do iOS capitaliza depois de pontuação → "!Menu";
//  • copiar/colar e o autocompletar deixam espaço à direita → "!menu ";
//  • texto com emoji/negrito vem com marcas de direção invisíveis (U+200E &
//    cia.) que não aparecem na tela mas quebram qualquer comparação ===.
// Como o dispatch usa `body === '!menu'`, qualquer um desses fazia o bot
// simplesmente não responder — sem erro, sem log. Daí o "às vezes não responde".
// ============================================================================
const _limparInvisiveis = (texto) =>
    String(texto || '')
        // Marcas de direcao e zero-width que o teclado insere junto de emoji.
        // Escritas como escape de proposito: sao invisiveis no editor e uma
        // edicao futura apagaria uma delas sem ninguem perceber.
        // Fora da lista: \u200D (ZWJ) e \u200C — costuram emoji composto
        // (familia, profissoes); remove-los quebraria o texto do !todos.
        .replace(/[\u200B\u200E\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
        .replace(/\u00A0/g, ' ') // espaco nao-quebravel -> espaco comum
        .trim();

// Tira as marcas de formatação do WhatsApp que grudam no comando.
// Motivo concreto: a WelcomeMessage manda "digite *`!menu`*". Quem copia essa
// palavra da própria mensagem (long-press → copiar) cola os marcadores junto —
// chega "`!menu`" ou "*`!menu`*", que === '!menu' rejeita. O usuário jura que
// digitou !menu, o bot fica mudo e não sobra nada no log.
// Também aceita espaço depois do prefixo ("! menu"), que o corretor do teclado
// insere sozinho depois de pontuação.
const _desmarcarComando = (texto) => {
    const limpo = _limparInvisiveis(texto);
    // Marcadores só saem de um token ÚNICO ("*`!menu`*"). Numa mensagem com
    // espaço a formatação é do usuário: tirar o "*" final estragaria o texto de
    // um "!todos *Promoção*", que vai para todos os grupos exatamente como veio.
    const semMarca = /\s/.test(limpo)
        ? limpo
        : limpo.replace(/^[*_~`]+/, '').replace(/[*_~`]+$/, '');
    const candidato = semMarca.replace(/^([!.])\s+/, '$1').trim(); // "! menu" -> "!menu"
    // Só assume a versão limpa se ela virou comando de verdade; caso contrário a
    // conversa comum segue chegando byte a byte como o usuário escreveu.
    return /^[!.]/.test(candidato) ? candidato : limpo;
};

const _normalizarComando = (texto) => _desmarcarComando(texto).toLowerCase();

// Comparação de comando: tolerante a caixa, formatação e sobras de espaço.
const ehComando = (body, cmd) =>
    _normalizarComando(body) === cmd.trim().toLowerCase();

// Prefixo de comando (ex.: '!add-time 3'). Aceita tanto "!add-time 3" quanto
// "!add-time  3"; o argumento continua sendo lido pelo chamador.
const comecaComComando = (body, cmd) =>
    _normalizarComando(body).startsWith(cmd.toLowerCase());

// _contextInfoDe saiu: o Zapo exporta getContextInfo, usado em zapo/adapter.js.

const MESSAGES = {
    MENU_HEADER: ``,
    WELCOME_MESSAGE: "Olá a todos! Sou o novo bot do grupo. Estou aqui para ajudar e interagir com vocês."
};

// Verifica se o autor da mensagem é admin do grupo usando os participantes
// já resolvidos em message.chat (populado em adaptarMensagem com dados frescos
// do groupMetadataCache, que é invalidado a cada group-participants.update).
// Não usa cache adicional para garantir que promoções recentes sejam detectadas.
const isGroupAdmin = (message) => {
    const participants =
        message.chat?.groupMetadata?.participants ||
        message.chat?.participants ||
        [];
    const sender = participants.find(
        p => p.id._serialized === message.author || p.id === message.author
    );
    return !!(sender && (sender.isAdmin || sender.isSuperAdmin));
};

export { COMMANDS, _limparInvisiveis, _desmarcarComando, _normalizarComando, ehComando, comecaComComando, MESSAGES, isGroupAdmin };
