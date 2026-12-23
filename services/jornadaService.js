const crypto = require('crypto');

const DIAS_SEMANA = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

const formatadorDataBRT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

const formatadorHoraBRT = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
});

function formatarDataISO(data) {
    const parts = formatadorDataBRT.formatToParts(new Date(data));
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    return `${year}-${month}-${day}`;
}

function extrairMinutosLocaisBRT(data) {
    const parts = formatadorHoraBRT.formatToParts(new Date(data));
    const hour = parseInt(parts.find(p => p.type === 'hour').value, 10);
    const minute = parseInt(parts.find(p => p.type === 'minute').value, 10);
    return (hour * 60) + minute;
}

function obterDiaAnteriorISO(diaStr) {
    const d = new Date(`${diaStr}T12:00:00-03:00`);
    d.setDate(d.getDate() - 1);
    return formatarDataISO(d);
}

function gerarProtocoloPonto({ userId, empresaId, tipo, timestamp }) {
    const ts = new Date(timestamp || Date.now());
    const dataCompacta = formatarDataISO(ts).replace(/-/g, '');
    const nonce = crypto.randomBytes(6).toString('hex');
    const hash = crypto
        .createHash('sha256')
        .update(`${userId}|${empresaId || 0}|${tipo}|${ts.toISOString()}|${nonce}`)
        .digest('hex')
        .slice(0, 12)
        .toUpperCase();
    return `CHR-${dataCompacta}-${hash}`;
}

function formatarMsParaHorasMinutos(ms) {
    if (ms <= 0) return '00h 00m';
    const horas = Math.floor(ms / 3600000);
    const minutos = Math.floor((ms % 3600000) / 60000);
    return `${horas.toString().padStart(2, '0')}h ${minutos.toString().padStart(2, '0')}m`;
}

function formatarMinutosParaHorasMinutos(totalMin) {
    if (totalMin <= 0) return '00h 00m';
    const horas = Math.floor(totalMin / 60);
    const minutos = totalMin % 60;
    return `${horas.toString().padStart(2, '0')}h ${minutos.toString().padStart(2, '0')}m`;
}

function formatarSaldoMinutos(saldoMin) {
    const sinal = saldoMin >= 0 ? '+' : '-';
    const absMin = Math.abs(saldoMin);
    const horas = Math.floor(absMin / 60).toString().padStart(2, '0');
    const minutos = (absMin % 60).toString().padStart(2, '0');
    return `${sinal}${horas}h ${minutos}m`;
}

function calcularHorasTrabalhadas(registros) {
    const registrosDoDia = registros || [];
    const entrada = registrosDoDia.find(r => r.tipo === 'Entrada');
    const saidaAlmoco = registrosDoDia.find(r => r.tipo === 'Saida Almoço');
    const voltaAlmoco = registrosDoDia.find(r => r.tipo === 'Volta Almoço');
    const saida = registrosDoDia.find(r => r.tipo === 'Saida');

    if (!entrada) return '00h 00m';
    if (!saida && !voltaAlmoco && !saidaAlmoco) return 'Jornada em aberto';

    let totalTrabalhadoMs = 0;
    const agora = new Date();
    const entradaTimestamp = new Date(entrada.timestamp);

    if (saidaAlmoco) {
        totalTrabalhadoMs += (new Date(saidaAlmoco.timestamp) - entradaTimestamp);
        if (voltaAlmoco) {
            const voltaAlmocoTimestamp = new Date(voltaAlmoco.timestamp);
            if (saida) {
                totalTrabalhadoMs += (new Date(saida.timestamp) - voltaAlmocoTimestamp);
            } else {
                totalTrabalhadoMs += (agora - voltaAlmocoTimestamp);
                return formatarMsParaHorasMinutos(totalTrabalhadoMs) + ' (parcial)';
            }
        }
        return formatarMsParaHorasMinutos(totalTrabalhadoMs);
    }

    if (saida) {
        totalTrabalhadoMs = (new Date(saida.timestamp) - entradaTimestamp);
        return formatarMsParaHorasMinutos(totalTrabalhadoMs);
    }

    totalTrabalhadoMs = (agora - entradaTimestamp);
    return formatarMsParaHorasMinutos(totalTrabalhadoMs) + ' (parcial)';
}

