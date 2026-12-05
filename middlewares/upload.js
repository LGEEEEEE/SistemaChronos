const multer = require('multer');

// Mantem uploads em RAM para extracao de descritores faciais sem gravacao em disco.
const storage = multer.memoryStorage();

const upload = multer({
    storage: storage,
    limits: {
        fileSize: 5 * 1024 * 1024
    }
});

module.exports = upload;