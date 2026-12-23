const { isIP } = require('net');
const prisma = require('../config/prisma');
const sharp = require('sharp');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const ejs = require('ejs');
const { createClient } = require('@supabase/supabase-js');
const faceService = require('../services/faceService');
const jornadaService = require('../services/jornadaService');
const afdService = require('../services/afdService');

// --- CONFIGURAÇÃO SUPABASE (APENAS LOGO DA EMPRESA) ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null;

let lancadorPdfPromise = null;

async function obterLancadorPdf() {
    if (!lancadorPdfPromise) {
        lancadorPdfPromise = (async () => {
            const chromiumSistema = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
            if (fs.existsSync(chromiumSistema)) {
                return {
                    puppeteer: require('puppeteer-core'),
                    launchOptions: {
                        executablePath: chromiumSistema,
                        headless: true,
                        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
                    }
                };
            }

            if (process.env.NODE_ENV === 'production') {
                const chromium = require('@sparticuz/chromium');
                return {
                    puppeteer: require('puppeteer-core'),
                    launchOptions: {
                        executablePath: await chromium.executablePath(),
                        headless: chromium.headless,
                        args: [...chromium.args, '--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
                    }
                };
            }

            return {
                puppeteer: require('puppeteer'),
                launchOptions: {
                    headless: true,
                    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
                }
            };
        })().catch((err) => {
            lancadorPdfPromise = null;
            throw err;
        });
    }
    return lancadorPdfPromise;
}

const DIAS_VALIDOS = new Set(['0', '1', '2', '3', '4', '5', '6']);
const REGEX_HORA = /^\d{2}:\d{2}(:\d{2})?$/;
const REGEX_DATA = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DIAS_RELATORIO = 366;

function normalizarDiasTrabalho(diasTrabalho) {
    const lista = Array.isArray(diasTrabalho)
        ? diasTrabalho
        : (typeof diasTrabalho === 'string' ? diasTrabalho.split(',') : []);
    const filtrados = [...new Set(lista.map(d => String(d).trim()).filter(d => DIAS_VALIDOS.has(d)))];
    return filtrados.length > 0 ? filtrados.join(',') : '1,2,3,4,5';
}

async function carregarDadosPeriodo(empresaId, funcionarioId, dataInicio, dataFim) {
    if (!REGEX_DATA.test(String(dataInicio || '')) || !REGEX_DATA.test(String(dataFim || ''))) {
        throw new Error('Formato de data inválido.');
    }

    const listaFuncionarios = await prisma.user.findMany({
        where: { role: { in: ['funcionario', 'rh'] }, empresaId },
        orderBy: { nome: 'asc' }
    });

    const funcionariosParaProcessar = funcionarioId && funcionarioId !== 'todos'
        ? listaFuncionarios.filter(f => f.id === Number(funcionarioId))
        : listaFuncionarios;

    const ids = funcionariosParaProcessar.map(u => u.id);
    const dtInicio = new Date(`${dataInicio}T00:00:00-03:00`);
    const dtFim = new Date(`${dataFim}T23:59:59-03:00`);

    if (isNaN(dtInicio) || isNaN(dtFim) || dtInicio > dtFim) {
        throw new Error('Período de datas inválido.');
    }

    const diffDias = Math.ceil((dtFim - dtInicio) / (1000 * 60 * 60 * 24));
    if (diffDias > MAX_DIAS_RELATORIO) {
        throw new Error('O período máximo permitido por consulta é de 366 dias.');
    }

    const dtFimConsulta = new Date(dtFim.getTime() + (12 * 60 * 60 * 1000));

    const [registros, ferias, feriados, abonos, configAlmoco] = await Promise.all([
        ids.length > 0
            ? prisma.registroPonto.findMany({ where: { userId: { in: ids }, timestamp: { gte: dtInicio, lte: dtFimConsulta } }, orderBy: { timestamp: 'asc' } })
            : [],
        ids.length > 0
            ? prisma.ferias.findMany({ where: { userId: { in: ids } } })
            : [],
        prisma.feriado.findMany({ where: { empresaId } }),
        ids.length > 0
            ? prisma.abono.findMany({ where: { userId: { in: ids } } })
            : [],
        prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'duracao_almoco_minutos' } } })
    ]);

    return {
        listaFuncionarios,
        funcionariosParaProcessar,
        registros,
        ferias,
        feriados,
        abonos,
        duracaoAlmoco: configAlmoco ? parseInt(configAlmoco.valor, 10) : 60
    };
}

// =================================================================
// FUNÇÕES DA DASHBOARD E CONFIGURAÇÕES
// =================================================================

