const crypto = require('crypto');

const formatadorIsoBRT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
});

function formatarTimestampAFD(data) {
    const parts = formatadorIsoBRT.formatToParts(new Date(data));
    const get = (t) => parts.find(p => p.type === t)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}-0300`;
}

function somenteDigitos(texto) {
    return String(texto || '').replace(/\D/g, '');
}

function sanitizarAscii(texto, tamanho) {
    const limpo = String(texto || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^\x20-\x7E]/g, ' ')
        .trim();
    return limpo.slice(0, tamanho).padEnd(tamanho, ' ');
}

function padZero(valor, tamanho) {
    return String(valor ?? '').slice(0, tamanho).padStart(tamanho, '0');
}

// Gera Arquivo Fonte de Dados (AFD) no padrão REP-P (Portaria 671/MTP, registro tipo 7).
function gerarArquivoAFD({ empresa, registros, dataInicio, dataFim }) {
    const linhas = [];
    const agoraIso = formatarTimestampAFD(new Date());

    const cnpjLimpo = somenteDigitos(empresa?.cnpj);
    const tipoIdEmpregador = cnpjLimpo.length === 11 ? '2' : '1';
    const idEmpregador = padZero(cnpjLimpo, 14);
    const cnoCaepf = padZero('', 14);
    const razaoSocial = sanitizarAscii(empresa?.nome || 'EMPRESA', 150);
    const numeroRegistroInpi = padZero('', 17);

    const header = [
        '000000000',
        '1',
        tipoIdEmpregador,
        idEmpregador,
        cnoCaepf,
        razaoSocial,
        numeroRegistroInpi,
        dataInicio,
        dataFim,
        agoraIso,
        '003',
        '1',
        padZero('', 14),
        sanitizarAscii('CHRONOS-REPP', 30)
    ].join('');
    linhas.push(header);

    const ordenados = [...(registros || [])].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
    let hashAnterior = '0'.repeat(64);
    let nsr = 0;

    for (const r of ordenados) {
        nsr += 1;
        const nsrStr = padZero(nsr, 9);
        const dtMarcacao = formatarTimestampAFD(r.timestamp);
        const dtGravacao = formatarTimestampAFD(r.createdAt || r.timestamp);
        const idColaborador = padZero(r.userId || 0, 12);
        const coletor = '01';
        const fonteHash = `${hashAnterior}|${nsrStr}|${dtMarcacao}|${idColaborador}|${r.tipo}|${r.protocolo || ''}`;
        const hashRegistro = crypto.createHash('sha256').update(fonteHash).digest('hex');
        hashAnterior = hashRegistro;

        linhas.push(`${nsrStr}7${dtMarcacao}${idColaborador}${dtGravacao}${coletor}${hashRegistro}`);
    }

    const trailer = [
        '999999999',
        padZero(0, 9),
        padZero(0, 9),
        padZero(0, 9),
        padZero(0, 9),
        padZero(0, 9),
        padZero(nsr, 9),
        '9'
    ].join('');
    linhas.push(trailer);

    return linhas.join('\r\n') + '\r\n';
}

module.exports = {
    gerarArquivoAFD
};