function getHorarioExpediente(usuario) {
    return {
        entrada: usuario.horarioEntrada || '09:00:00',
        saida: usuario.horarioSaida || '18:00:00'
    };
}

function ehTurnoNoturno(usuario) {
    const exp = getHorarioExpediente(usuario);
    const [hE, mE] = exp.entrada.split(':').map(Number);
    const [hS, mS] = exp.saida.split(':').map(Number);
    if ([hE, mE, hS, mS].some(Number.isNaN)) return false;
    return ((hS * 60) + mS) < ((hE * 60) + mE);
}

function estaDeFeriasNoDia(ferias, userId, diaStr) {
    if (!Array.isArray(ferias) || ferias.length === 0) return false;
    const diaNormalizado = new Date(`${diaStr}T12:00:00-03:00`);

    return ferias.some((f) => {
        if (f.userId !== userId) return false;
        const inicio = new Date(`${f.dataInicio}T00:00:00-03:00`);
        const fim = new Date(`${f.dataFim}T23:59:59-03:00`);
        return diaNormalizado >= inicio && diaNormalizado <= fim;
    });
}

function calcularJornadaDiariaMinutos(usuario, duracaoAlmoco = 60) {
    const expediente = getHorarioExpediente(usuario);
    const [hE, mE] = expediente.entrada.split(':').map(Number);
    const [hS, mS] = expediente.saida.split(':').map(Number);
    if ([hE, mE, hS, mS].some(Number.isNaN)) return null;

    const entradaMin = (hE * 60) + mE;
    let saidaMin = (hS * 60) + mS;
    if (saidaMin < entradaMin) {
        saidaMin += 1440;
    }
    return (saidaMin - entradaMin) - duracaoAlmoco;
}

function extrairMinutosTrabalhados(horasTrabalhadas) {
    if (!horasTrabalhadas || horasTrabalhadas.includes('Jornada em aberto') || horasTrabalhadas.includes('(parcial)')) {
        return null;
    }
    const match = horasTrabalhadas.match(/(\d+)h (\d{2})m/);
    if (!match) return null;
    return (parseInt(match[1], 10) * 60) + parseInt(match[2], 10);
}

function agruparRegistrosPorDia(registros, userId, usuario = null) {
    const mapa = new Map();
    const doUsuario = (registros || [])
        .filter(r => r.userId === userId)
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    const noturno = usuario ? ehTurnoNoturno(usuario) : false;
    let limiteMadrugadaMin = 720;
    if (noturno) {
        const exp = getHorarioExpediente(usuario);
        const [hS, mS] = exp.saida.split(':').map(Number);
        limiteMadrugadaMin = Math.min(((hS * 60) + mS) + 240, 720);
    }

    let diaTurnoNoturnoAberto = null;

    for (const r of doUsuario) {
        const diaStr = formatarDataISO(r.timestamp);
        let diaDestino = diaStr;

        if (noturno) {
            if (r.tipo === 'Entrada') {
                diaTurnoNoturnoAberto = diaStr;
            } else {
                const minLocal = extrairMinutosLocaisBRT(r.timestamp);
                const diaAnterior = obterDiaAnteriorISO(diaStr);
                if (minLocal <= limiteMadrugadaMin && diaTurnoNoturnoAberto === diaAnterior) {
                    diaDestino = diaTurnoNoturnoAberto;
                }
                if (r.tipo === 'Saida') {
                    diaTurnoNoturnoAberto = null;
                }
            }
        }

        if (!mapa.has(diaDestino)) mapa.set(diaDestino, []);
        mapa.get(diaDestino).push(r);
    }

    return mapa;
}