exports.renderDashboard = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const todosUsuarios = await prisma.user.findMany({
            where: { role: { in: ['funcionario', 'rh'] }, empresaId },
            orderBy: { nome: 'asc' }
        });
        const hoje = new Date();
        const inicioDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 0, 0, 0, 0);
        const fimDoDia = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate(), 23, 59, 59, 999);

        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
        let diasParaVencer = null;
        if (empresa && empresa.dataVencimento) {
            const vencimento = new Date(empresa.dataVencimento);
            const diffEmMs = vencimento - hoje;
            diasParaVencer = Math.ceil(diffEmMs / (1000 * 60 * 60 * 24));
        }

        const idsDosFuncionarios = todosUsuarios.map(u => u.id);
        let registrosDeHoje = [], todasFerias = [];

        if (idsDosFuncionarios.length > 0) {
            [registrosDeHoje, todasFerias] = await Promise.all([
                prisma.registroPonto.findMany({
                    where: { userId: { in: idsDosFuncionarios }, timestamp: { gte: inicioDoDia, lte: fimDoDia } },
                    orderBy: [{ userId: 'asc' }, { timestamp: 'asc' }]
                }),
                prisma.ferias.findMany({
                    where: { userId: { in: idsDosFuncionarios } },
                    orderBy: { dataInicio: 'desc' }
                })
            ]);
        }

        const configAlmoco = await prisma.configuracao.findUnique({
            where: { empresaId_chave: { empresaId, chave: 'duracao_almoco_minutos' } }
        });
        const duracaoAlmocoAtual = configAlmoco ? configAlmoco.valor : '60';

        const registrosPorUsuario = {};
        registrosDeHoje.forEach(r => { (registrosPorUsuario[r.userId] = registrosPorUsuario[r.userId] || []).push(r); });

        const feriasPorUsuario = {};
        todasFerias.forEach(f => { (feriasPorUsuario[f.userId] = feriasPorUsuario[f.userId] || []).push(f); });

        const diaHojeStr = jornadaService.formatarDataISO(hoje);
        const horasPorUsuario = {}, expedientes = {}, statusPorUsuario = {};
        todosUsuarios.forEach(u => {
            const regs = registrosPorUsuario[u.id] || [];
            horasPorUsuario[u.id] = jornadaService.calcularHorasTrabalhadas(regs);
            expedientes[u.id] = jornadaService.getHorarioExpediente(u, hoje);

            if (jornadaService.estaDeFeriasNoDia(feriasPorUsuario[u.id] || [], u.id, diaHojeStr)) {
                statusPorUsuario[u.id] = 'ferias';
            } else if (regs.length === 0) {
                statusPorUsuario[u.id] = 'ausente';
            } else if (regs.some(r => r.tipo === 'Saida')) {
                statusPorUsuario[u.id] = 'finalizado';
            } else if (regs.some(r => r.tipo === 'Saida Almoço') && !regs.some(r => r.tipo === 'Volta Almoço')) {
                statusPorUsuario[u.id] = 'almoco';
            } else {
                statusPorUsuario[u.id] = 'trabalhando';
            }
        });

        res.render('rh_dashboard', {
            usuarios: todosUsuarios,
            registros: registrosPorUsuario,
            horas: horasPorUsuario,
            expedientes,
            statusPorUsuario,
            ferias: feriasPorUsuario,
            duracaoAlmocoAtual,
            query: req.query,
            userIdLogado: req.session.userId,
            diasParaVencer,
            empresa
        });
    } catch (error) {
        console.error("Erro dashboard RH:", error);
        res.status(500).send('Erro ao carregar dashboard.');
    }
};

exports.salvarConfiguracoes = async (req, res) => {
    try {
        const minutos = parseInt(req.body.duracaoAlmocoMinutos, 10);
        if (!Number.isInteger(minutos) || minutos < 0 || minutos > 240) {
            return res.status(400).send('Duração de almoço inválida (permitido: 0 a 240 minutos).');
        }
        await prisma.configuracao.upsert({
            where: { empresaId_chave: { empresaId: req.session.empresaId, chave: 'duracao_almoco_minutos' } },
            update: { valor: String(minutos) },
            create: { chave: 'duracao_almoco_minutos', valor: String(minutos), empresaId: req.session.empresaId }
        });
        res.redirect('/rh/dashboard?msg=config_salva');
    } catch (error) { res.status(500).send('Erro.'); }
};

function extrairRedeWifi(ip) {
    const limpo = (ip || '').trim().replace(/^::ffff:/, '');
    if (isIP(limpo) !== 6 || limpo === '::1') return limpo;

    const partes = limpo.split('::');
    const esq = partes[0] ? partes[0].split(':').filter(Boolean) : [];
    const dir = partes[1] ? partes[1].split(':').filter(Boolean) : [];
    const zeros = Array(Math.max(0, 8 - esq.length - dir.length)).fill('0');
    const completo = [...esq, ...zeros, ...dir];
    return `${completo.slice(0, 4).join(':')}::/64`;
}

exports.renderEditarEmpresa = async (req, res) => {
    try {
        const empresaId = req.session.empresaId;
        const [empresa, configIp, totalFuncionarios, pagamentos] = await Promise.all([
            prisma.empresa.findUnique({ where: { id: empresaId } }),
            prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'allowed_ips' } } }),
            prisma.user.count({ where: { empresaId, role: 'funcionario' } }),
            prisma.pagamento.findMany({ where: { empresaId }, orderBy: { createdAt: 'desc' }, take: 20 })
        ]);

        let diasParaVencer = null;
        if (empresa && empresa.dataVencimento) {
            const hoje = new Date();
            diasParaVencer = Math.ceil((new Date(empresa.dataVencimento) - hoje) / (1000 * 60 * 60 * 24));
        }

        let userIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip;
        if (typeof userIp === 'string') userIp = userIp.split(',')[0].trim().replace(/^::ffff:/, '');
        if (userIp === '::1') userIp = '127.0.0.1';
        const userRedeWifi = extrairRedeWifi(userIp);

        res.render('editar_empresa', {
            empresa,
            allowedIps: configIp ? configIp.valor : '',
            userIp,
            userRedeWifi,
            diasParaVencer,
            totalFuncionarios,
            pagamentos,
            query: req.query
        });
    } catch (error) {
        console.error("Erro ao carregar empresa:", error);
        res.status(500).send("Erro ao carregar dados.");
    }
};

