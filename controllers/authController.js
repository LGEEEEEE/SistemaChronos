const crypto = require('crypto');
const prisma = require('../config/prisma');
const bcrypt = require('bcryptjs');
const emailService = require('../services/emailService');

exports.renderLoginFuncionario = (req, res) => {
    res.render('login', { error: req.query.erro, query: req.query });
};

exports.renderLoginRH = (req, res) => {
    res.redirect('/login');
};

exports.loginFuncionario = async (req, res) => {
    await processarLogin(req, res);
};

exports.loginRH = async (req, res) => {
    await processarLogin(req, res);
};

function empresaPrecisaRenovar(empresa) {
    if (!empresa || empresa.id === 1) return false;
    if (!empresa.ativo || !empresa.dataVencimento) return true;
    return new Date() > new Date(empresa.dataVencimento);
}

function regenerarSessao(req, user) {
    return new Promise((resolve, reject) => {
        req.session.regenerate((err) => {
            if (err) return reject(err);
            req.session.userId = user.id;
            req.session.userRole = user.role;
            req.session.empresaId = user.empresaId;
            req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
        });
    });
}

async function processarLogin(req, res) {
    try {
        const emailNormalizado = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const senha = typeof req.body.senha === 'string' ? req.body.senha : '';

        if (!emailNormalizado || !senha || emailNormalizado.length > 180 || senha.length > 128) {
            return res.render('login', { error: 'E-mail ou senha inválidos.' });
        }

        const user = await prisma.user.findUnique({
            where: { email: emailNormalizado },
            include: { empresa: true }
        });

        if (!user || !(await bcrypt.compare(senha, user.senha))) {
            return res.render('login', { error: 'E-mail ou senha incorretos.' });
        }

        if (user.role === 'funcionario' && empresaPrecisaRenovar(user.empresa)) {
            return res.render('login', { error: 'O acesso da sua empresa está suspenso. Procure o seu RH.' });
        }

        await regenerarSessao(req, user);

        if (user.role === 'superadmin') {
            return res.redirect('/superadmin/dashboard');
        }

        if (user.role === 'rh') {
            if (empresaPrecisaRenovar(user.empresa)) {
                return res.redirect('/planos?erro=assinatura_pendente');
            }
            return res.redirect('/rh/dashboard');
        }

        return res.redirect('/dashboard');
    } catch (error) {
        console.error("Erro interno no login:", error);
        res.render('login', { error: 'Erro interno do servidor. Tente novamente.' });
    }
}

exports.logout = (req, res) => {
    req.session.destroy(() => {
        res.redirect('/login');
    });
};

exports.renderTermos = async (req, res) => {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.session.userId } });
        if (user && user.termosAceitos) {
            return res.redirect(req.session.userRole === 'funcionario' ? '/dashboard' : '/rh/dashboard');
        }
        res.render('termos', { user });
    } catch (error) {
        console.error("Erro ao renderizar termos:", error);
        res.status(500).send("Erro interno ao carregar a política de privacidade.");
    }
};

exports.aceitarTermos = async (req, res) => {
    try {
        await prisma.user.update({
            where: { id: req.session.userId },
            data: { termosAceitos: true }
        });
        res.redirect(req.session.userRole === 'funcionario' ? '/dashboard' : '/rh/dashboard');
    } catch (error) {
        console.error("Erro ao aceitar termos:", error);
        res.status(500).send("Erro ao processar o aceite.");
    }
};

exports.renderEsqueciSenha = (req, res) => {
    res.render('esqueci_senha', { info: null, error: null });
};

