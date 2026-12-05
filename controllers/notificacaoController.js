const webpush = require('web-push');
const prisma = require('../config/prisma');

const publicVapidKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
const privateVapidKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
const webPushConfigurado = Boolean(publicVapidKey && privateVapidKey);

if (webPushConfigurado) {
    webpush.setVapidDetails(
        'mailto:sistemachronosapp@gmail.com',
        publicVapidKey,
        privateVapidKey
    );
} else {
    console.warn('[WebPush] VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY não configuradas. Notificações push desativadas.');
}

exports.salvarInscricao = async (req, res) => {
    try {
        const subscription = req.body;
        const userId = req.session.userId;

        if (!userId) {
            return res.status(401).json({ erro: 'Usuário não autenticado.' });
        }
        if (!subscription || typeof subscription.endpoint !== 'string') {
            return res.status(400).json({ erro: 'Dados de inscrição inválidos.' });
        }

        await prisma.user.update({
            where: { id: userId },
            data: { pushSubscription: JSON.stringify(subscription) }
        });

        res.status(201).json({ sucesso: true, mensagem: 'Inscrição de notificação salva!' });
    } catch (error) {
        console.error('Erro ao salvar inscrição push:', error);
        res.status(500).json({ erro: 'Erro interno ao salvar inscrição.' });
    }
};

exports.dispararNotificacao = async (req, res) => {
    try {
        if (!webPushConfigurado) {
            return res.status(503).json({ erro: 'Notificações push não configuradas no servidor.' });
        }

        const { userId, titulo, mensagem } = req.body;
        const funcionario = await prisma.user.findFirst({
            where: { id: Number(userId), empresaId: req.session.empresaId }
        });

        if (!funcionario || !funcionario.pushSubscription) {
            return res.status(404).json({ erro: 'Colaborador não encontrado ou sem notificações ativadas.' });
        }

        const subscription = JSON.parse(funcionario.pushSubscription);

        const payload = JSON.stringify({
            title: titulo || 'Chronos - Lembrete de Ponto',
            body: mensagem || 'Não se esqueça de registrar seu ponto.',
            icon: '/icons/icon-192.png',
            badge: '/icons/icon-192.png'
        });

        await webpush.sendNotification(subscription, payload);

        res.status(200).json({ sucesso: true, mensagem: 'Notificação enviada!' });
    } catch (error) {
        console.error("Falha ao enviar push:", error);
        res.status(500).json({ erro: 'Falha técnica ao disparar notificação.' });
    }
};
