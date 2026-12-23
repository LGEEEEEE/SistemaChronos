function getResendApiKey() {
    return (process.env.RESEND_API_KEY || '').trim().replace(/^['"]|['"]$/g, '');
}

function getResendFromEmail() {
    return (process.env.RESEND_FROM_EMAIL || 'Chronos <onboarding@resend.dev>').trim();
}

async function enviarEmailRecuperacaoSenha({ para, nome, link }) {
    const apiKey = getResendApiKey();
    if (!apiKey) {
        throw new Error('RESEND_API_KEY não configurada no servidor.');
    }

    const html = `
        <div style="font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #1e293b; max-width: 520px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 10px;">
            <h2 style="margin: 0 0 12px 0; color: #0f172a; font-size: 20px;">Redefinição de Senha — Chronos</h2>
            <p style="margin: 0 0 16px 0; font-size: 14px; line-height: 1.6;">
                Olá, <strong>${String(nome || 'Administrador').replace(/[<>&"']/g, '')}</strong>. Recebemos uma solicitação para redefinir a senha da sua conta de administrador no Chronos.
            </p>
            <p style="margin: 0 0 24px 0;">
                <a href="${link}" style="display: inline-block; background-color: #1e293b; color: #ffffff; text-decoration: none; font-weight: 600; padding: 12px 24px; border-radius: 6px; font-size: 14px;">
                    Definir Nova Senha
                </a>
            </p>
            <p style="margin: 0 0 8px 0; font-size: 12px; color: #64748b; line-height: 1.5;">
                Este link expira em 30 minutos e pode ser utilizado apenas uma vez. Caso você não tenha solicitado a alteração, ignore este e-mail com segurança.
            </p>
        </div>
    `;

    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            from: getResendFromEmail(),
            to: [para],
            subject: 'Redefinição de senha — SistemaChronos',
            html
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
        const erro = await response.text().catch(() => '');
        throw new Error(`Falha ao enviar e-mail via Resend (${response.status}): ${erro}`);
    }

    return true;
}

module.exports = {
    enviarEmailRecuperacaoSenha
};