exports.editarEmpresa = async (req, res) => {
    try {
        const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
        const cnpj = typeof req.body.cnpj === 'string' ? req.body.cnpj.trim() : '';
        const valorIps = typeof req.body.allowedIps === 'string' ? req.body.allowedIps.trim() : '';
        if (!nome || nome.length > 120) return res.redirect('/rh/empresa?erro=nome_vazio');
        if (cnpj.length > 24 || valorIps.length > 2000) return res.status(400).send('Campos excedem o tamanho permitido.');

        await prisma.configuracao.upsert({
            where: { empresaId_chave: { empresaId: req.session.empresaId, chave: 'allowed_ips' } },
            update: { valor: valorIps },
            create: { chave: 'allowed_ips', valor: valorIps, empresaId: req.session.empresaId }
        });

        await prisma.empresa.update({
            where: { id: req.session.empresaId },
            data: { nome, cnpj: cnpj !== '' ? cnpj : null }
        });
        res.redirect('/rh/empresa?msg=dados_salvos');
    } catch (error) {
        if (error.code === 'P2002') {
            return res.redirect('/rh/empresa?erro=cnpj_duplicado');
        }
        res.status(500).send('Erro ao guardar.');
    }
};

exports.atualizarLogo = async (req, res) => {
    try {
        if (!req.file) return res.status(400).send('Nenhuma imagem enviada.');
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)) {
            return res.status(400).send('Formato de imagem inválido. Envie JPG, PNG ou WebP.');
        }
        const empresaId = req.session.empresaId;
        const bufferComprimido = await sharp(req.file.buffer)
            .resize({ width: 400, height: 400, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer();

        let logoUrl = `data:image/webp;base64,${bufferComprimido.toString('base64')}`;

        if (supabase) {
            const fileName = `logo_${empresaId}_${Date.now()}.webp`;

            const { error } = await supabase.storage
                .from('ponto-comprovantes')
                .upload(fileName, bufferComprimido, { contentType: 'image/webp' });

            if (error) throw error;

            const { data } = supabase.storage.from('ponto-comprovantes').getPublicUrl(fileName);
            logoUrl = data.publicUrl;
        }

        await prisma.empresa.update({
            where: { id: empresaId },
            data: { logoPath: logoUrl }
        });
        res.redirect('/rh/empresa?msg=logo_atualizada');
    } catch (error) {
        console.error("Erro ao atualizar logo:", error);
        if (error.statusCode === '413' || error.status === 400) {
            return res.redirect('/rh/empresa?erro=arquivo_muito_grande');
        }
        res.status(500).send('Erro interno ao atualizar a logo da empresa.');
    }
};

// =================================================================
// FUNÇÕES DE FUNCIONÁRIOS E REGISTROS
// =================================================================

exports.renderCadastro = (req, res) => res.render('cadastro');

exports.cadastrarFuncionario = async (req, res) => {
    const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const senha = typeof req.body.senha === 'string' ? req.body.senha : '';

    if (!nome || !email || senha.length < 6 || senha.length > 128 || nome.length > 120 || email.length > 180) {
        return res.status(400).render('erro_generico', {
            titulo: 'Dados Inválidos',
            mensagem: 'Informe nome (até 120 caracteres), e-mail válido e senha entre 6 e 128 caracteres.',
            voltarLink: '/cadastro'
        });
    }

    try {
        if (req.file && (!req.file.mimetype || !req.file.mimetype.startsWith('image/'))) {
            return res.status(400).render('erro_generico', {
                titulo: 'Arquivo Inválido',
                mensagem: 'Envie um arquivo de imagem válido para a biometria facial.',
                voltarLink: '/cadastro'
            });
        }

        const senhaHash = await bcrypt.hash(senha, 10);
        const diasTrabalhoStr = normalizarDiasTrabalho(req.body.diasTrabalho);

        let descritorFacial = null;
        if (req.file) {
            descritorFacial = await faceService.extrairDescritor(req.file.buffer);
            if (!descritorFacial) {
                throw new Error("Rosto não detectado. Tente uma foto com iluminação melhor.");
            }
        }

        const empresaId = req.session.empresaId;
        const novoFuncionario = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Empresa" WHERE id = ${empresaId} FOR UPDATE`;

            const empresa = await tx.empresa.findUnique({ where: { id: empresaId } });
            if (!empresa) {
                const err = new Error('Empresa não encontrada.');
                err.status = 404;
                throw err;
            }

            if (empresa.id !== 1) {
                const contagemFuncionarios = await tx.user.count({
                    where: { empresaId, role: 'funcionario' }
                });

                if (contagemFuncionarios >= empresa.limiteFuncionarios) {
                    const err = new Error(`O seu plano atual permite até ${empresa.limiteFuncionarios} colaboradores. Acesse "Definições da Empresa" para fazer upgrade ou solicitar o plano Enterprise.`);
                    err.code = 'PLAN_LIMIT';
                    err.status = 403;
                    throw err;
                }
            }

            return tx.user.create({
                data: {
                    nome,
                    email,
                    senha: senhaHash,
                    role: 'funcionario',
                    empresaId,
                    diasTrabalho: diasTrabalhoStr,
                    faceDescriptor: descritorFacial ? faceService.serializarDescritor(descritorFacial) : null
                }
            });
        });

        if (descritorFacial) {
            faceService.atualizarCache(novoFuncionario.id, descritorFacial);
        }

        res.redirect('/rh/dashboard?msg=func_cadastrado');
    } catch (error) {
        if (error.code === 'PLAN_LIMIT') {
            return res.status(403).render('erro_generico', {
                titulo: 'Limite de Plano Atingido',
                mensagem: error.message,
                voltarLink: '/rh/dashboard'
            });
        }
        if (error.code === 'P2002') {
            return res.status(400).render('erro_generico', { titulo: 'E-mail já em uso', mensagem: 'Já existe um colaborador cadastrado com este e-mail.', voltarLink: '/cadastro' });
        }
        res.status(error.status || 500).render('erro_generico', { titulo: 'Não foi possível cadastrar', mensagem: error.message || 'Erro interno no cadastro.', voltarLink: '/cadastro' });
    }
};

