// Times da Série A do Brasileirão (lista estática para seguir por time)
const TIMES_SERIE_A = [
    { nome: 'Palmeiras',       slug: 'palmeiras' },
    { nome: 'Flamengo RJ',     slug: 'flamengo-rj' },
    { nome: 'Fluminense',      slug: 'fluminense' },
    { nome: 'Sao Paulo',       slug: 'sao-paulo' },
    { nome: 'Athletico-PR',    slug: 'athletico-pr' },
    { nome: 'Bahia',           slug: 'bahia' },
    { nome: 'Bragantino',      slug: 'bragantino' },
    { nome: 'Vasco',           slug: 'vasco' },
    { nome: 'Coritiba',        slug: 'coritiba' },
    { nome: 'Vitoria',         slug: 'vitoria' },
    { nome: 'Cruzeiro',        slug: 'cruzeiro' },
    { nome: 'Botafogo RJ',     slug: 'botafogo-rj' },
    { nome: 'Atletico-MG',     slug: 'atletico-mg' },
    { nome: 'Internacional',   slug: 'internacional' },
    { nome: 'Santos',          slug: 'santos' },
    { nome: 'Corinthians',     slug: 'corinthians' },
    { nome: 'Gremio',          slug: 'gremio' },
    { nome: 'Mirassol',        slug: 'mirassol' },
    { nome: 'Remo',            slug: 'remo' },
    { nome: 'Chapecoense-SC',  slug: 'chapecoense-sc' },
];

// ============================================================================
// MAPA DE TRADUÇÃO: PAÍSES (INGLÊS → PORTUGUÊS BR)
// ============================================================================
const COUNTRY_TRANSLATIONS = {
    // Europa
    'GERMANY': 'Alemanha',
    'ENGLAND': 'Inglaterra',
    'SPAIN': 'Espanha',
    'ITALY': 'Itália',
    'FRANCE': 'França',
    'PORTUGAL': 'Portugal',
    'NETHERLANDS': 'Holanda',
    'BELGIUM': 'Bélgica',
    'SCOTLAND': 'Escócia',
    'TURKEY': 'Turquia',
    'GREECE': 'Grécia',
    'RUSSIA': 'Rússia',
    'UKRAINE': 'Ucrânia',
    'POLAND': 'Polônia',
    'CZECH REPUBLIC': 'República Tcheca',
    'AUSTRIA': 'Áustria',
    'SWITZERLAND': 'Suíça',
    'DENMARK': 'Dinamarca',
    'SWEDEN': 'Suécia',
    'NORWAY': 'Noruega',
    'CROATIA': 'Croácia',
    'SERBIA': 'Sérvia',
    'ROMANIA': 'Romênia',
    'HUNGARY': 'Hungria',
    'SLOVAKIA': 'Eslováquia',
    'BULGARIA': 'Bulgária',

    // Américas
    'BRAZIL': 'Brasil',
    'ARGENTINA': 'Argentina',
    'URUGUAY': 'Uruguai',
    'CHILE': 'Chile',
    'COLOMBIA': 'Colômbia',
    'PERU': 'Peru',
    'PARAGUAY': 'Paraguai',
    'ECUADOR': 'Equador',
    'BOLIVIA': 'Bolívia',
    'VENEZUELA': 'Venezuela',
    'USA': 'Estados Unidos',
    'MEXICO': 'México',
    'CANADA': 'Canadá',
    'COSTA RICA': 'Costa Rica',

    // Ásia
    'JAPAN': 'Japão',
    'SOUTH KOREA': 'Coreia do Sul',
    'CHINA': 'China',
    'SAUDI ARABIA': 'Arábia Saudita',
    'UAE': 'Emirados Árabes',
    'QATAR': 'Catar',
    'IRAN': 'Irã',
    'IRAQ': 'Iraque',
    'INDIA': 'Índia',
    'THAILAND': 'Tailândia',
    'VIETNAM': 'Vietnã',
    'INDONESIA': 'Indonésia',
    'MALAYSIA': 'Malásia',

    // África
    'SOUTH AFRICA': 'África do Sul',
    'EGYPT': 'Egito',
    'MOROCCO': 'Marrocos',
    'ALGERIA': 'Argélia',
    'TUNISIA': 'Tunísia',
    'NIGERIA': 'Nigéria',
    'GHANA': 'Gana',
    'CAMEROON': 'Camarões',
    'SENEGAL': 'Senegal',
    'IVORY COAST': 'Costa do Marfim',

    // Oceania
    'AUSTRALIA': 'Austrália',
    'NEW ZEALAND': 'Nova Zelândia',

    // Competições Internacionais
    'EUROPE': 'Europa',
    'WORLD': 'Mundial',
    'ASIA': 'Ásia',
    'AFRICA': 'África',
    'SOUTH AMERICA': 'América do Sul',
    'NORTH AMERICA': 'América do Norte',

    // Outros
    'NORTHERN IRELAND': 'Irlanda do Norte',
    'REPUBLIC OF IRELAND': 'Irlanda',
    'WALES': 'País de Gales',
    'ISRAEL': 'Israel'
};

