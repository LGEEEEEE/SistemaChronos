const express = require('express');
const router = express.Router();
const pagamentoController = require('../controllers/pagamentoController');
const { criarRateLimiter } = require('../middlewares/rateLimit');

const limiterCheckout = criarRateLimiter({ janelaMs: 15 * 60 * 1000, maxTentativas: 15, mensagem: 'Muitas tentativas de checkout. Aguarde alguns minutos.' });

// ==========================================
// A NOSSA NOVA LANDING PAGE (Página Inicial)
// ==========================================
router.get('/', (req, res) => {
    if (req.session.userId) {
        if (req.session.userRole === 'rh' || req.session.userRole === 'superadmin') {
            return res.redirect('/rh/dashboard');
        } else {
            return res.redirect('/dashboard');
        }
    }
    res.render('index'); 
});

// ==========================================
// PÁGINA DE PLANOS E CHECKOUT
// ==========================================
router.get('/planos', pagamentoController.renderPlanos); 

// Rotas de pagamento (Asaas)
router.post('/pagamento/checkout', limiterCheckout, pagamentoController.checkout);
router.post('/pagamento/webhook', pagamentoController.webhook);

router.get('/pagamento/status/:id', pagamentoController.verificarStatus);

// Rota da Tela de Sucesso
router.get('/pagamento/sucesso', pagamentoController.sucesso);

module.exports = router;