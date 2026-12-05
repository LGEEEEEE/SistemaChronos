const prisma = require('../config/prisma');
const faceService = require('../services/faceService');
const jornadaService = require('../services/jornadaService');

exports.renderDashboard = async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.session.userId } });
        if (!user) {
            return req.session.destroy(() => res.redirect('/login?erro=usuario_invalido'));
        }
        const hoje = new Date();
        const inicioDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 0, 0, 0, 0);
        const fimDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 23, 59, 59, 999);

        const registros = await prisma.registroPonto.findMany({
            where: {
                userId: req.session.userId,
                timestamp: { gte: inicioDoDia, lte: fimDoDia }
            },
            orderBy: { timestamp: 'asc' }
        });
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

function normalizarCoordenada(valor, min, max) {
    if (valor === undefined || valor === null || valor === '') return null;
    const num = Number(valor);
    if (!Number.isFinite(num) || num < min || num > max) return null;
    return String(num);
}

exports.registrarPonto = async (req, res) => {
    try {
        const userId = req.session.userId;
        const latitude = normalizarCoordenada(req.body.latitude, -90, 90);
        const longitude = normalizarCoordenada(req.body.longitude, -180, 180);

        if (!req.file || !req.file.mimetype || !req.file.mimetype.startsWith('image/')) {
            return res.status(400).render('erro_generico', { titulo: 'Foto Obrigatória', mensagem: 'Você precisa permitir a câmera e enviar uma foto válida.', voltarLink: '/dashboard' });
        }

        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!user) {
            return req.session.destroy(() => res.redirect('/login?erro=usuario_invalido'));
        }

        const hoje = new Date();
        const inicioDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 0, 0, 0, 0);
        const fimDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 23, 59, 59, 999);

        const registrosPreCheck = await prisma.registroPonto.findMany({
            where: { userId, timestamp: { gte: inicioDoDia, lte: fimDoDia } },
            orderBy: { timestamp: 'asc' }
        });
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

        const statusRegistro = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;

            const registrosDoDia = await tx.registroPonto.findMany({
                where: { userId, timestamp: { gte: inicioDoDia, lte: fimDoDia } },
                orderBy: { timestamp: 'asc' }
            });

            const tipos = ['Entrada', 'Saida Almoço', 'Volta Almoço', 'Saida'];
            if (registrosDoDia.length >= tipos.length) {
                return 'ciclo_finalizado';
            }

            const ultimo = registrosDoDia[registrosDoDia.length - 1];
            if (ultimo && (Date.now() - new Date(ultimo.timestamp).getTime()) < 60000) {
                return 'duplicado';
            }

            await tx.registroPonto.create({
                data: {
                    userId,
                    tipo: tipos[registrosDoDia.length],
                    timestamp: new Date(),
                    fotoUrl: 'Validado por reconhecimento facial',
                    latitude,
                    longitude
                }
            });

            return 'ok';
        });

        if (statusRegistro === 'ciclo_finalizado') {
            return res.redirect('/dashboard?mensagem=ciclo_finalizado');
        }
        if (statusRegistro === 'duplicado') {
            return res.redirect('/dashboard?msg=ponto_registrado');
        }

        res.redirect('/dashboard?msg=ponto_registrado');
    } catch (error) {
        console.error("Erro IA:", error);
        res.status(500).render('erro_generico', { titulo: 'Erro no Servidor', mensagem: 'Falha interna de processamento.', voltarLink: '/dashboard' });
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

        const [registros, ferias, configAlmoco] = await Promise.all([
            prisma.registroPonto.findMany({ where: { userId, timestamp: { gte: dataInicioObj, lte: dataFimObj } }, orderBy: { timestamp: 'asc' } }),
            prisma.ferias.findMany({ where: { userId } }),
            prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'duracao_almoco_minutos' } } })
        ]);

        const duracaoAlmoco = configAlmoco ? parseInt(configAlmoco.valor, 10) : 60;
        const dadosFuncionario = jornadaService.gerarFolhaPontoFuncionario({
            funcionario,
            registros,
            ferias,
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
