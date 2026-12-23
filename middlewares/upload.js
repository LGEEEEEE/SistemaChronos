const multer = require('multer');

const MIME_IMAGENS_PERMITIDOS = new Set(['image/jpeg', 'image/png', 'image/webp']);

// Mantem uploads em RAM para extracao de descritores faciais sem gravacao em disco.
const storage = multer.memoryStorage();

const upload = multer({
    storage,
    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 1,
        fields: 20,
        fieldSize: 64 * 1024
    },
    fileFilter: (req, file, cb) => {
        if (file && MIME_IMAGENS_PERMITIDOS.has(file.mimetype)) {
            return cb(null, true);
        }
        const err = new Error('Formato de arquivo inválido. Envie apenas imagens JPG, PNG ou WebP.');
        err.code = 'INVALID_FILE_TYPE';
        return cb(err);
    }
});

module.exports = upload;