function gerarFolhaPontoFuncionario({ funcionario, registros, ferias, feriados = [], abonos = [], dataInicio, dataFim, duracaoAlmoco = 60 }) {
    const dataInicioObj = new Date(`${dataInicio}T00:00:00-03:00`);
    const dataFimObj = new Date(`${dataFim}T23:59:59-03:00`);
    const registrosPorDia = agruparRegistrosPorDia(registros, funcionario.id, funcionario);
    const diasTrabalho = (funcionario.diasTrabalho || '1,2,3,4,5').split(',');

    const feriadosPorDia = new Map();
    for (const f of feriados || []) {
        feriadosPorDia.set(f.data, f.descricao);
    }

    const abonosPorDia = new Map();
    for (const a of abonos || []) {
        if (a.userId === funcionario.id) {
            abonosPorDia.set(a.data, a.motivo);
        }
    }

    const semanas = [];
    let semanaAtual = {};
    const dataLoop = new Date(dataInicioObj);

    let totalTrabalhadoMin = 0;
    let saldoTotalMin = 0;
    let totalFaltas = 0;
    let totalFerias = 0;
    let totalAbonos = 0;
    let totalFeriados = 0;

    while (dataLoop <= dataFimObj) {
        const diaSemana = dataLoop.getDay();
        const diaStr = formatarDataISO(dataLoop);

        if (diasTrabalho.includes(diaSemana.toString())) {
            const registrosDoDia = registrosPorDia.get(diaStr) || [];
            const diaInfo = {
                data: new Date(dataLoop),
                registros: registrosDoDia,
                horasTrabalhadas: '00h 00m',
                saldoHoras: '',
                observacao: ''
            };

            if (estaDeFeriasNoDia(ferias, funcionario.id, diaStr)) {
                diaInfo.observacao = 'Férias';
                diaInfo.horasTrabalhadas = '-';
                diaInfo.saldoHoras = '-';
                totalFerias++;
            } else if (registrosDoDia.length === 0 && feriadosPorDia.has(diaStr)) {
                diaInfo.observacao = `Feriado: ${feriadosPorDia.get(diaStr)}`;
                diaInfo.horasTrabalhadas = '-';
                diaInfo.saldoHoras = '-';
                totalFeriados++;
            } else if (registrosDoDia.length === 0 && abonosPorDia.has(diaStr)) {
                diaInfo.observacao = `Abono: ${abonosPorDia.get(diaStr)}`;
                diaInfo.horasTrabalhadas = '-';
                diaInfo.saldoHoras = '-';
                totalAbonos++;
            } else if (registrosDoDia.length === 0) {
                diaInfo.observacao = 'Falta';
                diaInfo.horasTrabalhadas = 'Falta';
                totalFaltas++;
                const jornadaMin = calcularJornadaDiariaMinutos(funcionario, duracaoAlmoco);
                if (jornadaMin !== null && jornadaMin > 0) {
                    diaInfo.saldoHoras = formatarSaldoMinutos(-jornadaMin);
                    saldoTotalMin -= jornadaMin;
                } else {
                    diaInfo.saldoHoras = jornadaMin === 0 ? '-00h 00m' : '-';
                }
            } else {
                diaInfo.horasTrabalhadas = calcularHorasTrabalhadas(registrosDoDia);
                if (feriadosPorDia.has(diaStr)) {
                    diaInfo.observacao = `Feriado (${feriadosPorDia.get(diaStr)})`;
                }

                const trabalhadoMin = extrairMinutosTrabalhados(diaInfo.horasTrabalhadas);
                if (trabalhadoMin !== null) {
                    totalTrabalhadoMin += trabalhadoMin;
                    const jornadaMin = calcularJornadaDiariaMinutos(funcionario, duracaoAlmoco);
                    if (jornadaMin !== null) {
                        const saldoDia = trabalhadoMin - jornadaMin;
                        saldoTotalMin += saldoDia;
                        diaInfo.saldoHoras = formatarSaldoMinutos(saldoDia);
                    } else {
                        diaInfo.saldoHoras = 'Erro Calc';
                    }
                } else {
                    diaInfo.saldoHoras = '-';
                }
            }

            semanaAtual[DIAS_SEMANA[diaSemana]] = diaInfo;
        }

        if (diaSemana === 6 || diaStr === dataFim) {
            if (Object.keys(semanaAtual).length > 0) {
                semanaAtual.dataInicioSemana = Object.values(semanaAtual)[0]?.data;
                semanas.push(semanaAtual);
            }
            semanaAtual = {};
        }

        dataLoop.setDate(dataLoop.getDate() + 1);
    }

    semanas.sort((a, b) => (a.dataInicioSemana || 0) - (b.dataInicioSemana || 0));

    return {
        id: funcionario.id,
        nome: funcionario.nome,
        semanas,
        resumo: {
            totalTrabalhado: formatarMinutosParaHorasMinutos(totalTrabalhadoMin),
            saldoAcumulado: formatarSaldoMinutos(saldoTotalMin),
            totalFaltas,
            totalFerias,
            totalAbonos,
            totalFeriados
        }
    };
}

