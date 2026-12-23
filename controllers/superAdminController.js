const prisma = require('../config/prisma');
const bcrypt = require('bcryptjs');

const PLANOS_VALIDOS = new Set(['trial', 'starter', 'pro', 'enterprise']);

exports.renderDashboard = async (req, res) => {
    try {
        const [empresasRaw, pagamentosRecentes] = await Promise.all([
            prisma.empresa.findMany({
                include: {
                    users: {
                        where: { role: 'funcionario' },
                        select: { id: true, role: true }
                    }
                },
                orderBy: { createdAt: 'desc' }
            }),
            prisma.pagamento.findMany({
                include: { empresa: { select: { id: true, nome: true } } },
                orderBy: { createdAt: 'desc' },
                take: 50
            })
        ]);

        // Mantem a propriedade Users e valorMensalidade numerico esperados por superadmin_dashboard.ejs.
        const empresas = empresasRaw.map((empresa) => ({
            ...empresa,
            valorMensalidade: Number(empresa.valorMensalidade),
            Users: empresa.users
        }));

        res.render('superadmin_dashboard', { empresas, pagamentosRecentes, query: req.query });
    } catch (error) {
        console.error("Erro no dashboard superadmin:", error);
        res.status(500).render('erro_generico', { titulo: 'Erro', mensagem: 'Falha ao carregar matriz de empresas.', voltarLink: '/' });
    }
};

exports.toggleEmpresaStatus = async (req, res) => {
    try {
        const empresaId = Number(req.params.id);
        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });

        if (!empresa) return res.status(404).send('Empresa não encontrada.');

        if (empresa.id === 1) {
            return res.status(403).send('A Empresa Matriz não pode ser bloqueada.');
        }

        await prisma.empresa.update({
            where: { id: empresaId },
            data: { ativo: !empresa.ativo }
        });
        res.redirect('/superadmin/dashboard?msg=status_alterado');
    } catch (error) {
        res.status(500).send("Erro ao alterar o status.");
    }
};

exports.cadastrarEmpresaManual = async (req, res) => {
    try {
        if (!req.body || Object.keys(req.body).length === 0) {
            return res.status(400).render('erro_generico', {
                titulo: 'Dados Inválidos',
                mensagem: 'O formulário foi enviado vazio.',
                voltarLink: '/superadmin/dashboard'
            });
        }

        const nomeEmpresa = typeof req.body.nomeEmpresa === 'string' ? req.body.nomeEmpresa.trim() : '';
        const cnpj = typeof req.body.cnpj === 'string' ? req.body.cnpj.trim() : '';
        const emailAdmin = typeof req.body.emailAdmin === 'string' ? req.body.emailAdmin.trim().toLowerCase() : '';
        const senhaAdmin = typeof req.body.senhaAdmin === 'string' ? req.body.senhaAdmin : '';
        const { limite, valor, planoNome, diasVencimento } = req.body;

        if (!nomeEmpresa || nomeEmpresa.length > 120 || !emailAdmin || emailAdmin.length > 180 || (senhaAdmin && (senhaAdmin.length < 6 || senhaAdmin.length > 128))) {
            return res.status(400).render('erro_generico', {
                titulo: 'Dados Inválidos',
                mensagem: 'Nome da empresa, e-mail e senha (mínimo 6 caracteres) são obrigatórios.',
                voltarLink: '/superadmin/dashboard'
            });
        }

        const emailExiste = await prisma.user.findUnique({ where: { email: emailAdmin } });
        if (emailExiste) {
            return res.status(409).render('erro_generico', {
                titulo: 'E-mail já cadastrado',
                mensagem: 'O e-mail informado já está em uso por outro usuário.',
                voltarLink: '/superadmin/dashboard'
            });
        }

        if (cnpj && cnpj.trim() !== '') {
            const cnpjExiste = await prisma.empresa.findUnique({ where: { cnpj: cnpj.trim() } });
            if (cnpjExiste) {
                return res.status(409).render('erro_generico', {
                    titulo: 'CNPJ já cadastrado',
                    mensagem: 'Já existe uma empresa cadastrada com o CNPJ informado.',
                    voltarLink: '/superadmin/dashboard'
                });
            }
        }

        const senhaHash = await bcrypt.hash(senhaAdmin || 'Mudar123', 10);
        const dataVencimento = new Date();
        dataVencimento.setDate(dataVencimento.getDate() + (parseInt(diasVencimento) || 30));

        await prisma.$transaction(async (tx) => {
            const novaEmpresa = await tx.empresa.create({
                data: {
                    nome: nomeEmpresa,
                    cnpj: cnpj && cnpj.trim() !== '' ? cnpj.trim() : null,
                    plano: planoNome || 'enterprise',
                    limiteFuncionarios: parseInt(limite) || 5,
                    valorMensalidade: parseFloat(valor) || 0,
                    ativo: true,
                    dataVencimento
                }
            });

            await tx.user.create({
                data: {
                    nome: `Admin ${nomeEmpresa}`,
                    email: emailAdmin,
                    senha: senhaHash,
                    role: 'rh',
                    empresaId: novaEmpresa.id,
                    termosAceitos: true
                }
            });
        });

        res.redirect('/superadmin/dashboard?msg=empresa_manual_ok');
    } catch (error) {
        console.error("Erro no cadastro manual de empresa:", error);
        res.status(500).render('erro_generico', {
            titulo: 'Erro ao Cadastrar Empresa',
            mensagem: 'Não foi possível concluir o cadastro da empresa. Verifique os dados e tente novamente.',
            voltarLink: '/superadmin/dashboard'
        });
    }
};

exports.atualizarPlanoEmpresa = async (req, res) => {
    try {
        const empresaId = Number(req.params.id);
        if (!Number.isInteger(empresaId) || empresaId <= 0) {
            return res.status(400).send('Empresa inválida.');
        }

        const { plano, limiteFuncionarios, valorMensalidade, diasAcesso } = req.body;
        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
        if (!empresa) return res.status(404).send('Empresa não encontrada.');

        const limite = Math.max(1, parseInt(limiteFuncionarios, 10) || empresa.limiteFuncionarios);
        const valor = Math.max(0, parseFloat(valorMensalidade) || 0);
        const planoNormalizado = (plano || 'enterprise').trim().toLowerCase();
        const planoNome = PLANOS_VALIDOS.has(planoNormalizado) ? planoNormalizado : 'enterprise';

        const dadosAtualizacao = {
            plano: planoNome,
            limiteFuncionarios: limite,
            valorMensalidade: valor,
            ativo: true
        };

        const dias = parseInt(diasAcesso, 10);
        if (Number.isInteger(dias) && dias > 0) {
            const novoVencimento = new Date();
            novoVencimento.setDate(novoVencimento.getDate() + dias);
            dadosAtualizacao.dataVencimento = novoVencimento;
        }

        await prisma.empresa.update({
            where: { id: empresaId },
            data: dadosAtualizacao
        });

        res.redirect('/superadmin/dashboard?msg=plano_atualizado');
    } catch (error) {
        console.error("Erro ao atualizar plano da empresa:", error);
        res.status(500).render('erro_generico', {
            titulo: 'Erro ao Atualizar Plano',
            mensagem: 'Não foi possível atualizar o plano da empresa.',
            voltarLink: '/superadmin/dashboard'
        });
    }
};
