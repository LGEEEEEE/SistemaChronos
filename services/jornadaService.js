const DIAS_SEMANA = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

const formatadorDataBRT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
});

function formatarDataISO(data) {
    const parts = formatadorDataBRT.formatToParts(new Date(data));
    const year = parts.find(p => p.type === 'year').value;
    const month = parts.find(p => p.type === 'month').value;
    const day = parts.find(p => p.type === 'day').value;
    return `${year}-${month}-${day}`;
}

function formatarMsParaHorasMinutos(ms) {
    if (ms <= 0) return '00h 00m';
    const horas = Math.floor(ms / 3600000);
    const minutos = Math.floor((ms % 3600000) / 60000);
    return `${horas.toString().padStart(2, '0')}h ${minutos.toString().padStart(2, '0')}m`;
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

function getHorarioExpediente(usuario, data) {
    const horarioPadrao = { entrada: '09:00:00', saida: '18:00:00' };
    const horario = {
        entrada: usuario.horarioEntrada || horarioPadrao.entrada,
        saida: usuario.horarioSaida || horarioPadrao.saida
    };
    if (!(data instanceof Date && !isNaN(data))) return horario;

    // Regra de saída antecipada às sextas-feiras
    if (data.getDay() === 5) {
        try {
            const [hE, mE, sE] = horario.entrada.split(':').map(Number);
            const dataEntrada = new Date();
            dataEntrada.setHours(hE, mE, sE || 0, 0);
            dataEntrada.setHours(dataEntrada.getHours() - 1);
            horario.entrada = dataEntrada.toTimeString().split(' ')[0];
        } catch { }
        try {
            const [hS, mS, sS] = horario.saida.split(':').map(Number);
            const dataSaida = new Date();
            dataSaida.setHours(hS, mS, sS || 0, 0);
            dataSaida.setHours(dataSaida.getHours() - 1);
            horario.saida = dataSaida.toTimeString().split(' ')[0];
        } catch { }
    }
    return horario;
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

function calcularJornadaDiariaMinutos(usuario, data, duracaoAlmoco = 60) {
    const expediente = getHorarioExpediente(usuario, data);
    const [hE, mE] = expediente.entrada.split(':').map(Number);
    const [hS, mS] = expediente.saida.split(':').map(Number);
    if ([hE, mE, hS, mS].some(Number.isNaN)) return null;
    return ((hS - hE) * 60) + (mS - mE) - duracaoAlmoco;
}

function formatarSaldoMinutos(saldoMin) {
    const sinal = saldoMin >= 0 ? '+' : '-';
    const absMin = Math.abs(saldoMin);
    const horas = Math.floor(absMin / 60).toString().padStart(2, '0');
    const minutos = (absMin % 60).toString().padStart(2, '0');
    return `${sinal}${horas}h ${minutos}m`;
}

function calcularSaldoDoDia(horasTrabalhadas, usuario, data, duracaoAlmoco = 60) {
    if (horasTrabalhadas.includes('Jornada em aberto') || horasTrabalhadas.includes('(parcial)')) {
        return '-';
    }

    const match = horasTrabalhadas.match(/(\d+)h (\d{2})m/);
    if (!match) return 'Erro Calc';

    const jornadaMin = calcularJornadaDiariaMinutos(usuario, data, duracaoAlmoco);
    if (jornadaMin === null) return 'Erro Calc';

    const trabalhadoMin = (parseInt(match[1], 10) * 60) + parseInt(match[2], 10);
    return formatarSaldoMinutos(trabalhadoMin - jornadaMin);
}

function agruparRegistrosPorDia(registros, userId) {
    const mapa = new Map();
    for (const r of registros || []) {
        if (r.userId !== userId) continue;
        const diaStr = formatarDataISO(r.timestamp);
        if (!mapa.has(diaStr)) mapa.set(diaStr, []);
        mapa.get(diaStr).push(r);
    }
    return mapa;
}

function gerarFolhaPontoFuncionario({ funcionario, registros, ferias, dataInicio, dataFim, duracaoAlmoco = 60 }) {
    const dataInicioObj = new Date(`${dataInicio}T00:00:00-03:00`);
    const dataFimObj = new Date(`${dataFim}T23:59:59-03:00`);
    const registrosPorDia = agruparRegistrosPorDia(registros, funcionario.id);
    const diasTrabalho = (funcionario.diasTrabalho || '1,2,3,4,5').split(',');

    const semanas = [];
    let semanaAtual = {};
    const dataLoop = new Date(dataInicioObj);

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
            } else if (registrosDoDia.length === 0) {
                diaInfo.observacao = 'Falta';
                diaInfo.horasTrabalhadas = 'Falta';
                const jornadaMin = calcularJornadaDiariaMinutos(funcionario, dataLoop, duracaoAlmoco);
                diaInfo.saldoHoras = jornadaMin !== null && jornadaMin > 0
                    ? formatarSaldoMinutos(-jornadaMin)
                    : (jornadaMin === 0 ? '-00h 00m' : '-');
            } else {
                diaInfo.horasTrabalhadas = calcularHorasTrabalhadas(registrosDoDia);
                diaInfo.saldoHoras = calcularSaldoDoDia(diaInfo.horasTrabalhadas, funcionario, dataLoop, duracaoAlmoco);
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
    return { id: funcionario.id, nome: funcionario.nome, semanas };
}

function gerarFolhaPontoEquipe({ funcionarios, registros, ferias, dataInicio, dataFim, duracaoAlmoco = 60 }) {
    return funcionarios.map((funcionario) =>
        gerarFolhaPontoFuncionario({ funcionario, registros, ferias, dataInicio, dataFim, duracaoAlmoco })
    );
}

function gerarRelatorioFaltas({ funcionarios, registros, ferias, dataInicio, dataFim }) {
    const dataInicioObj = new Date(`${dataInicio}T00:00:00-03:00`);
    const dataFimObj = new Date(`${dataFim}T23:59:59-03:00`);

    const diasComRegistro = new Set();
    for (const r of registros || []) {
        diasComRegistro.add(`${r.userId}:${formatarDataISO(r.timestamp)}`);
    }

    const faltas = [];
    const dataLoop = new Date(dataInicioObj);

    while (dataLoop <= dataFimObj) {
        const diaSemana = dataLoop.getDay();
        const diaStr = formatarDataISO(dataLoop);

        for (const func of funcionarios) {
            const diasTrabalho = (func.diasTrabalho || '1,2,3,4,5').split(',');
            if (!diasTrabalho.includes(diaSemana.toString())) continue;
            if (estaDeFeriasNoDia(ferias, func.id, diaStr)) continue;
            if (diasComRegistro.has(`${func.id}:${diaStr}`)) continue;

            faltas.push({
                nome: func.nome,
                data: diaStr,
                dataBr: dataLoop.toLocaleDateString('pt-BR')
            });
        }

        dataLoop.setDate(dataLoop.getDate() + 1);
    }

    return faltas;
}

module.exports = {
    calcularHorasTrabalhadas,
    formatarMsParaHorasMinutos,
    getHorarioExpediente,
    estaDeFeriasNoDia,
    gerarFolhaPontoFuncionario,
    gerarFolhaPontoEquipe,
    gerarRelatorioFaltas
};
