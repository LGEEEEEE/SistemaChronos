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

// --- CONFIGURAÇÃO SUPABASE (APENAS LOGO DA EMPRESA) ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null;

// --- CONFIGURAÇÃO PUPPETEER (PARA PDF) ---
let puppeteer;
let chromiumArgs = {};
(async () => {
    if (process.env.NODE_ENV === 'production') {
        puppeteer = require('puppeteer-core');
        const chromium = require('@sparticuz/chromium');
        chromiumArgs = { args: chromium.args, executablePath: await chromium.executablePath(), headless: chromium.headless };
    } else {
        puppeteer = require('puppeteer');
    }
})();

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

    const [registros, ferias, configAlmoco] = await Promise.all([
        ids.length > 0
            ? prisma.registroPonto.findMany({ where: { userId: { in: ids }, timestamp: { gte: dtInicio, lte: dtFim } }, orderBy: { timestamp: 'asc' } })
            : [],
        ids.length > 0
            ? prisma.ferias.findMany({ where: { userId: { in: ids } } })
            : [],
        prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'duracao_almoco_minutos' } } })
    ]);

    return {
        listaFuncionarios,
        funcionariosParaProcessar,
        registros,
        ferias,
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

        const horasPorUsuario = {}, expedientes = {};
        todosUsuarios.forEach(u => {
            horasPorUsuario[u.id] = jornadaService.calcularHorasTrabalhadas(registrosPorUsuario[u.id] || []);
            expedientes[u.id] = jornadaService.getHorarioExpediente(u, hoje);
        });

        res.render('rh_dashboard', {
            usuarios: todosUsuarios,
            registros: registrosPorUsuario,
            horas: horasPorUsuario,
            expedientes,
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
        const [empresa, configIp, totalFuncionarios] = await Promise.all([
            prisma.empresa.findUnique({ where: { id: empresaId } }),
            prisma.configuracao.findUnique({ where: { empresaId_chave: { empresaId, chave: 'allowed_ips' } } }),
            prisma.user.count({ where: { empresaId, role: 'funcionario' } })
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
            query: req.query
        });
    } catch (error) {
        console.error("Erro ao carregar empresa:", error);
        res.status(500).send("Erro ao carregar dados.");
    }
};

exports.editarEmpresa = async (req, res) => {
    try {
        const { nome, cnpj, allowedIps } = req.body;
        if (!nome || nome.trim() === '') return res.redirect('/rh/empresa?erro=nome_vazio');

        const valorIps = (allowedIps || '').trim();
        await prisma.configuracao.upsert({
            where: { empresaId_chave: { empresaId: req.session.empresaId, chave: 'allowed_ips' } },
            update: { valor: valorIps },
            create: { chave: 'allowed_ips', valor: valorIps, empresaId: req.session.empresaId }
        });

        await prisma.empresa.update({
            where: { id: req.session.empresaId },
            data: { nome: nome.trim(), cnpj: cnpj && cnpj.trim() !== '' ? cnpj.trim() : null }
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

        if (supabase) {
            const bufferComprimido = await sharp(req.file.buffer)
                .resize({ width: 500, height: 500, fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 80 })
                .toBuffer();

            const fileName = `logo_${empresaId}_${Date.now()}.webp`;

            const { error } = await supabase.storage
                .from('ponto-comprovantes')
                .upload(fileName, bufferComprimido, { contentType: 'image/webp' });

            if (error) throw error;

            const { data } = supabase.storage.from('ponto-comprovantes').getPublicUrl(fileName);
            await prisma.empresa.update({
                where: { id: empresaId },
                data: { logoPath: data.publicUrl }
            });
        }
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

    if (!nome || !email || senha.length < 6) {
        return res.status(400).render('erro_generico', {
            titulo: 'Dados Inválidos',
            mensagem: 'Informe nome, e-mail válido e senha com pelo menos 6 caracteres.',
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

        if (!nome || !email) {
            return res.status(400).send('Nome e e-mail são obrigatórios.');
        }
        if (senha.trim() !== '' && senha.length < 6) {
            return res.status(400).send('A nova senha deve ter pelo menos 6 caracteres.');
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
        res.status(500).send('Erro ao salvar os dados: ' + error.message);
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

exports.excluirRegistroPonto = async (req, res) => {
    try {
        const registroId = Number(req.params.id);
        const empresaId = req.session.empresaId;
        if (!Number.isInteger(registroId) || registroId <= 0 || !empresaId) {
            return res.status(400).send('Requisição inválida.');
        }

        const registro = await prisma.registroPonto.findUnique({
            where: { id: registroId },
            include: { user: { select: { empresaId: true } } }
        });

        if (!registro) {
            return res.status(404).send('Registro de ponto não encontrado.');
        }
        if (!registro.user || registro.user.empresaId !== empresaId) {
            return res.status(403).send('Acesso negado: registro pertence a outra empresa.');
        }

        await prisma.registroPonto.delete({ where: { id: registro.id } });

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
                            fotoUrl: 'Lançamento Manual (RH)'
                        }
                    });
                }
            }
        });

        res.redirect('/rh/dashboard?msg=registro_manual_ok');
    } catch (error) {
        res.status(500).send(`Erro ao salvar manual: ${error.message}`);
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

        const { listaFuncionarios, funcionariosParaProcessar, registros, ferias } =
            await carregarDadosPeriodo(empresaId, funcIdSelecionado, inicio, fim);

        const faltas = jornadaService.gerarRelatorioFaltas({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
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

        const { funcionariosParaProcessar, registros, ferias } =
            await carregarDadosPeriodo(empresaId, funcIdSelecionado, dataInicio, dataFim);

        const faltas = jornadaService.gerarRelatorioFaltas({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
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

        const { listaFuncionarios, funcionariosParaProcessar, registros, ferias, duracaoAlmoco } =
            await carregarDadosPeriodo(empresaId, funcionarioId, dataInicio, dataFim);

        const relatorioAgrupado = jornadaService.gerarFolhaPontoEquipe({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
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
        const podeExportarPdf = (empresa && empresa.id === 1) || ['pro', 'enterprise'].includes(planoAtual);

        if (!podeExportarPdf) {
            return res.status(403).render('erro_generico', {
                titulo: 'Recurso do Plano Profissional',
                mensagem: 'O seu plano atual não contempla a exportação da folha de ponto em PDF. Faça o upgrade para o plano Profissional ou Enterprise para liberar este recurso.',
                voltarLink: '/planos'
            });
        }

        const { funcionariosParaProcessar, registros, ferias, duracaoAlmoco } =
            await carregarDadosPeriodo(empresaId, funcionarioId, dataInicio, dataFim);

        const relatorioAgrupado = jornadaService.gerarFolhaPontoEquipe({
            funcionarios: funcionariosParaProcessar,
            registros,
            ferias,
            dataInicio,
            dataFim,
            duracaoAlmoco
        });

        let logoBase64 = null;
        if (empresa && empresa.logoPath) {
            try {
                if (empresa.logoPath.startsWith('http')) {
                    const response = await fetch(empresa.logoPath);
                    const buffer = await response.arrayBuffer();
                    const mimeType = empresa.logoPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
                    logoBase64 = `data:${mimeType};base64,${Buffer.from(buffer).toString('base64')}`;
                } else {
                    const p = path.join(__dirname, '..', 'public', empresa.logoPath);
                    if (fs.existsSync(p)) logoBase64 = `data:image/jpeg;base64,${fs.readFileSync(p).toString('base64')}`;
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
        if (!puppeteer) throw new Error("Puppeteer não carregado.");
        const browser = await puppeteer.launch({ ...chromiumArgs, args: [...(chromiumArgs.args || []), '--no-sandbox', '--disable-setuid-sandbox'] });
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'networkidle0' });
        const pdf = await page.pdf({ format: 'A4', printBackground: true });
        await browser.close();

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="espelho.pdf"`);
        res.send(pdf);
    } catch (e) {
        console.error("Erro na geração do PDF:", e);
        res.status(500).send("Erro ao gerar o PDF.");
    }
};
