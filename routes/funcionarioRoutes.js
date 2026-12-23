const express = require('express');
const router = express.Router();
const funcionarioController = require('../controllers/funcionarioController');

const upload = require('../middlewares/upload'); 

const { checarAutenticacao, restringirPorIP, checarTermos, checarStatusEmpresa } = require('../middlewares/auth');
const { criarRateLimiter } = require('../middlewares/rateLimit');

const limiterPonto = criarRateLimiter({ janelaMs: 15 * 60 * 1000, maxTentativas: 30, mensagem: 'Muitas tentativas de registro de ponto. Aguarde alguns minutos.' });

router.get('/dashboard', checarAutenticacao, checarStatusEmpresa, checarTermos, funcionarioController.renderDashboard);
router.get('/meu_relatorio', checarAutenticacao, checarStatusEmpresa, checarTermos, funcionarioController.renderMeuRelatorio);
router.get('/comprovante/:id', checarAutenticacao, checarStatusEmpresa, checarTermos, funcionarioController.renderComprovante);
router.post('/registrar', checarAutenticacao, checarStatusEmpresa, checarTermos, limiterPonto, restringirPorIP, upload.single('foto'), funcionarioController.registrarPonto);

module.exports = router;