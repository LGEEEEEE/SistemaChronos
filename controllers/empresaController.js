const prisma = require('../config/prisma');
const bcrypt = require('bcryptjs');

function extrairIp(req) {
    let userIp = req.ip || req.connection.remoteAddress;
    if (userIp === '::1' || userIp === '::ffff:127.0.0.1') userIp = '127.0.0.1';
    return userIp;
}

exports.renderCadastro = (req, res) => {
    if (req.session.userId && req.session.userRole === 'rh') {
        return res.redirect('/planos');
    }

    res.render('empresa_cadastro', {
        userIp: extrairIp(req),
        error: null,
        formData: {}
    });
};

exports.cadastrarEmpresa = async (req, res) => {
    const nomeEmpresa = typeof req.body.nomeEmpresa === 'string' ? req.body.nomeEmpresa.trim() : '';
    const cnpj = typeof req.body.cnpj === 'string' ? req.body.cnpj.trim() : '';
    const allowedIps = typeof req.body.allowedIps === 'string' ? req.body.allowedIps.trim() : '';
    const nomeAdmin = typeof req.body.nomeAdmin === 'string' ? req.body.nomeAdmin.trim() : '';
    const emailAdmin = typeof req.body.emailAdmin === 'string' ? req.body.emailAdmin.trim().toLowerCase() : '';
    const senhaAdmin = typeof req.body.senhaAdmin === 'string' ? req.body.senhaAdmin : '';

    if (!nomeEmpresa || !nomeAdmin || !emailAdmin || senhaAdmin.length < 6 || senhaAdmin.length > 128 || nomeEmpresa.length > 120 || nomeAdmin.length > 120 || emailAdmin.length > 180 || cnpj.length > 24 || allowedIps.length > 2000) {
        return res.status(400).render('empresa_cadastro', {
            userIp: extrairIp(req),
            error: 'Verifique os campos obrigatórios (senha entre 6 e 128 caracteres).',
            formData: req.body
        });
    }

    try {
        const adminExistente = await prisma.user.findUnique({ where: { email: emailAdmin } });
        if (adminExistente) {
            return res.render('empresa_cadastro', {
                userIp: extrairIp(req),
                error: 'Este e-mail já está em uso por outro administrador. Faça login ou use outro e-mail.',
                formData: req.body
            });
        }

        const senhaHash = await bcrypt.hash(senhaAdmin, 10);

        const dataFimAvaliacao = new Date();
        dataFimAvaliacao.setDate(dataFimAvaliacao.getDate() + 7);

        const { novaEmpresa, novoAdmin } = await prisma.$transaction(async (tx) => {
            const empresa = await tx.empresa.create({
                data: {
                    nome: nomeEmpresa,
                    cnpj: cnpj !== '' ? cnpj : null,
                    ativo: true,
                    plano: 'trial',
                    limiteFuncionarios: 5,
                    valorMensalidade: 0,
                    dataVencimento: dataFimAvaliacao
                }
            });

            if (allowedIps !== '') {
                await tx.configuracao.create({
                    data: {
                        chave: 'allowed_ips',
                        valor: allowedIps,
                        empresaId: empresa.id
                    }
                });
            }

            const admin = await tx.user.create({
                data: {
                    nome: nomeAdmin,
                    email: emailAdmin,
                    senha: senhaHash,
                    role: 'rh',
                    empresaId: empresa.id
                }
            });

            return { novaEmpresa: empresa, novoAdmin: admin };
        });

        await new Promise((resolve, reject) => {
            req.session.regenerate((err) => {
                if (err) return reject(err);
                req.session.userId = novoAdmin.id;
                req.session.empresaId = novaEmpresa.id;
                req.session.userRole = 'rh';
                req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
            });
        });

        res.redirect('/rh/dashboard?msg=trial_ativado');
    } catch (error) {
        console.error('Erro Crítico ao cadastrar empresa:', error);
        const mensagem = error.code === 'P2002'
            ? 'Este e-mail ou CNPJ já está cadastrado no sistema.'
            : 'Ocorreu um erro interno ao criar sua conta. Verifique os dados e tente novamente.';

        res.status(error.code === 'P2002' ? 409 : 500).render('empresa_cadastro', {
            userIp: extrairIp(req),
            error: mensagem,
            formData: req.body
        });
    }
};
