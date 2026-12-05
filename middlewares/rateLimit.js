const tentativasPorIp = new Map();

function criarRateLimiter({ janelaMs = 15 * 60 * 1000, maxTentativas = 20, mensagem = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' } = {}) {
    return (req, res, next) => {
        const ip = (req.ip || 'unknown').replace(/^::ffff:/, '');
        const chave = `${req.baseUrl}${req.path}:${ip}`;
        const agora = Date.now();

        const registro = tentativasPorIp.get(chave);
        if (!registro || agora > registro.expiraEm) {
            tentativasPorIp.set(chave, { contagem: 1, expiraEm: agora + janelaMs });
            return next();
        }

        registro.contagem += 1;
        if (registro.contagem > maxTentativas) {
            if (req.accepts('html')) {
                return res.status(429).render('erro_generico', {
                    titulo: 'Muitas Tentativas',
                    mensagem,
                    voltarLink: '/login'
                });
            }
            return res.status(429).json({ error: mensagem });
        }

        return next();
    };
}

module.exports = { criarRateLimiter };
