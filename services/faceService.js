const prisma = require('../config/prisma');

const EMBEDDING_DIM = 512;
const LIMIAR_SIMILARIDADE_PADRAO = 0.45;
const INFERENCE_TIMEOUT_MS = 10000;

const descriptorsCache = new Map();
let cacheCarregado = false;

function getInsightFaceEndpoint() {
    const raw = (process.env.INSIGHTFACE_URL || 'http://insightface:8000/extract-embedding').trim();
    if (raw.endsWith('/extract-embedding')) return raw;
    return `${raw.replace(/\/$/, '')}/extract-embedding`;
}

function getSimilarityThreshold() {
    const parsed = parseFloat(process.env.FACE_SIMILARITY_THRESHOLD || '');
    return Number.isFinite(parsed) ? parsed : LIMIAR_SIMILARIDADE_PADRAO;
}

function normalizarDescritor(descriptor) {
    if (!descriptor) return null;
    if (descriptor instanceof Float32Array) {
        return descriptor.length === EMBEDDING_DIM ? descriptor : null;
    }
    if (Array.isArray(descriptor)) {
        return descriptor.length === EMBEDDING_DIM ? new Float32Array(descriptor) : null;
    }
    if (typeof descriptor === 'string') {
        try {
            const parsed = JSON.parse(descriptor);
            return Array.isArray(parsed) && parsed.length === EMBEDDING_DIM
                ? new Float32Array(parsed)
                : null;
        } catch {
            return null;
        }
    }
    return null;
}

function calcularSimilaridadeCosseno(vecA, vecB) {
    if (!vecA || !vecB || vecA.length !== vecB.length) return -1;

    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
        dot += vecA[i] * vecB[i];
        normA += vecA[i] * vecA[i];
        normB += vecB[i] * vecB[i];
    }

    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : -1;
}

async function carregarCacheDescritores() {
    const usuarios = await prisma.user.findMany({
        where: { faceDescriptor: { not: null } },
        select: { id: true, faceDescriptor: true }
    });

    descriptorsCache.clear();
    let ignoradosLegado = 0;

    for (const usuario of usuarios) {
        const vetor = normalizarDescritor(usuario.faceDescriptor);
        if (vetor) {
            descriptorsCache.set(Number(usuario.id), vetor);
        } else {
            ignoradosLegado++;
        }
    }

    cacheCarregado = true;
    console.log(`[FaceService] Cache InsightFace em RAM carregado (${descriptorsCache.size} descritor(es) de 512d).`);
    if (ignoradosLegado > 0) {
        console.warn(`[FaceService] ${ignoradosLegado} descritor(es) legado incompatível(is) ignorado(s); recadastre a biometria.`);
    }
}

async function carregarModelos() {
    await carregarCacheDescritores();
}

function atualizarCache(userId, descriptor) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return;

    const vetor = normalizarDescritor(descriptor);
    if (vetor) {
        descriptorsCache.set(id, vetor);
    } else {
        descriptorsCache.delete(id);
    }
}

function removerDoCache(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return;
    descriptorsCache.delete(id);
}

async function obterDescritorUsuario(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return null;

    if (descriptorsCache.has(id)) {
        return descriptorsCache.get(id);
    }

    // Read-through de segurança caso o cache ainda não possua o registro.
    const usuario = await prisma.user.findUnique({
        where: { id },
        select: { faceDescriptor: true }
    });
    const vetor = normalizarDescritor(usuario?.faceDescriptor);
    if (vetor) {
        descriptorsCache.set(id, vetor);
    }
    return vetor;
}

async function extrairDescritor(imageBuffer) {
    if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
        throw new Error('Buffer de imagem inválido.');
    }

    const formData = new FormData();
    formData.append('file', new Blob([imageBuffer], { type: 'image/jpeg' }), 'frame.jpg');

    const response = await fetch(getInsightFaceEndpoint(), {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(INFERENCE_TIMEOUT_MS)
    });

    if (response.status === 422) {
        return null;
    }

    if (!response.ok) {
        const erroTexto = await response.text().catch(() => '');
        throw new Error(`Falha no serviço InsightFace (${response.status}): ${erroTexto}`);
    }

    const data = await response.json();
    const embedding = Array.isArray(data) ? data : data?.embedding;
    const vetor = normalizarDescritor(embedding);

    if (!vetor) {
        throw new Error('Embedding facial inválido retornado pelo InsightFace.');
    }

    return vetor;
}

function serializarDescritor(descriptor) {
    const vetor = normalizarDescritor(descriptor);
    return vetor ? JSON.stringify(Array.from(vetor)) : null;
}

async function compararComUsuario(userId, descriptorSelfie, limiar = getSimilarityThreshold()) {
    const refDescriptor = await obterDescritorUsuario(userId);
    if (!refDescriptor) {
        return { biometriaCadastrada: false, reconhecido: false, similaridade: null };
    }

    const similaridade = calcularSimilaridadeCosseno(descriptorSelfie, refDescriptor);
    return {
        biometriaCadastrada: true,
        reconhecido: similaridade >= limiar,
        similaridade
    };
}

function getStatus() {
    return {
        motor: 'insightface-buffalo_s',
        modelosCarregados: cacheCarregado,
        cacheCarregado,
        endpoint: getInsightFaceEndpoint(),
        limiarSimilaridade: getSimilarityThreshold(),
        totalDescritoresEmRam: descriptorsCache.size
    };
}

module.exports = {
    EMBEDDING_DIM,
    LIMIAR_SIMILARIDADE_PADRAO,
    carregarModelos,
    carregarCacheDescritores,
    atualizarCache,
    removerDoCache,
    obterDescritorUsuario,
    extrairDescritor,
    serializarDescritor,
    compararComUsuario,
    getStatus
};