/**
 * Traduz nome do país de inglês para português
 * @param {string} countryEN - Nome do país em inglês (ex: "GERMANY")
 * @returns {string} Nome do país em português (ex: "Alemanha") ou original se não encontrar
 */
function traduzirPais(countryEN) {
    if (!countryEN) return '';
    const countryUpper = countryEN.toUpperCase().trim();
    return COUNTRY_TRANSLATIONS[countryUpper] || countryEN;
}

/**
 * Busca o nome em inglês a partir do português
 * @param {string} countryPT - Nome do país em português (ex: "Alemanha")
 * @returns {string} Nome do país em inglês (ex: "GERMANY") ou original se não encontrar
 */

// ============================================================================
// MAPA DE TRADUÇÃO: SELEÇÕES DA COPA (nome FlashScore EN → PT-BR)
// Usado APENAS para exibição nas mensagens (pré-jogo, gol, fim, palpites).
// Os nomes internos (chaves de palpite, ranking, busca de jogo, IDs de controle)
// permanecem SEMPRE em inglês — a tradução é aplicada só na renderização e
// revertida na leitura do !placar. Assim os rankings não são afetados.
// ============================================================================
const TIMES_TRANSLATIONS = {
    'Czech Republic': 'República Tcheca',
    'Mexico': 'México',
    'South Africa': 'África do Sul',
    'South Korea': 'Coreia do Sul',
    'Switzerland': 'Suíça',
    'Bosnia & Herzegovina': 'Bósnia e Herzegovina',
    'Canada': 'Canadá',
    'Qatar': 'Catar',
    'Scotland': 'Escócia',
    'Brazil': 'Brasil',
    'Haiti': 'Haiti',
    'Morocco': 'Marrocos',
    'Turkey': 'Turquia',
    'Paraguay': 'Paraguai',
    'USA': 'Estados Unidos',
    'Australia': 'Austrália',
    'Germany': 'Alemanha',
    'Ecuador': 'Equador',
    'Ivory Coast': 'Costa do Marfim',
    'Curacao': 'Curaçao',
    'Sweden': 'Suécia',
    'Netherlands': 'Holanda',
    'Tunisia': 'Tunísia',
    'Japan': 'Japão',
    'Belgium': 'Bélgica',
    'Egypt': 'Egito',
    'Iran': 'Irã',
    'New Zealand': 'Nova Zelândia',
    'Spain': 'Espanha',
    'Uruguay': 'Uruguai',
    'Cape Verde': 'Cabo Verde',
    'Saudi Arabia': 'Arábia Saudita',
    'France': 'França',
    'Norway': 'Noruega',
    'Senegal': 'Senegal',
    'Iraq': 'Iraque',
    'Austria': 'Áustria',
    'Argentina': 'Argentina',
    'Algeria': 'Argélia',
    'Jordan': 'Jordânia',
    'Portugal': 'Portugal',
    'Colombia': 'Colômbia',
    'D.R. Congo': 'R.D. Congo',
    'Uzbekistan': 'Uzbequistão',
    'Croatia': 'Croácia',
    'England': 'Inglaterra',
    'Ghana': 'Gana',
    'Panama': 'Panamá',
    // UEFA — seleções que não apareceram na Copa e ficavam em inglês nas
    // Eliminatórias. Só entra quem muda de nome em PT: Malta, Andorra, Kosovo,
    // Gibraltar, San Marino, Montenegro, Israel e Liechtenstein se escrevem
    // igual, e mapear nome para ele mesmo só engorda o mapa reverso.
    'Italy': 'Itália',
    'Greece': 'Grécia',
    'Serbia': 'Sérvia',
    'Denmark': 'Dinamarca',
    'Wales': 'País de Gales',
    'North Macedonia': 'Macedônia do Norte',
    'Slovenia': 'Eslovênia',
    'Northern Ireland': 'Irlanda do Norte',
    'Ukraine': 'Ucrânia',
    'Hungary': 'Hungria',
    'Georgia': 'Geórgia',
    'Ireland': 'Irlanda',
    'Poland': 'Polônia',
    'Romania': 'Romênia',
    'Albania': 'Albânia',
    'Belarus': 'Bielorrússia',
    'Finland': 'Finlândia',
    'Armenia': 'Armênia',
    'Latvia': 'Letônia',
    'Cyprus': 'Chipre',
    'Slovakia': 'Eslováquia',
    'Moldova': 'Moldávia',
    'Faroe Islands': 'Ilhas Faroe',
    'Kazakhstan': 'Cazaquistão',
    'Estonia': 'Estônia',
    'Iceland': 'Islândia',
    'Bulgaria': 'Bulgária',
    'Luxembourg': 'Luxemburgo',
    'Lithuania': 'Lituânia',
    'Azerbaijan': 'Azerbaijão',
};

