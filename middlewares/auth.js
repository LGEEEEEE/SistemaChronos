const { BlockList, isIP } = require('net');
const prisma = require('../config/prisma');

function construirBlockList(configValor) {
    const blockList = new BlockList();
    const entradas = configValor
        .split(/[\n,]+/)
        .map(item => item.trim().replace(/^::ffff:/, ''))
        .filter(Boolean);

    for (const entrada of entradas) {
        if (entrada.includes('/')) {
            const [rede, prefixoStr] = entrada.split('/');
            const tipo = isIP(rede);
            const prefixo = Number(prefixoStr);
            const maxPrefixo = tipo === 6 ? 128 : 32;
            if (tipo && Number.isInteger(prefixo) && prefixo >= 0 && prefixo <= maxPrefixo) {
                blockList.addSubnet(rede, prefixo, tipo === 6 ? 'ipv6' : 'ipv4');
            }
        } else {
            const tipo = isIP(entrada);
            if (tipo) {
                blockList.addAddress(entrada, tipo === 6 ? 'ipv6' : 'ipv4');
            }
        }
    }
    return blockList;
}

function checarAutenticacao(req, res, next) {
    if (req.session.userId) {
        next();
    } else {
        res.redirect('/login');
    }
}

async function checarTermos(req, res, next) {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.session.userId } });
        if (!user) return res.redirect('/login');

        if (!user.termosAceitos) {
            return res.redirect('/termos');
        }

        next();
    } catch (error) {
        res.status(500).send("Erro ao validar política de privacidade.");
    }
}

async function checarAutorizacaoRH(req, res, next) {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.session.userId },
            include: { empresa: true }
        });
        if (user && user.role === 'rh' && req.session.userRole === 'rh') {
            if (user.empresaId && user.empresaId === req.session.empresaId) {
                next();
            } else {
                req.session.destroy(() => {
                    res.status(403).render('erro_generico', {
                        titulo: 'Sessão Inválida',
                        mensagem: 'A sua sessão de empresa foi corrompida ou alterada. Por favor, inicie sessão novamente.',
                        voltarLink: '/rh/login'
                    });
                });
            }
        } else {
            res.status(403).render('erro_generico', {
                titulo: 'Acesso Negado',
                mensagem: 'A sua sessão atual não tem permissão de administrador. Se iniciou sessão como colaborador noutra aba, a sua sessão de RH foi terminada.',
                voltarLink: '/rh/login'
            });
        }
    } catch (e) {
        res.status(500).render('erro_generico', {
            titulo: 'Erro Interno',
            mensagem: 'Ocorreu um erro ao verificar as suas permissões no sistema.',
            voltarLink: '/'
        });
    }
}

async function checarAutorizacaoSuperAdmin(req, res, next) {
    try {
        const user = await prisma.user.findUnique({ where: { id: req.session.userId } });
        if (user && user.role === 'superadmin' && req.session.userRole === 'superadmin') {
            next();
        } else {
            res.status(403).render('erro_generico', {
                titulo: 'Acesso Restrito',
                mensagem: 'Área de segurança máxima. Apenas o administrador do sistema pode aceder a esta rota.',
                voltarLink: '/'
            });
        }
    } catch (error) {
        res.status(500).render('erro_generico', {
            titulo: 'Erro Interno',
            mensagem: 'Ocorreu um erro ao verificar as permissões master.',
            voltarLink: '/'
        });
    }
}

async function restringirPorIP(req, res, next) {
    try {
        let empresaId = req.session.empresaId;

        if (!empresaId && req.session.userId) {
            const user = await prisma.user.findUnique({ where: { id: req.session.userId } });

            if (user && user.empresaId) {
                req.session.empresaId = user.empresaId;
                empresaId = user.empresaId;
            }
        }

        if (!empresaId) {
            return req.session.destroy(() => {
                res.redirect('/login?erro=sessao_invalida_sem_empresa');
            });
        }

        const configIp = await prisma.configuracao.findUnique({
            where: { empresaId_chave: { empresaId, chave: 'allowed_ips' } }
        });

        if (!configIp || !configIp.valor || configIp.valor.trim() === '') {
            return next();
        }

        const userIp = (req.ip || '').trim().replace(/^::ffff:/, '');
        const userIpTipo = isIP(userIp);
        const devIps = ['::1', '127.0.0.1'];

        const blockList = construirBlockList(configIp.valor);
        const isDev = process.env.NODE_ENV !== 'production';
        const ipPermitido = Boolean(userIpTipo && blockList.check(userIp, userIpTipo === 6 ? 'ipv6' : 'ipv4'));
        const isLocalhost = devIps.includes(userIp);

        if (ipPermitido || (isDev && isLocalhost)) {
            next();
        } else {
            res.status(403).render('erro_generico', {
                titulo: 'Acesso Negado por Rede',
                mensagem: `O registo de ponto não é permitido a partir desta localização (${userIp}).`,
                voltarLink: '/dashboard'
            });
        }
    } catch (error) {
        console.error("Erro CRÍTICO ao verificar restrição de IP:", error);
        res.status(500).render('erro_generico', {
            titulo: 'Erro Interno',
            mensagem: 'Falha ao verificar permissão de acesso pela rede.',
            voltarLink: '/dashboard'
        });
    }
}

async function checarStatusEmpresa(req, res, next) {
    try {
        const empresaId = req.session.empresaId;
        if (!empresaId) return next();

        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
        if (!empresa) {
            return res.status(403).render('erro_generico', {
                titulo: 'Acesso Inválido',
                mensagem: 'Empresa não encontrada no sistema.',
                voltarLink: '/login'
            });
        }

        // Empresa 1 (matriz) e imune a suspensao por vencimento de assinatura.
        if (empresa.id === 1) {
            return next();
        }

        const hoje = new Date();
        const vencimento = empresa.dataVencimento ? new Date(empresa.dataVencimento) : new Date(0);

        if (!empresa.ativo || !empresa.dataVencimento || hoje > vencimento) {
            if (req.session.userRole === 'rh') {
                return res.redirect('/planos?erro=assinatura_pendente');
            } else {
                return res.status(403).render('erro_generico', {
                    titulo: 'Acesso Suspenso',
                    mensagem: 'O acesso da sua empresa está temporariamente suspenso. Por favor, contacte o seu RH.',
                    voltarLink: '/login'
                });
            }
        }

        const umDiaEmMs = 1000 * 60 * 60 * 24;
        const diferencaDias = Math.ceil((vencimento - hoje) / umDiaEmMs);

        if (diferencaDias <= 5 && req.session.userRole === 'rh') {
            res.locals.avisoVencimento = diferencaDias;
        }

        next();
    } catch (error) {
        res.status(500).send('Erro ao verificar status da conta.');
    }
}

module.exports = {
    checarAutenticacao,
    checarAutorizacaoRH,
    checarAutorizacaoSuperAdmin,
    restringirPorIP,
    checarStatusEmpresa,
    checarTermos
};