function gerarFolhaPontoEquipe({ funcionarios, registros, ferias, feriados = [], abonos = [], dataInicio, dataFim, duracaoAlmoco = 60 }) {
    return funcionarios.map((funcionario) =>
        gerarFolhaPontoFuncionario({ funcionario, registros, ferias, feriados, abonos, dataInicio, dataFim, duracaoAlmoco })
    );
}

function gerarRelatorioFaltas({ funcionarios, registros, ferias, feriados = [], abonos = [], dataInicio, dataFim }) {
    const dataInicioObj = new Date(`${dataInicio}T00:00:00-03:00`);
    const dataFimObj = new Date(`${dataFim}T23:59:59-03:00`);

    const mapasPorFunc = new Map();
    for (const func of funcionarios) {
        mapasPorFunc.set(func.id, agruparRegistrosPorDia(registros, func.id, func));
    }

    const feriadosSet = new Set((feriados || []).map(f => f.data));
    const abonosSet = new Set((abonos || []).map(a => `${a.userId}:${a.data}`));

    const faltas = [];
    const dataLoop = new Date(dataInicioObj);

    while (dataLoop <= dataFimObj) {
        const diaSemana = dataLoop.getDay();
        const diaStr = formatarDataISO(dataLoop);

        if (!feriadosSet.has(diaStr)) {
            for (const func of funcionarios) {
                const diasTrabalho = (func.diasTrabalho || '1,2,3,4,5').split(',');
                if (!diasTrabalho.includes(diaSemana.toString())) continue;
                if (estaDeFeriasNoDia(ferias, func.id, diaStr)) continue;
                if (abonosSet.has(`${func.id}:${diaStr}`)) continue;

                const mapaFunc = mapasPorFunc.get(func.id);
                if (mapaFunc && mapaFunc.has(diaStr)) continue;

                faltas.push({
                    nome: func.nome,
                    data: diaStr,
                    dataBr: dataLoop.toLocaleDateString('pt-BR')
                });
            }
        }

        dataLoop.setDate(dataLoop.getDate() + 1);
    }

    return faltas;
}

module.exports = {
    formatarDataISO,
    gerarProtocoloPonto,
    calcularHorasTrabalhadas,
    formatarMsParaHorasMinutos,
    getHorarioExpediente,
    ehTurnoNoturno,
    calcularJornadaDiariaMinutos,
    estaDeFeriasNoDia,
    gerarFolhaPontoFuncionario,
    gerarFolhaPontoEquipe,
    gerarRelatorioFaltas
};