// Mapa reverso PT-BR → EN, para reconverter o nome lido da mensagem citada
// (INFO PRÉ-JOGO) de volta para o identificador interno em inglês no !placar.
const TIMES_TRANSLATIONS_REVERSE = Object.fromEntries(
    Object.entries(TIMES_TRANSLATIONS).map(([en, pt]) => [pt, en])
);

/**
 * Traduz o nome de uma seleção para exibição (EN → PT-BR).
 * Devolve o nome original se não houver tradução — clubes e outros
 * campeonatos não são afetados.
 */
const traduzirTime = (nome) => {
    if (!nome) return nome;
    return TIMES_TRANSLATIONS[nome.trim()] || nome;
};

/**
 * Reverte um nome traduzido de volta para o original em inglês (PT-BR → EN).
 * Usado ao ler os times da mensagem de INFO PRÉ-JOGO citada no !placar,
 * garantindo que a busca do jogo e a chave de palpite permaneçam em inglês.
 */
const reverterTime = (nome) => {
    if (!nome) return nome;
    return TIMES_TRANSLATIONS_REVERSE[nome.trim()] || nome;
};

// ============================================================================
// BANDEIRA DA NACIONALIDADE (ex.: árbitro "Sampaio W. (Bra)" → 🇧🇷)
// O FlashScore usa código de 3 letras na nacionalidade. Mapeamos esse código
// para ISO alpha-2 e geramos o emoji a partir dos "regional indicators".
// ============================================================================
const COD_PAIS_ISO = {
    // América do Sul / Central / Norte
    bra: 'BR', arg: 'AR', uru: 'UY', par: 'PY', chi: 'CL', col: 'CO', per: 'PE',
    ecu: 'EC', bol: 'BO', ven: 'VE', mex: 'MX', usa: 'US', can: 'CA', cri: 'CR',
    crc: 'CR', hon: 'HN', pan: 'PA', slv: 'SV', gua: 'GT', gtm: 'GT', jam: 'JM',
    hai: 'HT', cuw: 'CW', cur: 'CW', tri: 'TT',
    // Europa
    esp: 'ES', ita: 'IT', ger: 'DE', fra: 'FR', por: 'PT', ned: 'NL', hol: 'NL',
    bel: 'BE', sui: 'CH', swi: 'CH', aut: 'AT', cro: 'HR', srb: 'RS', pol: 'PL',
    rou: 'RO', rom: 'RO', cze: 'CZ', svk: 'SK', slo: 'SI', svn: 'SI', gre: 'GR',
    tur: 'TR', rus: 'RU', ukr: 'UA', swe: 'SE', nor: 'NO', den: 'DK', fin: 'FI',
    isl: 'IS', irl: 'IE', hun: 'HU', bul: 'BG', bih: 'BA', mkd: 'MK', alb: 'AL',
    cyp: 'CY', mlt: 'MT', lux: 'LU', geo: 'GE', arm: 'AM', aze: 'AZ', kaz: 'KZ',
    isr: 'IL', eng: '_ENG', sco: '_SCO', wal: '_WAL', nir: '_NIR',
    // África
    egy: 'EG', mar: 'MA', mor: 'MA', tun: 'TN', alg: 'DZ', sen: 'SN', cmr: 'CM',
    cmm: 'CM', nga: 'NG', nig: 'NG', gha: 'GH', civ: 'CI', rsa: 'ZA', saf: 'ZA',
    mli: 'ML', bfa: 'BF', cgo: 'CG', cod: 'CD', cpv: 'CV', gab: 'GA', gui: 'GN',
    zam: 'ZM', ang: 'AO', moz: 'MZ', ken: 'KE', uga: 'UG', sud: 'SD', eth: 'ET',
    gam: 'GM', mtn: 'MR', mad: 'MG', zim: 'ZW', bot: 'BW', nam: 'NA', rwa: 'RW',
    // Ásia / Oceania
    jpn: 'JP', kor: 'KR', aus: 'AU', irn: 'IR', irq: 'IQ', ksa: 'SA', sau: 'SA',
    qat: 'QA', uae: 'AE', jor: 'JO', uzb: 'UZ', chn: 'CN', tha: 'TH', vie: 'VN',
    idn: 'ID', mas: 'MY', mys: 'MY', ind: 'IN', nzl: 'NZ', leb: 'LB', syr: 'SY',
    kuw: 'KW', omn: 'OM', bhr: 'BH', yem: 'YE', kgz: 'KG', tjk: 'TJ', tkm: 'TM',
};

