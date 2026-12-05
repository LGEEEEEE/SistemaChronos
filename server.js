require('dotenv').config();
process.env.TZ = 'America/Sao_Paulo';

const notificacaoRoutes = require('./routes/notificacaoRoutes');
const pagamentoRoutes = require('./routes/pagamentoRoutes');
const faceService = require('./services/faceService');

const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const pg = require('pg');
const PgStore = require('connect-pg-simple')(session);

const prisma = require('./config/prisma');
const authRoutes = require('./routes/authRoutes');
const funcionarioRoutes = require('./routes/funcionarioRoutes');
const rhRoutes = require('./routes/rhRoutes');
const superAdminRoutes = require('./routes/superAdminRoutes');
const empresaRoutes = require('./routes/empresaRoutes');

const app = express();
const port = process.env.PORT || 3000;

app.disable('x-powered-by');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', true);
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(self)');
    next();
});
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));

let pgPool = null;

if (process.env.NODE_ENV === 'production') {
    const usarSsl = process.env.DB_SSL === 'true' || (process.env.DATABASE_URL || '').includes('sslmode=require');
    pgPool = new pg.Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: usarSsl ? { rejectUnauthorized: false } : false
    });
    app.use(session({
        store: new PgStore({ pool: pgPool, tableName: 'session' }),
        secret: process.env.SESSION_SECRET || 'segredo-padrao-super-forte',
        resave: false, saveUninitialized: false,
        cookie: { maxAge: 30 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', secure: 'auto' }
    }));
} else {
    app.use(session({
        secret: 'segredo-dev',
        resave: false,
        saveUninitialized: false,
        cookie: { maxAge: 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax' }
    }));
}

app.get('/health', async (req, res) => {
    const faceStatus = faceService.getStatus();
    try {
        await prisma.$queryRaw`SELECT 1`;
        const pronto = faceStatus.modelosCarregados && faceStatus.cacheCarregado;

        return res.status(pronto ? 200 : 503).json({
            status: pronto ? 'ok' : 'initializing',
            database: 'connected',
            faceService: faceStatus
        });
    } catch (error) {
        return res.status(503).json({
            status: 'error',
            database: 'disconnected',
            faceService: faceStatus
        });
    }
});

// =================================================================
// LIGAÇÃO DAS ROTAS (A ordem é VITAL para o SaaS funcionar)
// =================================================================

// 1º NÍVEL: Totalmente Livre (Vitrine e Cadastro)
app.use('/', pagamentoRoutes); 
app.use('/empresa', empresaRoutes); 

// 2º NÍVEL: Autenticação (Login)
app.use('/', authRoutes);

// 3º NÍVEL: Áreas Protegidas
// 1º O VIP passa primeiro (Ninguém barra o dono do sistema)
app.use('/superadmin', superAdminRoutes); 

// 2º As rotas do peão
app.use('/', funcionarioRoutes); 

app.use('/', notificacaoRoutes);
// No seu server.js
const lembreteService = require('./services/lembreteService'); // O agendador começa aqui

// 3º O leão de chácara do RH fica por último para pegar o resto
app.use('/', rhRoutes);          

// =================================================================
// FUNÇÕES DE INICIALIZAÇÃO
// =================================================================
async function iniciarSistema() {
    try {
        const adminEmail = process.env.ADMIN_EMAIL || 'rh@empresa.com';
        const adminSenha = process.env.ADMIN_SENHA || 'senha123';

        let empresa = await prisma.empresa.findFirst();
        if (!empresa) {
            empresa = await prisma.empresa.create({
                data: {
                    nome: 'Empresa Matriz (Padrão)',
                    configuracoes: {
                        create: [
                            { chave: 'allowed_ips', valor: '' },
                            { chave: 'duracao_almoco_minutos', valor: '60' }
                        ]
                    }
                }
            });
        }

        const userAdmin = await prisma.user.findUnique({ where: { email: adminEmail } });
        if (!userAdmin) {
            await prisma.user.create({
                data: {
                    nome: 'Admin RH',
                    email: adminEmail,
                    senha: await bcrypt.hash(adminSenha, 10),
                    role: 'rh',
                    empresaId: empresa.id
                }
            });
        } else if (userAdmin.empresaId !== empresa.id) {
            await prisma.user.update({
                where: { id: userAdmin.id },
                data: { empresaId: empresa.id, role: 'rh' }
            });
        }

        const { count } = await prisma.user.updateMany({
            where: { empresaId: null, role: 'funcionario' },
            data: { empresaId: empresa.id }
        });
        if (count > 0) console.log(`[AUTO-FIX] ${count} funcionário(s) resgatado(s)!`);

        const superAdminEmail = process.env.SUPER_ADMIN_EMAIL || 'dono@sistema.com';
        const superAdminSenha = process.env.SUPER_ADMIN_SENHA || 'dono123';
        const superAdmin = await prisma.user.findUnique({ where: { email: superAdminEmail } });
        if (!superAdmin) {
            await prisma.user.create({
                data: {
                    nome: 'LG (Super Admin)',
                    email: superAdminEmail,
                    senha: await bcrypt.hash(superAdminSenha, 10),
                    role: 'superadmin',
                    empresaId: empresa.id
                }
            });
        }
    } catch (error) { console.error("Erro iniciarSistema:", error); }
}

async function criarTabelaDeSessaoSeNaoExistir() {
    if (process.env.NODE_ENV !== 'production') return;
    try {
        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "session" (
                "sid" varchar NOT NULL COLLATE "default",
                "sess" json NOT NULL,
                "expire" timestamp(6) NOT NULL
            ) WITH (OIDS=FALSE)
        `);
        await prisma.$executeRawUnsafe(`
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'session_pkey') THEN
                    ALTER TABLE "session" ADD CONSTRAINT "session_pkey" PRIMARY KEY ("sid");
                END IF;
            END $$
        `);
        await prisma.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire")
        `);
    } catch (error) {
        console.error('Erro tabela sessao:', error);
    }
}

let server = null;
let encerrando = false;

async function encerrarServidor(sinal) {
    if (encerrando) return;
    encerrando = true;
    console.log(`[SHUTDOWN] Sinal ${sinal} recebido. Encerrando servidor...`);

    const timeout = setTimeout(() => {
        console.error('[SHUTDOWN] Timeout ao encerrar conexões. Forçando saída.');
        process.exit(1);
    }, 10000);
    timeout.unref();

    try {
        if (server) {
            await new Promise((resolve, reject) => {
                server.close((err) => (err ? reject(err) : resolve()));
            });
        }
        await prisma.$disconnect();
        if (pgPool) {
            await pgPool.end();
        }
        clearTimeout(timeout);
        console.log('[SHUTDOWN] Servidor e conexões encerrados com segurança.');
        process.exit(0);
    } catch (error) {
        console.error('[SHUTDOWN] Erro durante o encerramento:', error);
        process.exit(1);
    }
}

process.on('SIGINT', () => encerrarServidor('SIGINT'));
process.on('SIGTERM', () => encerrarServidor('SIGTERM'));

(async () => {
    try {
        await prisma.$connect();
        console.log('DB Conectado.');
        await iniciarSistema();
        await criarTabelaDeSessaoSeNaoExistir();
        await faceService.carregarModelos();
        server = app.listen(port, () => {
            console.log(`Sistema rodando na porta ${port}`);
        });
    } catch (err) {
        console.error('Erro fatal DB:', err);
        process.exit(1);
    }
})();