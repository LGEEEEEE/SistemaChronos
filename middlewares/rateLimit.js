const tentativasPorIp = new Map();
const MAX_ENTRADAS_MEMORIA = 10000;

function limparExpirados(agora) {
    for (const [chave, valor] of tentativasPorIp.entries()) {
        if (agora > valor.expiraEm) {
            tentativasPorIp.delete(chave);
        }
    }
    if (tentativasPorIp.size >= MAX_ENTRADAS_MEMORIA) {
        const excesso = tentativasPorIp.size - Math.floor(MAX_ENTRADAS_MEMORIA * 0.8);
        let removidos = 0;
        for (const chave of tentativasPorIp.keys()) {
            tentativasPorIp.delete(chave);
            if (++removidos >= excesso) break;
        }
    }
}

function criarRateLimiter({ janelaMs = 15 * 60 * 1000, maxTentativas = 20, mensagem = 'Muitas tentativas. Aguarde alguns minutos e tente novamente.' } = {}) {
    return (req, res, next) => {
        const ip = (req.ip || 'unknown').replace(/^::ffff:/, '');
        const chave = `${req.baseUrl}${req.path}:${ip}`;
        const agora = Date.now();

        if (tentativasPorIp.size >= 5000) {
            limparExpirados(agora);
        }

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
