const cron = require('node-cron');
const prisma = require('../config/prisma');
const webpush = require('web-push');
const jornadaService = require('./jornadaService');

const publicVapidKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
const privateVapidKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
const webPushConfigurado = Boolean(publicVapidKey && privateVapidKey);

if (webPushConfigurado) {
    webpush.setVapidDetails(
        'mailto:sistemachronosapp@gmail.com',
        publicVapidKey,
        privateVapidKey
    );
}

function horarioParaMinutos(horarioStr) {
    if (typeof horarioStr !== 'string') return null;
    const [h, m] = horarioStr.split(':').map(Number);
    if (!Number.isInteger(h) || !Number.isInteger(m)) return null;
    return (h * 60) + m;
}

function empresaEstaAtiva(empresa, agora) {
    if (!empresa) return false;
    if (empresa.id === 1) return true;
    if (!empresa.ativo || !empresa.dataVencimento) return false;
    return agora <= new Date(empresa.dataVencimento);
}

async function enviarPush(usuario, titulo, mensagem) {
    if (!webPushConfigurado || !usuario.pushSubscription) return;
    try {
        const subscription = JSON.parse(usuario.pushSubscription);
        const payload = JSON.stringify({
            title: titulo,
            body: mensagem,
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png'
        });
        await webpush.sendNotification(subscription, payload);
    } catch (error) {
        if (error.statusCode === 410 || error.statusCode === 404) {
            await prisma.user.update({
                where: { id: usuario.id },
                data: { pushSubscription: null }
            }).catch(() => {});
        } else {
            console.error(`[WebPush] Erro ao enviar para usuário ${usuario.id}:`, error.statusCode || error.message);
        }
    }
}

cron.schedule('* * * * *', async () => {
    if (!webPushConfigurado) return;

    const agora = new Date();
    const minutosAtuais = (agora.getHours() * 60) + agora.getMinutes();
    const diaSemanaAtual = agora.getDay().toString();
    const diaHojeStr = jornadaService.formatarDataISO(agora);

    try {
        const usuarios = await prisma.user.findMany({
            where: {
                pushSubscription: { not: null },
                horarioEntrada: { not: null },
                horarioSaida: { not: null }
            },
            include: {
                ferias: true,
                empresa: {
                    include: {
                        configuracoes: {
                            where: { chave: 'duracao_almoco_minutos' }
                        },
                        feriados: {
                            where: { data: diaHojeStr }
                        }
                    }
                }
            }
        });

        for (const user of usuarios) {
            if (!empresaEstaAtiva(user.empresa, agora)) continue;

            const diasTrabalho = (user.diasTrabalho || '1,2,3,4,5').split(',');
            if (!diasTrabalho.includes(diaSemanaAtual)) continue;
            if (user.empresa.feriados && user.empresa.feriados.length > 0) continue;
            if (jornadaService.estaDeFeriasNoDia(user.ferias, user.id, diaHojeStr)) continue;

            const entradaMin = horarioParaMinutos(user.horarioEntrada);
            const saidaMin = horarioParaMinutos(user.horarioSaida);
            if (entradaMin === null || saidaMin === null) continue;

            const configAlmoco = user.empresa.configuracoes?.[0];
            const duracaoAlmoco = configAlmoco ? (parseInt(configAlmoco.valor, 10) || 60) : 60;

            if (minutosAtuais === entradaMin - 15) {
                enviarPush(user, 'Chronos - Início de Expediente', 'Seu turno começa em 15 minutos. Lembre-se de registrar sua entrada.');
            } else if (duracaoAlmoco > 0 && minutosAtuais === entradaMin + 240 - 15) {
                enviarPush(user, 'Chronos - Intervalo de Almoço', 'Seu horário de almoço está próximo. Lembre-se de registrar a saída.');
            } else if (duracaoAlmoco > 0 && minutosAtuais === entradaMin + 240 + duracaoAlmoco - 10) {
                enviarPush(user, 'Chronos - Retorno do Almoço', 'Seu intervalo termina em 10 minutos. Lembre-se de registrar o retorno.');
            } else if (minutosAtuais === saidaMin - 15) {
                enviarPush(user, 'Chronos - Fim do Expediente', 'Faltam 15 minutos para o encerramento do turno. Lembre-se de registrar sua saída.');
            }
        }
    } catch (error) {
        console.error('[CRON] Erro ao processar lembretes:', error);
    }
});