exports.deletarFuncionario = async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (id === req.session.userId) {
            return res.redirect('/rh/dashboard?erro=auto_exclusao');
        }

        const funcionario = await prisma.user.findFirst({
            where: { id, empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Funcionário não encontrado ou não pertence à sua empresa.');

        await prisma.user.delete({ where: { id: funcionario.id } });
        faceService.removerDoCache(funcionario.id);

        res.redirect('/rh/dashboard?msg=func_deletado');
    } catch (error) {
        res.status(500).send('Erro interno ao excluir.');
    }
};

exports.renderEditarFuncionario = async (req, res) => {
    try {
        const funcionario = await prisma.user.findFirst({
            where: { id: Number(req.params.id), empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Funcionário não encontrado.');
        res.render('editar_funcionario', { funcionario });
    } catch (error) { res.status(500).send('Erro.'); }
};

exports.editarFuncionario = async (req, res) => {
    try {
        const funcionarioId = Number(req.params.id);
        const funcionario = await prisma.user.findFirst({
            where: { id: funcionarioId, empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Funcionário não encontrado.');

        const nome = typeof req.body.nome === 'string' ? req.body.nome.trim() : '';
        const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const senha = typeof req.body.senha === 'string' ? req.body.senha : '';

        if (!nome || !email || nome.length > 120 || email.length > 180) {
            return res.status(400).send('Nome e e-mail são obrigatórios.');
        }
        if (senha.trim() !== '' && (senha.length < 6 || senha.length > 128)) {
            return res.status(400).send('A nova senha deve ter entre 6 e 128 caracteres.');
        }

        const diasTrabalhoStr = normalizarDiasTrabalho(req.body.diasTrabalho);
        const dadosParaAtualizar = { nome, email, diasTrabalho: diasTrabalhoStr };
        if (senha.trim() !== '') dadosParaAtualizar.senha = await bcrypt.hash(senha, 10);

        let novoDescritor = null;
        if (req.file) {
            if (!req.file.mimetype || !req.file.mimetype.startsWith('image/')) {
                return res.status(400).send('Arquivo de imagem inválido.');
            }
            novoDescritor = await faceService.extrairDescritor(req.file.buffer);
            if (!novoDescritor) {
                throw new Error("Rosto não detectado na nova foto.");
            }
            dadosParaAtualizar.faceDescriptor = faceService.serializarDescritor(novoDescritor);
        }

        await prisma.user.update({
            where: { id: funcionario.id },
            data: dadosParaAtualizar
        });

        if (novoDescritor) {
            faceService.atualizarCache(funcionario.id, novoDescritor);
        }

        res.redirect('/rh/dashboard?msg=func_editado');
    } catch (error) {
        if (error.code === 'P2002') {
            return res.status(400).send('Este e-mail já está em uso por outro usuário.');
        }
        console.error('Erro ao editar funcionário:', error);
        const msgSegura = error.message && error.message.includes('Rosto não detectado')
            ? error.message
            : 'Não foi possível salvar os dados do colaborador.';
        res.status(500).send(msgSegura);
    }
};

exports.definirHorario = async (req, res) => {
    try {
        const { horarioEntrada, horarioSaida } = req.body;
        if (!REGEX_HORA.test(String(horarioEntrada || '')) || !REGEX_HORA.test(String(horarioSaida || ''))) {
            return res.status(400).send('Formato de horário inválido.');
        }

        await prisma.user.updateMany({
            where: { id: Number(req.params.id), empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } },
            data: { horarioEntrada, horarioSaida }
        });
        res.redirect('/rh/dashboard?msg=horario_definido');
    } catch (error) { res.status(500).send('Erro.'); }
};

exports.agendarFerias = async (req, res) => {
    try {
        const { dataInicio, dataFim, funcionarioId } = req.body;
        if (!REGEX_DATA.test(String(dataInicio || '')) || !REGEX_DATA.test(String(dataFim || '')) || dataInicio > dataFim) {
            return res.status(400).send('Período de férias inválido.');
        }

        const funcionario = await prisma.user.findFirst({
            where: { id: Number(funcionarioId), empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Funcionário não encontrado.');

        await prisma.ferias.create({
            data: { dataInicio, dataFim, userId: funcionario.id }
        });
        res.redirect('/rh/dashboard?msg=func_editado');
    } catch (error) { res.status(500).send('Erro.'); }
};

exports.excluirFerias = async (req, res) => {
    try {
        const feriasId = Number(req.params.id);
        const empresaId = req.session.empresaId;
        if (!Number.isInteger(feriasId) || feriasId <= 0 || !empresaId) {
            return res.status(400).send('Requisição inválida.');
        }

        const ferias = await prisma.ferias.findUnique({
            where: { id: feriasId },
            include: { user: { select: { id: true, nome: true, empresaId: true } } }
        });

        if (!ferias) return res.status(404).send('Período de férias não encontrado.');
        if (!ferias.user || ferias.user.empresaId !== empresaId) {
            return res.status(403).send('Acesso negado.');
        }

        await prisma.$transaction(async (tx) => {
            await tx.ferias.delete({ where: { id: ferias.id } });
            await tx.logAuditoria.create({
                data: {
                    acao: 'EXCLUSAO_FERIAS',
                    detalhes: `Férias de ${ferias.dataInicio} a ${ferias.dataFim} removidas para ${ferias.user.nome}.`,
                    autorId: req.session.userId,
                    alvoUserId: ferias.user.id,
                    empresaId
                }
            });
        });

        res.redirect('/rh/dashboard?msg=ferias_excluidas');
    } catch (error) {
        res.status(500).send('Erro ao excluir férias.');
    }
};

exports.excluirRegistroPonto = async (req, res) => {
    try {
        const registroId = Number(req.params.id);
        const empresaId = req.session.empresaId;
        if (!Number.isInteger(registroId) || registroId <= 0 || !empresaId) {
            return res.status(400).send('Requisição inválida.');
        }

        const registro = await prisma.registroPonto.findUnique({
            where: { id: registroId },
            include: { user: { select: { id: true, nome: true, empresaId: true } } }
        });

        if (!registro) {
            return res.status(404).send('Registro de ponto não encontrado.');
        }
        if (!registro.user || registro.user.empresaId !== empresaId) {
            return res.status(403).send('Acesso negado: registro pertence a outra empresa.');
        }

        const horarioLog = new Date(registro.timestamp).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
        await prisma.$transaction(async (tx) => {
            await tx.registroPonto.delete({ where: { id: registro.id } });
            await tx.logAuditoria.create({
                data: {
                    acao: 'EXCLUSAO_PONTO',
                    detalhes: `Excluído registro "${registro.tipo}" de ${horarioLog} (${registro.user.nome}).`,
                    autorId: req.session.userId,
                    alvoUserId: registro.user.id,
                    empresaId
                }
            });
        });

        let destino = '/rh/dashboard?msg=registro_excluido';
        const referer = req.header('Referer');
        if (referer) {
            try {
                const url = new URL(referer, `${req.protocol}://${req.get('host')}`);
                url.searchParams.set('msg', 'registro_excluido');
                destino = `${url.pathname}${url.search}`;
            } catch {
                // Fallback seguro caso o header Referer seja invalido.
            }
        }
        res.redirect(destino);
    } catch (error) {
        res.status(500).send('Erro ao excluir registro de ponto.');
    }
};

exports.renderRegistroManual = async (req, res) => {
    try {
        const funcionario = await prisma.user.findFirst({
            where: { id: Number(req.params.id), empresaId: req.session.empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Funcionário não encontrado.');
        res.render('registro_manual', { funcionario });
    } catch (error) { res.status(500).send("Erro ao abrir a tela de registro manual."); }
};

exports.salvarRegistroManual = async (req, res) => {
    try {
        const funcionarioId = Number(req.params.id);
        const empresaId = req.session.empresaId;
        const { data, entrada, saidaAlmoco, voltaAlmoco, saida } = req.body;

        if (!Number.isInteger(funcionarioId) || funcionarioId <= 0 || !empresaId) {
            return res.status(400).send('Requisição inválida.');
        }
        if (!REGEX_DATA.test(String(data || ''))) {
            return res.status(400).send("A data do registro é obrigatória e deve ser válida!");
        }
        for (const h of [entrada, saidaAlmoco, voltaAlmoco, saida]) {
            if (h && !REGEX_HORA.test(String(h))) {
                return res.status(400).send('Formato de horário inválido.');
            }
        }

        const inicioDia = new Date(`${data}T00:00:00-03:00`);
        const fimDia = new Date(`${data}T23:59:59-03:00`);
        if (isNaN(inicioDia) || isNaN(fimDia)) {
            return res.status(400).send('Data do registro inválida.');
        }

        const funcionario = await prisma.user.findFirst({
            where: { id: funcionarioId, empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) {
            return res.status(404).send('Funcionário não encontrado ou não pertence à sua empresa.');
        }

        const criarTs = (h) => h ? new Date(`${data}T${h}:00-03:00`) : null;
        const timestamps = {
            'Entrada': criarTs(entrada),
            'Saida Almoço': criarTs(saidaAlmoco),
            'Volta Almoço': criarTs(voltaAlmoco),
            'Saida': criarTs(saida)
        };

        const justificativa = typeof req.body.justificativa === 'string' ? req.body.justificativa.trim().slice(0, 500) : '';
        const resumoBatidas = Object.entries(timestamps)
            .filter(([, dt]) => dt && !isNaN(dt))
            .map(([tipo, dt]) => `${tipo}: ${dt.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })}`)
            .join(', ');

        await prisma.$transaction(async (tx) => {
            await tx.registroPonto.deleteMany({
                where: {
                    userId: funcionario.id,
                    user: { empresaId },
                    timestamp: { gte: inicioDia, lte: fimDia }
                }
            });

            for (const tipo in timestamps) {
                if (timestamps[tipo] && !isNaN(timestamps[tipo])) {
                    await tx.registroPonto.create({
                        data: {
                            userId: funcionario.id,
                            tipo,
                            timestamp: timestamps[tipo],
                            protocolo: jornadaService.gerarProtocoloPonto({
                                userId: funcionario.id,
                                empresaId,
                                tipo,
                                timestamp: timestamps[tipo]
                            }),
                            fotoUrl: 'Lançamento Manual (RH)'
                        }
                    });
                }
            }

            await tx.logAuditoria.create({
                data: {
                    acao: 'LANCAMENTO_MANUAL',
                    detalhes: `Data ${data} (${funcionario.nome}) — ${resumoBatidas || 'Dia zerado'}.`,
                    justificativa: justificativa || null,
                    autorId: req.session.userId,
                    alvoUserId: funcionario.id,
                    empresaId
                }
            });
        });

        res.redirect('/rh/dashboard?msg=registro_manual_ok');
    } catch (error) {
        console.error('Erro ao salvar lançamento manual:', error);
        res.status(500).send('Erro interno ao salvar o lançamento manual.');
    }
};

exports.renderOcorrencias = async (req, res) => {
    try {
        const empresaId = req.session.empresaId;
        const [listaFuncionarios, feriados, abonos, logsAuditoria] = await Promise.all([
            prisma.user.findMany({ where: { role: { in: ['funcionario', 'rh'] }, empresaId }, orderBy: { nome: 'asc' } }),
            prisma.feriado.findMany({ where: { empresaId }, orderBy: { data: 'desc' } }),
            prisma.abono.findMany({
                where: { user: { empresaId } },
                include: { user: { select: { id: true, nome: true } } },
                orderBy: { data: 'desc' },
                take: 100
            }),
            prisma.logAuditoria.findMany({
                where: { empresaId },
                include: {
                    autor: { select: { nome: true } },
                    alvoUser: { select: { nome: true } }
                },
                orderBy: { createdAt: 'desc' },
                take: 100
            })
        ]);

        res.render('rh_ocorrencias', {
            listaFuncionarios,
            feriados,
            abonos,
            logsAuditoria,
            query: req.query
        });
    } catch (error) {
        console.error('Erro ao carregar ocorrências/auditoria:', error);
        res.status(500).send('Erro ao carregar ocorrências e auditoria.');
    }
};

exports.cadastrarFeriado = async (req, res) => {
    try {
        const empresaId = req.session.empresaId;
        const data = typeof req.body.data === 'string' ? req.body.data.trim() : '';
        const descricao = typeof req.body.descricao === 'string' ? req.body.descricao.trim() : '';

        if (!REGEX_DATA.test(data) || !descricao || descricao.length > 150) {
            return res.redirect('/rh/ocorrencias?erro=feriado_invalido');
        }

        await prisma.$transaction(async (tx) => {
            await tx.feriado.upsert({
                where: { empresaId_data: { empresaId, data } },
                update: { descricao },
                create: { data, descricao, empresaId }
            });
            await tx.logAuditoria.create({
                data: {
                    acao: 'CADASTRO_FERIADO',
                    detalhes: `Feriado cadastrado em ${data}: ${descricao}.`,
                    autorId: req.session.userId,
                    empresaId
                }
            });
        });

        res.redirect('/rh/ocorrencias?msg=feriado_salvo');
    } catch (error) {
        res.status(500).send('Erro ao cadastrar feriado.');
    }
};

exports.excluirFeriado = async (req, res) => {
    try {
        const id = Number(req.params.id);
        const empresaId = req.session.empresaId;
        const feriado = await prisma.feriado.findFirst({ where: { id, empresaId } });
        if (!feriado) return res.status(404).send('Feriado não encontrado.');

        await prisma.$transaction(async (tx) => {
            await tx.feriado.delete({ where: { id: feriado.id } });
            await tx.logAuditoria.create({
                data: {
                    acao: 'EXCLUSAO_FERIADO',
                    detalhes: `Feriado removido: ${feriado.data} (${feriado.descricao}).`,
                    autorId: req.session.userId,
                    empresaId
                }
            });
        });

        res.redirect('/rh/ocorrencias?msg=feriado_excluido');
    } catch (error) {
        res.status(500).send('Erro ao excluir feriado.');
    }
};

exports.cadastrarAbono = async (req, res) => {
    try {
        const empresaId = req.session.empresaId;
        const userId = Number(req.body.funcionarioId);
        const data = typeof req.body.data === 'string' ? req.body.data.trim() : '';
        const motivo = typeof req.body.motivo === 'string' ? req.body.motivo.trim() : '';

        if (!REGEX_DATA.test(data) || !motivo || motivo.length > 200 || !Number.isInteger(userId) || userId <= 0) {
            return res.redirect('/rh/ocorrencias?erro=abono_invalido');
        }

        const funcionario = await prisma.user.findFirst({
            where: { id: userId, empresaId, role: { in: ['funcionario', 'rh'] } }
        });
        if (!funcionario) return res.status(404).send('Colaborador não encontrado.');

        await prisma.$transaction(async (tx) => {
            await tx.abono.upsert({
                where: { userId_data: { userId: funcionario.id, data } },
                update: { motivo },
                create: { userId: funcionario.id, data, motivo }
            });
            await tx.logAuditoria.create({
                data: {
                    acao: 'CADASTRO_ABONO',
                    detalhes: `Abono registrado em ${data} para ${funcionario.nome}.`,
                    justificativa: motivo,
                    autorId: req.session.userId,
                    alvoUserId: funcionario.id,
                    empresaId
                }
            });
        });

        res.redirect('/rh/ocorrencias?msg=abono_salvo');
    } catch (error) {
        res.status(500).send('Erro ao cadastrar abono.');
    }
};

exports.excluirAbono = async (req, res) => {
    try {
        const id = Number(req.params.id);
        const empresaId = req.session.empresaId;
        const abono = await prisma.abono.findUnique({
            where: { id },
            include: { user: { select: { id: true, nome: true, empresaId: true } } }
        });

        if (!abono) return res.status(404).send('Abono não encontrado.');
        if (!abono.user || abono.user.empresaId !== empresaId) return res.status(403).send('Acesso negado.');

        await prisma.$transaction(async (tx) => {
            await tx.abono.delete({ where: { id: abono.id } });
            await tx.logAuditoria.create({
                data: {
                    acao: 'EXCLUSAO_ABONO',
                    detalhes: `Abono de ${abono.data} removido para ${abono.user.nome}.`,
                    justificativa: abono.motivo,
                    autorId: req.session.userId,
                    alvoUserId: abono.user.id,
                    empresaId
                }
            });
        });

        res.redirect('/rh/ocorrencias?msg=abono_excluido');
    } catch (error) {
        res.status(500).send('Erro ao excluir abono.');
    }
};

// =================================================================
// RELATÓRIOS E PDF
// =================================================================

exports.renderRelatorios = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const { dataInicio, dataFim, funcionarioId } = req.query;
        const hoje = new Date();
        const inicio = dataInicio || new Date(hoje.getFullYear(), hoje.getMonth(), 1).toISOString().split('T')[0];
        const fim = dataFim || hoje.toISOString().split('T')[0];
        const funcIdSelecionado = funcionarioId || 'todos';

        const { listaFuncionarios, funcionariosParaProcessar, registros, ferias, feriados, abonos } =
            await carregarDadosPeriodo(empresaId, funcIdSelecionado, inicio, fim);

        const faltas = jornadaService.gerarRelatorioFaltas({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
            feriados,
            abonos,
            dataInicio: inicio,
            dataFim: fim
        });

        res.render('relatorios', { faltas, dataInicio: inicio, dataFim: fim, listaFuncionarios, funcionarioIdSelecionado: funcIdSelecionado });
    } catch (error) {
        res.render('relatorios', { error: "Erro.", faltas: [], dataInicio: '', dataFim: '', listaFuncionarios: [], funcionarioIdSelecionado: '' });
    }
};

exports.downloadRelatorioCsv = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const { dataInicio, dataFim, funcionarioId } = req.query;
        if (!dataInicio || !dataFim) return res.status(400).send("Datas vazias.");
        const funcIdSelecionado = funcionarioId || 'todos';

        const { funcionariosParaProcessar, registros, ferias, feriados, abonos } =
            await carregarDadosPeriodo(empresaId, funcIdSelecionado, dataInicio, dataFim);

        const faltas = jornadaService.gerarRelatorioFaltas({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
            feriados,
            abonos,
            dataInicio,
            dataFim
        });

        const escaparCsv = (valor) => {
            const texto = String(valor || '').replace(/"/g, '""');
            return /^[=+\-@\t\r]/.test(texto) ? `"'${texto}"` : `"${texto}"`;
        };
        const csv = "\uFEFF" + "Funcionario,Data da Falta\n" + faltas.map(f => `${escaparCsv(f.nome)},${f.dataBr}`).join('\n');
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="faltas_${dataInicio}_${dataFim}.csv"`);
        res.send(Buffer.from(csv));
    } catch (error) { res.status(500).send('Erro.'); }
};

exports.renderFolhaPonto = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const { dataInicio, dataFim, funcionarioId } = req.query;
        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });

        if (!funcionarioId || !dataInicio || !dataFim) {
            const listaFuncionarios = await prisma.user.findMany({
                where: { role: { in: ['funcionario', 'rh'] }, empresaId },
                orderBy: { nome: 'asc' }
            });
            return res.render('folha_ponto_semanal', {
                relatorioAgrupado: null,
                listaFuncionarios,
                empresa,
                dataInicioSelecionada: dataInicio || '',
                dataFimSelecionada: dataFim || '',
                funcionarioIdSelecionado: null
            });
        }

        const { listaFuncionarios, funcionariosParaProcessar, registros, ferias, feriados, abonos, duracaoAlmoco } =
            await carregarDadosPeriodo(empresaId, funcionarioId, dataInicio, dataFim);

        const relatorioAgrupado = jornadaService.gerarFolhaPontoEquipe({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
            feriados,
            abonos,
            dataInicio,
            dataFim,
            duracaoAlmoco
        });

        res.render('folha_ponto_semanal', {
            relatorioAgrupado,
            listaFuncionarios,
            empresa,
            dataInicioSelecionada: dataInicio,
            dataFimSelecionada: dataFim,
            funcionarioIdSelecionado: funcionarioId
        });
    } catch (error) { res.status(500).send("Erro."); }
};

exports.downloadFolhaPontoPdf = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const { dataInicio, dataFim, funcionarioId } = req.query;
        if (!dataInicio || !dataFim) return res.status(400).send("Datas obrigatórias.");

        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
        const planoAtual = empresa && empresa.plano ? empresa.plano.toLowerCase() : 'starter';
        const podeExportarPdf = (empresa && empresa.id === 1) || ['trial', 'pro', 'enterprise'].includes(planoAtual);

        if (!podeExportarPdf) {
            return res.status(403).render('erro_generico', {
                titulo: 'Recurso do Plano Profissional',
                mensagem: 'O seu plano atual (Starter) não contempla a exportação da folha de ponto em PDF. Faça o upgrade para o plano Profissional ou Enterprise para liberar este recurso.',
                voltarLink: '/planos'
            });
        }

        const { funcionariosParaProcessar, registros, ferias, feriados, abonos, duracaoAlmoco } =
            await carregarDadosPeriodo(empresaId, funcionarioId, dataInicio, dataFim);

        const relatorioAgrupado = jornadaService.gerarFolhaPontoEquipe({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
            feriados,
            abonos,
            dataInicio,
            dataFim,
            duracaoAlmoco
        });

        let logoBase64 = null;
        if (empresa && empresa.logoPath) {
            try {
                if (empresa.logoPath.startsWith('data:image/')) {
                    logoBase64 = empresa.logoPath;
                } else if (empresa.logoPath.startsWith('https://')) {
                    const urlLogo = new URL(empresa.logoPath);
                    const host = urlLogo.hostname.toLowerCase();
                    const hostBloqueado = host === 'localhost' || host === 'db' || host === 'insightface' ||
                        /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(host);
                    const origemPermitida = !supabaseUrl || urlLogo.origin === new URL(supabaseUrl).origin;

                    if (!hostBloqueado && origemPermitida) {
                        const response = await fetch(urlLogo.toString(), { signal: AbortSignal.timeout(5000) });
                        if (response.ok) {
                            const buffer = await response.arrayBuffer();
                            if (buffer.byteLength <= 2 * 1024 * 1024) {
                                const mimeType = empresa.logoPath.toLowerCase().endsWith('.png')
                                    ? 'image/png'
                                    : (empresa.logoPath.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg');
                                logoBase64 = `data:${mimeType};base64,${Buffer.from(buffer).toString('base64')}`;
                            }
                        }
                    }
                } else if (!empresa.logoPath.startsWith('http://')) {
                    const publicDir = path.resolve(__dirname, '..', 'public');
                    const resolved = path.resolve(publicDir, empresa.logoPath);
                    if (resolved.startsWith(publicDir + path.sep) && fs.existsSync(resolved)) {
                        logoBase64 = `data:image/jpeg;base64,${fs.readFileSync(resolved).toString('base64')}`;
                    }
                }
            } catch (error) {
                console.error("Erro ao embutir a logo no PDF:", error);
            }
        }

        const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'espelho_ponto_pdf.ejs'), {
            relatorioAgrupado,
            dataInicio,
            dataFim,
            empresa: { nome: empresa ? empresa.nome : '', cnpj: empresa ? empresa.cnpj : '', logoBase64 }
        });

        const { puppeteer, launchOptions } = await obterLancadorPdf();
        let browser = null;
        try {
            browser = await puppeteer.launch(launchOptions);
            const page = await browser.newPage();
            await page.setRequestInterception(true);
            page.on('request', (reqIntercept) => {
                if (reqIntercept.url().startsWith('data:') || reqIntercept.url() === 'about:blank') {
                    reqIntercept.continue();
                } else {
                    reqIntercept.abort();
                }
            });
            await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
            const pdf = await page.pdf({ format: 'A4', printBackground: true });

            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="espelho.pdf"`);
            res.send(Buffer.from(pdf));
        } finally {
            if (browser) {
                await browser.close().catch(() => {});
            }
        }
    } catch (e) {
        console.error("Erro na geração do PDF:", e);
        res.status(500).send("Erro ao gerar o PDF.");
    }
};

exports.downloadAfd = async (req, res) => {
    try {
        const { empresaId } = req.session;
        const { dataInicio, dataFim, funcionarioId } = req.query;
        if (!dataInicio || !dataFim) return res.status(400).send('Datas obrigatórias.');

        const empresa = await prisma.empresa.findUnique({ where: { id: empresaId } });
        const planoAtual = empresa && empresa.plano ? empresa.plano.toLowerCase() : 'starter';
        const podeExportar = (empresa && empresa.id === 1) || ['trial', 'pro', 'enterprise'].includes(planoAtual);

        if (!podeExportar) {
            return res.status(403).render('erro_generico', {
                titulo: 'Recurso do Plano Profissional',
                mensagem: 'A exportação AFD (Portaria 671) está disponível nos planos Profissional e Enterprise (e liberada durante o período de teste gratuito).',
                voltarLink: '/planos'
            });
        }

        const { registros } = await carregarDadosPeriodo(empresaId, funcionarioId || 'todos', dataInicio, dataFim);
        const conteudoAfd = afdService.gerarArquivoAFD({ empresa, registros, dataInicio, dataFim });

        const cnpjLimpo = (empresa?.cnpj || '').replace(/\D/g, '');
        const cnpjArquivo = cnpjLimpo || `emp${empresaId}`;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="AFD_${cnpjArquivo}_${dataInicio}_${dataFim}.txt"`);
        res.send(Buffer.from(conteudoAfd, 'utf8'));
    } catch (error) {
        console.error('Erro ao gerar AFD:', error);
        res.status(500).send('Erro ao gerar arquivo AFD.');
    }
};
