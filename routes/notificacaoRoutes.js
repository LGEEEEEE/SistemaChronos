const express = require('express');
const router = express.Router();
const notificacaoController = require('../controllers/notificacaoController');
const { checarAutenticacao, checarAutorizacaoRH } = require('../middlewares/auth');

router.post('/notificacao/inscrever', checarAutenticacao, notificacaoController.salvarInscricao);
router.post('/notificacao/disparar', checarAutenticacao, checarAutorizacaoRH, notificacaoController.dispararNotificacao);

module.exports = router;
