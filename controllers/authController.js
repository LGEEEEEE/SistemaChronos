const prisma = require('../config/prisma');
const bcrypt = require('bcryptjs');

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

        if (!emailNormalizado || !senha) {
            return res.render('login', { error: 'E-mail e senha são obrigatórios.' });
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
