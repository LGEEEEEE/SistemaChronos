from contextlib import asynccontextmanager
import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from insightface.app import FaceAnalysis

MIN_DET_SCORE = 0.5
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGE_PIXELS = 25_000_000
MAX_INFERENCE_SIDE = 1280
face_app: FaceAnalysis | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global face_app
    app_instance = FaceAnalysis(name="buffalo_s", providers=["CPUExecutionProvider"])
    app_instance.prepare(ctx_id=-1, det_size=(320, 320), det_thresh=MIN_DET_SCORE)
    face_app = app_instance
    yield
    face_app = None


app = FastAPI(lifespan=lifespan)


@app.post("/extract-embedding")
async def extract_embedding(file: UploadFile = File(...)):
    if face_app is None:
        raise HTTPException(status_code=503, detail="Modelo facial ainda está carregando.")

    raw_bytes = await file.read(MAX_IMAGE_BYTES + 1)
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Imagem vazia.")
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        del raw_bytes
        raise HTTPException(status_code=413, detail="Imagem excede o limite máximo de 5 MB.")

    np_buffer = np.frombuffer(raw_bytes, dtype=np.uint8)
    del raw_bytes

    img = cv2.imdecode(np_buffer, cv2.IMREAD_COLOR)
    del np_buffer

    if img is None:
        raise HTTPException(status_code=400, detail="Arquivo de imagem inválido ou corrompido.")

    h, w = img.shape[:2]
    if h <= 0 or w <= 0 or (h * w) > MAX_IMAGE_PIXELS:
        del img
        raise HTTPException(status_code=400, detail="Resolução de imagem acima do limite permitido.")

    maior_lado = max(h, w)
    if maior_lado > MAX_INFERENCE_SIDE:
        escala = MAX_INFERENCE_SIDE / float(maior_lado)
        img = cv2.resize(img, (int(w * escala), int(h * escala)), interpolation=cv2.INTER_AREA)

    faces = face_app.get(img)
    del img

    if len(faces) == 0:
        raise HTTPException(status_code=422, detail="Nenhum rosto detectado na imagem.")
    if len(faces) > 1:
        raise HTTPException(status_code=422, detail="Múltiplos rostos detectados. Envie apenas um rosto.")

    face = faces[0]
    if float(face.det_score) < MIN_DET_SCORE:
        raise HTTPException(status_code=422, detail="Confiança de detecção facial insuficiente.")

    embedding = face.normed_embedding
    if embedding is None or len(embedding) != 512:
        raise HTTPException(status_code=500, detail="Falha ao extrair vetor facial de 512 dimensões.")

    norm = float(np.linalg.norm(embedding))
    if norm > 0:
        embedding = embedding / norm

    return embedding.astype(np.float32).tolist()
