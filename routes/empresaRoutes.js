const express = require('express');
const router = express.Router();
const empresaController = require('../controllers/empresaController');
const { criarRateLimiter } = require('../middlewares/rateLimit');

const limiterCadastro = criarRateLimiter({ janelaMs: 15 * 60 * 1000, maxTentativas: 10 });

router.get('/cadastrar', empresaController.renderCadastro);
router.post('/cadastrar', limiterCadastro, empresaController.cadastrarEmpresa);

module.exports = router;