const crypto = require('crypto');
const prisma = require('../config/prisma');

const PLANOS = {
    starter: { nome: 'Plano Starter - Chronos', valor: 49.90, limiteFuncionarios: 5 },
    pro: { nome: 'Plano Profissional - Chronos', valor: 149.90, limiteFuncionarios: 20 }
};

function tokensIguais(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

const STATUS_PAGOS = new Set(['CONFIRMED', 'RECEIVED']);

function getAsaasBaseUrl() {
    if (process.env.ASAAS_API_URL) {
        return process.env.ASAAS_API_URL.trim().replace(/\/$/, '');
    }
    const env = (process.env.ASAAS_ENV || 'sandbox').trim().toLowerCase();
    return env === 'production'
        ? 'https://api.asaas.com/v3'
        : 'https://api-sandbox.asaas.com/v3';
}

function getAsaasApiKey() {
    return (process.env.ASAAS_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
}

function getAsaasWebhookToken() {
    return (process.env.ASAAS_WEBHOOK_TOKEN || '').trim().replace(/^['"]|['"]$/g, '');
}

function getAsaasHeaders(apiKey) {
    return {
        'Content-Type': 'application/json',
        'User-Agent': 'SistemaChronos/1.0',
        'access_token': apiKey
    };
}

async function buscarExternalReferenceDoLink(paymentLinkId, apiKey) {
    if (!paymentLinkId || !apiKey) return null;
    try {
        const resp = await fetch(`${getAsaasBaseUrl()}/paymentLinks/${paymentLinkId}`, {
            headers: getAsaasHeaders(apiKey)
        });
        if (!resp.ok) return null;
        const linkData = await resp.json();
        return linkData.externalReference || null;
    } catch {
        return null;
    }
}

async function ativarAssinaturaEmpresa(empresaId, planoComprado, paymentId, valorPago, statusPago) {
    if (!Number.isInteger(empresaId) || empresaId <= 0) return false;

    const planoChave = PLANOS[planoComprado] ? planoComprado : 'starter';
    const planoConfig = PLANOS[planoChave];
    const valorRegistro = Number.isFinite(Number(valorPago)) && Number(valorPago) >= 0
        ? Number(valorPago)
        : planoConfig.valor;

    try {
        const resultado = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Empresa" WHERE id = ${empresaId} FOR UPDATE`;

            if (paymentId) {
                const existente = await tx.pagamento.findUnique({ where: { asaasPaymentId: String(paymentId) } });
                if (existente) return { ativado: true, duplicado: true };
            }

            const empresa = await tx.empresa.findUnique({ where: { id: empresaId } });
            if (!empresa) return { ativado: false, duplicado: false };

            const hoje = new Date();
            const baseVencimento = empresa.dataVencimento && new Date(empresa.dataVencimento) > hoje
                ? new Date(empresa.dataVencimento)
                : new Date(hoje);
            baseVencimento.setDate(baseVencimento.getDate() + 30);

            if (paymentId) {
                await tx.pagamento.create({
                    data: {
                        asaasPaymentId: String(paymentId),
                        plano: planoChave,
                        valor: valorRegistro,
                        status: statusPago || 'CONFIRMED',
                        empresaId: empresa.id
                    }
                });
            }

            await tx.empresa.update({
                where: { id: empresa.id },
                data: {
                    ativo: true,
                    dataVencimento: baseVencimento,
                    plano: planoChave,
                    limiteFuncionarios: planoConfig.limiteFuncionarios,
                    valorMensalidade: planoConfig.valor
                }
            });

            return { ativado: true, duplicado: false, vencimento: baseVencimento };
        });

        if (resultado.ativado && !resultado.duplicado) {
            console.log(`[Asaas] Empresa ${empresaId} ativada/renovada para o plano ${planoChave} (vencimento: ${resultado.vencimento.toISOString()}).`);
        }
        return resultado.ativado;
    } catch (error) {
        if (error.code === 'P2002') return true;
        throw error;
    }
}

exports.renderPlanos = async (req, res) => {
    if (req.session.userId && req.session.userRole === 'funcionario') {
        return res.redirect('/dashboard');
    }

    let empresaAtiva = false;
    let dataVencimentoAtual = '';
    if (req.session.empresaId) {
        const empresa = await prisma.empresa.findUnique({ where: { id: Number(req.session.empresaId) } });
        if (empresa) {
            empresaAtiva = empresa.ativo;
            dataVencimentoAtual = empresa.dataVencimento ? new Date(empresa.dataVencimento).toISOString() : '';
        }
    }

    res.render('planos', {
        empresaId: req.session.empresaId || '',
        userRole: req.session.userRole || 'visitante',
        empresaAtiva,
        dataVencimentoAtual,
        query: req.query
    });
};

exports.checkout = async (req, res) => {
    try {
        if (!req.session.userId || !req.session.empresaId || req.session.userRole !== 'rh') {
            return res.status(401).json({ error: 'Sessão expirada. Faça login como administrador da empresa.' });
        }

        const apiKey = getAsaasApiKey();
        if (!apiKey) {
            return res.status(503).json({ error: 'Gateway de pagamento não configurado no servidor.' });
        }

        const empresaId = req.session.empresaId;
        const { plano } = req.body;
        if (!PLANOS[plano]) {
            return res.status(400).json({ error: 'Plano selecionado inválido para contratação online.' });
        }
        const planoConfig = PLANOS[plano];
        const planoChave = plano;
        const baseUrl = (process.env.BASE_URL || 'http://localhost:3000').trim().replace(/\/$/, '');

        const payload = {
            name: planoConfig.nome,
            description: `Assinatura mensal - ${planoConfig.nome}`,
            value: planoConfig.valor,
            billingType: 'UNDEFINED',
            chargeType: 'DETACHED',
            dueDateLimitDays: 3,
            externalReference: empresaId ? `${empresaId}:::${planoChave}` : 'sem_id_ainda'
        };

        const ehUrlPublica = baseUrl.startsWith('https://') && !baseUrl.includes('localhost') && !baseUrl.includes('127.0.0.1');
        if (ehUrlPublica) {
            payload.callback = {
                successUrl: `${baseUrl}/pagamento/sucesso`,
                autoRedirect: true
            };
        }

        let response = await fetch(`${getAsaasBaseUrl()}/paymentLinks`, {
            method: 'POST',
            headers: getAsaasHeaders(apiKey),
            body: JSON.stringify(payload)
        });
        let data = await response.json();

        // Se o domínio em BASE_URL ainda não estiver cadastrado em Minha Conta no Asaas, reenvia sem callback.
        if (!response.ok && payload.callback && JSON.stringify(data).includes('successUrl')) {
            delete payload.callback;
            response = await fetch(`${getAsaasBaseUrl()}/paymentLinks`, {
                method: 'POST',
                headers: getAsaasHeaders(apiKey),
                body: JSON.stringify(payload)
            });
            data = await response.json();
        }

        if (!response.ok || !data.url) {
            console.error('[Asaas] Erro ao criar link de pagamento:', data);
            return res.status(502).json({ error: 'Não foi possível gerar o link de pagamento no Asaas.' });
        }

        res.json({
            paymentLinkId: data.id,
            checkoutUrl: data.url,
            init_point: data.url
        });
    } catch (error) {
        console.error('[Asaas] Erro checkout:', error);
        res.status(500).json({ error: 'Erro interno ao processar checkout.' });
    }
};

exports.webhook = async (req, res) => {
    try {
        const webhookTokenEsperado = getAsaasWebhookToken();
        if (webhookTokenEsperado) {
            const tokenRecebido = req.headers['asaas-access-token'];
            if (!tokensIguais(tokenRecebido, webhookTokenEsperado)) {
                console.warn('[Asaas Webhook] Rejeitado por token inválido.');
                return res.status(401).json({ error: 'Token de webhook inválido.' });
            }
        }

        const { event, payment } = req.body || {};
        console.log(`[Asaas Webhook] Evento=${event || 'N/A'} Status=${payment?.status || 'N/A'} PaymentId=${payment?.id || 'N/A'} Ref=${payment?.externalReference || 'N/A'} Link=${payment?.paymentLink || 'N/A'}`);

        res.status(200).json({ received: true });

        const pagamentoAprovado =
            event === 'PAYMENT_CONFIRMED' ||
            event === 'PAYMENT_RECEIVED' ||
            STATUS_PAGOS.has(payment?.status);

        if (!pagamentoAprovado || !payment) return;

        let referencia = payment.externalReference;
        if (!referencia && payment.paymentLink) {
            referencia = await buscarExternalReferenceDoLink(payment.paymentLink, getAsaasApiKey());
        }

        if (!referencia || referencia === 'sem_id_ainda') {
            console.warn('[Asaas Webhook] Pagamento aprovado sem externalReference identificável.');
            return;
        }

        const [empresaIdStr, planoComprado] = referencia.split(':::');
        await ativarAssinaturaEmpresa(Number(empresaIdStr), planoComprado, payment.id, payment.value, payment.status);
    } catch (error) {
        console.error('[Asaas] Erro Webhook:', error);
    }
};

exports.verificarStatus = async (req, res) => {
    try {
        if (!req.session.userId) {
            return res.status(401).json({ ativo: false, plano: null, dataVencimento: null });
        }

        const empresaId = Number(req.params.id);
        const permitido = req.session.userRole === 'superadmin' || empresaId === req.session.empresaId;
        if (!empresaId || isNaN(empresaId) || !permitido) {
            return res.status(403).json({ ativo: false, plano: null, dataVencimento: null });
        }

        const paymentLinkId = typeof req.query.paymentLinkId === 'string' ? req.query.paymentLinkId.trim() : '';
        const planoQuery = typeof req.query.plano === 'string' ? req.query.plano.trim() : 'starter';
        const apiKey = getAsaasApiKey();

        // Fallback ativo caso o webhook ainda não tenha chegado (ex.: túnel offline ou atraso de fila).
        if (paymentLinkId && apiKey) {
            try {
                const resp = await fetch(`${getAsaasBaseUrl()}/payments?paymentLink=${encodeURIComponent(paymentLinkId)}`, {
                    headers: getAsaasHeaders(apiKey)
                });
                if (resp.ok) {
                    const listData = await resp.json();
                    const pagamentoPago = Array.isArray(listData.data)
                        ? listData.data.find(p => STATUS_PAGOS.has(p.status))
                        : null;

                    if (pagamentoPago) {
                        const ref = pagamentoPago.externalReference || `${empresaId}:::${planoQuery}`;
                        const [, planoRef] = ref.split(':::');
                        await ativarAssinaturaEmpresa(empresaId, planoRef || planoQuery, pagamentoPago.id, pagamentoPago.value, pagamentoPago.status);
                    }
                }
            } catch {
                // Silencioso: retorna o status atual do banco mesmo se a consulta auxiliar falhar.
            }
        }

        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });

        res.json({
            ativo: empresa ? empresa.ativo : false,
            plano: empresa ? empresa.plano : 'starter',
            dataVencimento: empresa?.dataVencimento ? new Date(empresa.dataVencimento).toISOString() : null
        });
    } catch {
        res.json({ ativo: false, plano: null, dataVencimento: null });
    }
};

exports.sucesso = (req, res) => {
    res.send(`<!DOCTYPE html><html lang="pt-BR">
        <head><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Pagamento Aprovado - Chronos</title>
        <link href="https://cdn.jsdelivr.net/npm/bootstrap@5.3.2/dist/css/bootstrap.min.css" rel="stylesheet">
        </head>
        <body class="d-flex align-items-center justify-content-center vh-100" style="background-color: #f8fafc;">
        <div class="text-center bg-white p-5 rounded-3 shadow-sm border" style="max-width: 480px; width: 100%;">
        <span class="badge bg-success-subtle text-success border border-success-subtle px-3 py-2 mb-3">Confirmado</span>
        <h3 class="fw-bold text-dark">Pagamento Recebido</h3>
        <p class="text-muted mb-4">Sua assinatura foi ativada com sucesso. Você já pode acessar o painel e gerenciar sua equipe.</p>
        <a href="/rh/login" class="btn btn-primary w-100 fw-semibold py-2">Acessar Painel RH</a>
        <p class="text-muted small mt-3 mb-0">Você já pode fechar a guia de pagamento do Asaas.</p>
        </div></body></html>`);
};