exports.solicitarRecuperacaoSenha = async (req, res) => {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const mensagemPadrao = 'Se o e-mail informado pertencer a um administrador de empresa cadastrado, enviaremos o link de redefinição em instantes. Colaboradores devem solicitar a alteração de senha diretamente ao administrador da empresa.';

    if (!email) {
        return res.status(400).render('esqueci_senha', {
            info: null,
            error: 'Informe o e-mail do administrador da empresa.'
        });
    }

    try {
        const user = await prisma.user.findUnique({ where: { email } });

        // Recuperação por e-mail é exclusiva para administradores de empresa (role === 'rh').
        if (user && user.role === 'rh') {
            const tokenRaw = crypto.randomBytes(32).toString('hex');
            const tokenHash = crypto.createHash('sha256').update(tokenRaw).digest('hex');
            const expiresAt = new Date(Date.now() + 30 * 60 * 1000);

            await prisma.$transaction(async (tx) => {
                await tx.passwordResetToken.updateMany({
                    where: { userId: user.id, usedAt: null },
                    data: { usedAt: new Date() }
                });
                await tx.passwordResetToken.create({
                    data: { tokenHash, userId: user.id, expiresAt }
                });
            });

            const baseUrl = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).trim().replace(/\/$/, '');
            const link = `${baseUrl}/redefinir-senha/${tokenRaw}`;
            await emailService.enviarEmailRecuperacaoSenha({ para: user.email, nome: user.nome, link });
        }

        return res.render('esqueci_senha', { info: mensagemPadrao, error: null });
    } catch (error) {
        console.error('[Resend] Erro ao enviar recuperação de senha:', error);
        return res.status(500).render('esqueci_senha', {
            info: null,
            error: 'Não foi possível enviar o e-mail de recuperação no momento. Tente novamente em instantes.'
        });
    }
};

exports.renderRedefinirSenha = async (req, res) => {
    try {
        const token = typeof req.params.token === 'string' ? req.params.token.trim() : '';
        if (!/^[a-f0-9]{64}$/.test(token)) {
            return res.status(400).render('redefinir_senha', {
                tokenValido: false,
                token: '',
                error: 'Link de redefinição inválido ou expirado.'
            });
        }

        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const registro = await prisma.passwordResetToken.findUnique({
            where: { tokenHash },
            include: { user: { select: { id: true, role: true } } }
        });

        const valido = Boolean(
            registro &&
            !registro.usedAt &&
            registro.expiresAt > new Date() &&
            registro.user &&
            registro.user.role === 'rh'
        );

        if (!valido) {
            return res.status(400).render('redefinir_senha', {
                tokenValido: false,
                token: '',
                error: 'Este link de redefinição já foi utilizado ou expirou. Solicite um novo.'
            });
        }

        res.render('redefinir_senha', { tokenValido: true, token, error: null });
    } catch (error) {
        res.status(500).render('redefinir_senha', {
            tokenValido: false,
            token: '',
            error: 'Erro interno ao validar o link.'
        });
    }
};

exports.redefinirSenha = async (req, res) => {
    try {
        const token = typeof req.params.token === 'string' ? req.params.token.trim() : '';
        const novaSenha = typeof req.body.novaSenha === 'string' ? req.body.novaSenha : '';
        const confirmarSenha = typeof req.body.confirmarSenha === 'string' ? req.body.confirmarSenha : '';

        if (!/^[a-f0-9]{64}$/.test(token)) {
            return res.status(400).render('redefinir_senha', {
                tokenValido: false,
                token: '',
                error: 'Link de redefinição inválido.'
            });
        }

        if (novaSenha.length < 6 || novaSenha.length > 128 || novaSenha !== confirmarSenha) {
            return res.status(400).render('redefinir_senha', {
                tokenValido: true,
                token,
                error: 'A senha deve ter entre 6 e 128 caracteres e a confirmação deve coincidir.'
            });
        }

        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const senhaHash = await bcrypt.hash(novaSenha, 10);

        const sucesso = await prisma.$transaction(async (tx) => {
            const registro = await tx.passwordResetToken.findUnique({
                where: { tokenHash },
                include: { user: { select: { id: true, role: true } } }
            });

            if (!registro || registro.usedAt || registro.expiresAt <= new Date() || !registro.user || registro.user.role !== 'rh') {
                return false;
            }

            await tx.user.update({
                where: { id: registro.user.id },
                data: { senha: senhaHash }
            });

            await tx.passwordResetToken.updateMany({
                where: { userId: registro.user.id, usedAt: null },
                data: { usedAt: new Date() }
            });

            return true;
        });

        if (!sucesso) {
            return res.status(400).render('redefinir_senha', {
                tokenValido: false,
                token: '',
                error: 'Este link já foi utilizado ou expirou. Solicite um novo.'
            });
        }

        res.redirect('/login?msg=senha_redefinida');
    } catch (error) {
        console.error('Erro ao redefinir senha:', error);
        res.status(500).render('redefinir_senha', {
            tokenValido: false,
            token: '',
            error: 'Erro interno ao redefinir a senha.'
        });
    }
};
