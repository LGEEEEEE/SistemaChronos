from contextlib import asynccontextmanager
import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from insightface.app import FaceAnalysis

MIN_DET_SCORE = 0.5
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

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Imagem vazia.")

    np_buffer = np.frombuffer(raw_bytes, dtype=np.uint8)
    del raw_bytes

    img = cv2.imdecode(np_buffer, cv2.IMREAD_COLOR)
    del np_buffer

    if img is None:
        raise HTTPException(status_code=400, detail="Arquivo de imagem inválido ou corrompido.")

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
