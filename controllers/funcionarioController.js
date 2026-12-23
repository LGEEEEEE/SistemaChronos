const prisma = require('../config/prisma');
const faceService = require('../services/faceService');
const jornadaService = require('../services/jornadaService');

function normalizarCoordenada(valor, min, max) {
    if (valor === undefined || valor === null || valor === '') return null;
    const num = Number(valor);
    if (!Number.isFinite(num) || num < min || num > max) return null;
    return String(num);
}

async function buscarRegistrosTurnoAtual(db, user, agora) {
    const inicioDoDia = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate(), 0, 0, 0, 0);
    const fimDoDia = new Date(agora.getFullYear(), agora.getMonth(), agora.getDate(), 23, 59, 59, 999);

    if (!jornadaService.ehTurnoNoturno(user)) {
        return db.registroPonto.findMany({
            where: { userId: user.id, timestamp: { gte: inicioDoDia, lte: fimDoDia } },
            orderBy: { timestamp: 'asc' }
        });
    }

    const janelaInicio = new Date(agora.getTime() - (16 * 60 * 60 * 1000));
    const recentes = await db.registroPonto.findMany({
        where: { userId: user.id, timestamp: { gte: janelaInicio, lte: fimDoDia } },
        orderBy: { timestamp: 'asc' }
    });

    // Localiza a entrada mais recente dentro da janela de 16h para manter o turno noturno contínuo após a meia-noite.
    let idxUltimaEntrada = -1;
    for (let i = recentes.length - 1; i >= 0; i--) {
        if (recentes[i].tipo === 'Entrada') {
            idxUltimaEntrada = i;
            break;
        }
    }

    if (idxUltimaEntrada >= 0) {
        const turnoAtual = recentes.slice(idxUltimaEntrada);
        const temSaida = turnoAtual.some(r => r.tipo === 'Saida');
        const entradaHoje = new Date(turnoAtual[0].timestamp) >= inicioDoDia;
        if (!temSaida || entradaHoje) {
            return turnoAtual;
        }
    }

    return [];
}

exports.renderDashboard = async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.session.userId } });
        if (!user) {
            return req.session.destroy(() => res.redirect('/login?erro=usuario_invalido'));
        }

        const registros = await buscarRegistrosTurnoAtual(prisma, user, new Date());
        res.render('dashboard', {
            user,
            registros,
            query: req.query,
            vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || '').trim()
        });
    } catch (error) {
        console.error("Erro dashboard:", error);
        res.status(500).send("Erro ao carregar dashboard.");
    }
};

exports.registrarPonto = async (req, res) => {
    try {
        const userId = req.session.userId;
        const latitude = normalizarCoordenada(req.body.latitude, -90, 90);
        const longitude = normalizarCoordenada(req.body.longitude, -180, 180);

        if (!req.file || !req.file.mimetype || !req.file.mimetype.startsWith('image/')) {
            return res.status(400).render('erro_generico', { titulo: 'Foto Obrigatória', mensagem: 'Você precisa permitir a câmera e enviar uma foto válida.', voltarLink: '/dashboard' });
        }

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, empresaId: true, horarioEntrada: true, horarioSaida: true }
        });
        if (!user) {
            return req.session.destroy(() => res.redirect('/login?erro=usuario_invalido'));
        }

        const agora = new Date();
        const registrosPreCheck = await buscarRegistrosTurnoAtual(prisma, user, agora);
        if (registrosPreCheck.length >= 4) {
            return res.redirect('/dashboard?mensagem=ciclo_finalizado');
        }

        const refDescriptor = await faceService.obterDescritorUsuario(userId);
        if (!refDescriptor) {
            return res.status(400).render('erro_generico', { titulo: 'Biometria Ausente', mensagem: 'Sua biometria facial ainda não foi cadastrada pelo sistema. Peça ao RH para editar o seu cadastro e salvar novamente a sua biometria.', voltarLink: '/dashboard' });
        }

        const selfieDescriptor = await faceService.extrairDescritor(req.file.buffer);
        if (!selfieDescriptor) {
            return res.status(400).render('erro_generico', { titulo: 'Rosto Não Detectado', mensagem: 'Não foi possível localizar um rosto na foto. Melhore a iluminação e tente novamente.', voltarLink: '/dashboard' });
        }

        const resultado = await faceService.compararComUsuario(userId, selfieDescriptor);
        if (!resultado.reconhecido) {
            return res.status(403).render('erro_generico', { titulo: 'Acesso Negado', mensagem: 'Rosto não reconhecido. Tente novamente.', voltarLink: '/dashboard' });
        }

        const desfecho = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;

            const momento = new Date();
            const registrosDoTurno = await buscarRegistrosTurnoAtual(tx, user, momento);

            const tipos = ['Entrada', 'Saida Almoço', 'Volta Almoço', 'Saida'];
            if (registrosDoTurno.length >= tipos.length) {
                return { status: 'ciclo_finalizado' };
            }

            const ultimo = registrosDoTurno[registrosDoTurno.length - 1];
            if (ultimo && (momento.getTime() - new Date(ultimo.timestamp).getTime()) < 60000) {
                return { status: 'duplicado', protocolo: ultimo.protocolo || '' };
            }

            const tipo = tipos[registrosDoTurno.length];
            const protocolo = jornadaService.gerarProtocoloPonto({
                userId,
                empresaId: user.empresaId,
                tipo,
                timestamp: momento
            });

            await tx.registroPonto.create({
                data: {
                    userId,
                    tipo,
                    timestamp: momento,
                    protocolo,
                    fotoUrl: 'Validado por reconhecimento facial',
                    latitude,
                    longitude
                }
            });

            return { status: 'ok', protocolo };
        });

        if (desfecho.status === 'ciclo_finalizado') {
            return res.redirect('/dashboard?mensagem=ciclo_finalizado');
        }

        const queryProtocolo = desfecho.protocolo ? `&protocolo=${encodeURIComponent(desfecho.protocolo)}` : '';
        res.redirect(`/dashboard?msg=ponto_registrado${queryProtocolo}`);
    } catch (error) {
        console.error("Erro IA:", error);
        res.status(500).render('erro_generico', { titulo: 'Erro no Servidor', mensagem: 'Falha interna de processamento.', voltarLink: '/dashboard' });
    }
};