// Converte ISO alpha-2 em emoji de bandeira. Inglaterra/Escócia/País de Gales
// e Irlanda do Norte usam as bandeiras de subdivisão dedicadas.
const isoParaEmoji = (iso) => {
    if (iso === '_ENG') return '🏴󠁧󠁢󠁥󠁮󠁧󠁿';
    if (iso === '_SCO') return '🏴󠁧󠁢󠁳󠁣󠁴󠁿';
    if (iso === '_WAL') return '🏴󠁧󠁢󠁷󠁬󠁳󠁿';
    if (iso === '_NIR') return '🇬🇧';
    if (!iso || iso.length !== 2) return '';
    const base = 0x1F1E6; // 🇦
    return String.fromCodePoint(base + iso.charCodeAt(0) - 65, base + iso.charCodeAt(1) - 65);
};

// Emoji da bandeira a partir do código de país do FlashScore (ex.: "Bra" → 🇧🇷).
// Retorna '' se o código for desconhecido (nesse caso não anexa bandeira).
const bandeiraDoCodigo = (cod) => {
    if (!cod) return '';
    const iso = COD_PAIS_ISO[String(cod).trim().toLowerCase()];
    return iso ? isoParaEmoji(iso) : '';
};

/**
 * Traduz nomes de campeonatos específicos para português
 * @param {string} campeonato - Nome do campeonato em inglês
 * @returns {string} Nome do campeonato em português (se houver tradução) ou original
 */
function traduzirCampeonato(campeonato) {
    const traducoes = {
        'World Cup': 'Copa do Mundo',
        'World Championship': 'Copa do Mundo',
        'Champions League': 'Liga dos Campeões',
        'Europa League': 'Liga Europa',
        'Copa Libertadores': 'Libertadores',
        'Copa Sudamericana': 'Sul-Americana'
    };
    return traducoes[campeonato] || campeonato;
}

export { TIMES_SERIE_A, COUNTRY_TRANSLATIONS, traduzirPais, TIMES_TRANSLATIONS, TIMES_TRANSLATIONS_REVERSE, traduzirTime, reverterTime, COD_PAIS_ISO, isoParaEmoji, bandeiraDoCodigo, traduzirCampeonato };
