# SistemaChronos - Diretrizes de Arquitetura e Desenvolvimento

Este documento define os padrões técnicos e estéticos do **SistemaChronos**, um sistema de ponto por reconhecimento facial de alta performance.

## 1. Pilha Tecnológica (Stack)

- **Runtime:** Node.js (v20+ recomendado).
- **Web Framework:** Express.js 5.x.
- **Engine de View:** EJS (Embedded JavaScript templates).
- **ORM:** Prisma 5.22.
- **Banco de Dados:** PostgreSQL (Produção) / SQLite (Desenvolvimento local opcional).
- **Containerização:** Docker e Docker Compose.
- **Reconhecimento Facial:** Microserviço **InsightFace (`buffalo_s`)** sobre **ONNX Runtime** (Python/FastAPI em rede interna) para extração de embeddings L2-normalizados de 512 dimensões a partir de buffers em **RAM**, com cache `Map<number, Float32Array>` e comparação por Similaridade de Cosseno residentes em memória no Node.js.

## 2. Padrões de Arquitetura

- **MCR (Model-Controller-Route):** Separação clara de responsabilidades.
- **Services:** Lógica de negócio complexa (como processamento de imagem e cálculos de jornada) deve residir em `services/`.
- **Middlewares:** Validação de tokens (JWT/Session), upload de arquivos e verificação de permissões.

## 3. Diretrizes de Código (Strict)

### 3.1. Comentários
- **PROIBIDO:** Comentários que explicam o *o quê* o código está fazendo quando o código já é autoexplicativo.
  - *Exemplo de erro:* `// Busca o usuário pelo ID` antes de `db.user.findUnique(...)`.
- **PERMITIDO:** Comentários que explicam o *porquê* de uma decisão complexa ou regras de negócio obscuras.

### 3.2. Engenharia
- **KISS (Keep It Simple, Stupid):** Proibido o uso de padrões de projeto complexos onde uma função simples resolve.
- **Sem Over-Engineering:** Evitar abstrações prematuras ou camadas de tradução de dados desnecessárias.

## 4. Reconhecimento Facial em RAM

- O modelo InsightFace (`buffalo_s` via `CPUExecutionProvider`) é carregado uma única vez no startup do microserviço `insightface`.
- O processamento de buffers de imagem e comparação por Similaridade de Cosseno sobre os vetores de 512 dimensões ocorrem estritamente em memória (`Map<number, Float32Array>` no Node.js).
- **Privacidade:** Fotos capturadas para cadastro ou registro de ponto são descartadas imediatamente após a extração do embedding, persistindo apenas o vetor numérico no banco de dados.

## 5. UI/UX e Design (Views EJS)

- **Estética Corporativa:** Foco em usabilidade, clareza e velocidade.
- **PROIBIDO Clichês de IA:**
  - Sem imagens de cérebros digitais, redes neurais brilhantes ou robôs.
  - Sem fundos "Matrix" ou partículas flutuantes azuis genéricas.
  - Sem ícones de "foguetinho" para indicar velocidade de IA.
- **Interface Limpa:** Use tipografia sólida (Inter, Roboto), espaçamento generoso e componentes funcionais do Bootstrap ou CSS customizado sóbrio.

## 6. Infraestrutura (Docker)

- O projeto deve ser executável via `docker compose up` (aplicação Node.js + PostgreSQL + microserviço `insightface` em rede interna).
- O `Dockerfile` deve utilizar builds multi-estágio para otimizar o tamanho da imagem final e a segurança.
- Volumes devem ser usados apenas para persistência de banco de dados, cache de pesos do InsightFace (`/root/.insightface`) e logs, nunca para código fonte em produção.