exports.renderComprovante = async (req, res) => {
    try {
        const registroId = Number(req.params.id);
        if (!Number.isInteger(registroId) || registroId <= 0) {
            return res.status(400).render('erro_generico', { titulo: 'Comprovante Inválido', mensagem: 'Registro não localizado.', voltarLink: '/dashboard' });
        }

        const registro = await prisma.registroPonto.findFirst({
            where: { id: registroId, userId: req.session.userId },
            include: {
                user: {
                    select: {
                        id: true,
                        nome: true,
                        email: true,
                        empresa: { select: { nome: true, cnpj: true } }
                    }
                }
            }
        });

        if (!registro) {
            return res.status(404).render('erro_generico', { titulo: 'Comprovante Não Encontrado', mensagem: 'Registro não encontrado para sua conta.', voltarLink: '/dashboard' });
        }

        res.render('comprovante_ponto', { registro });
    } catch (error) {
        console.error("Erro comprovante:", error);
        res.status(500).render('erro_generico', { titulo: 'Erro', mensagem: 'Não foi possível gerar o comprovante.', voltarLink: '/dashboard' });
    }
};

exports.renderMeuRelatorio = async (req, res) => {
    try {
        const { userId, empresaId } = req.session;
        const { dataInicio, dataFim } = req.query;

        const hoje = new Date();
        const inicioMes = new Date(hoje.getFullYear(), hoje.getMonth(), 1).toISOString().split('T')[0];
        const hojeStr = hoje.toISOString().split('T')[0];

        const dataInicioSelecionada = dataInicio || inicioMes;
        const dataFimSelecionada = dataFim || hojeStr;

        const funcionario = await prisma.user.findUnique({ where: { id: userId } });
        if (!funcionario) return res.status(404).send("Funcionário não encontrado.");

        const dataInicioObj = new Date(`${dataInicioSelecionada}T00:00:00-03:00`);
        const dataFimObj = new Date(`${dataFimSelecionada}T23:59:59-03:00`);

        if (isNaN(dataInicioObj) || isNaN(dataFimObj)) {
            return res.render('erro_generico', {
                titulo: 'Data Inválida',
                mensagem: 'As datas fornecidas para o relatório são inválidas.',
                voltarLink: '/dashboard'
            });
        }

        const dataFimConsulta = new Date(dataFimObj.getTime() + (12 * 60 * 60 * 1000));

        const [registros, ferias, feriados, abonos, configAlmoco] = await Promise.all([
            prisma.registroPonto.findMany({ where: { userId, timestamp: { gte: dataInicioObj, lte: dataFimConsulta } }, orderBy: { timestamp: 'asc' } }),
            prisma.ferias.findMany({ where: { userId } }),
            prisma.feriado.findMany({ where: { empresaId } }),
            prisma.abono.findMany({ where: { userId } }),
            prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'duracao_almoco_minutos' } } })
        ]);

        const duracaoAlmoco = configAlmoco ? parseInt(configAlmoco.valor, 10) : 60;
        const dadosFuncionario = jornadaService.gerarFolhaPontoFuncionario({
            funcionario,
            registros,
            ferias,
            feriados,
            abonos,
            dataInicio: dataInicioSelecionada,
            dataFim: dataFimSelecionada,
            duracaoAlmoco
        });

        res.render('meu_relatorio', {
            relatorioAgrupado: dadosFuncionario,
            dataInicioSelecionada,
            dataFimSelecionada
        });
    } catch (error) {
        console.error("Erro ao gerar relatório do funcionário:", error);
        res.status(500).render('erro_generico', {
            titulo: 'Erro',
            mensagem: "Ocorreu um erro interno ao gerar o relatório. Tente novamente.",
            voltarLink: '/dashboard'
        });
    }
};
