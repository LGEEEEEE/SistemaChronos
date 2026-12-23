# SistemaChronos

Plataforma corporativa multi-tenant para controle de ponto eletrônico por reconhecimento facial processado integralmente em memória RAM, com suporte a PWA (iOS e Android), restrição de rede por IP, avaliação gratuita de 7 dias, cobrança via Asaas e geração de relatórios em planilha e PDF.

---

## Arquitetura e Pilha Tecnológica

- **Backend:** Node.js 20 LTS + Express 5.x (arquitetura MCR + `services/` + `middlewares/`)
- **Interface e PWA:** EJS com partials reutilizáveis, Bootstrap 5, tipografia Inter, `manifest.json` e Service Worker (`/sw.js`) para instalação em iPhone (Safari) e Android (Chrome)
- **ORM e Banco de Dados:** Prisma 5.22 + PostgreSQL 16 (sessões persistentes via `connect-pg-simple`)
- **Reconhecimento Facial em RAM:** Microserviço Python/FastAPI (`insightface-service/`) executando **InsightFace (`buffalo_s`)** sobre **ONNX Runtime** (`CPUExecutionProvider`), extraindo embeddings L2-normalizados de 512 dimensões sem gravação em disco; comparação no Node.js via **Similaridade de Cosseno** sobre cache `Map<number, Float32Array>` em memória com sincronização *write-through*
- **Pagamentos:** Integração com **Asaas API v3** (`Payment Links` + Webhook + fallback ativo de consulta)
- **Relatórios:** Exportação de faltas em CSV (com proteção contra Formula Injection) e espelho de ponto oficial em PDF via Puppeteer
- **Infraestrutura:** Docker (build multi-estágio) + Docker Compose (3 serviços: `db`, `insightface`, `app`)

### Estrutura do Projeto

```text
├── config/               # Instância do Prisma Client
├── controllers/          # Controladores HTTP (auth, empresa, funcionario, rh, pagamento, notificacao, superAdmin)
├── insightface-service/  # Microserviço FastAPI + InsightFace (buffalo_s) em rede interna
├── middlewares/          # Autenticação, RBAC (RH/SuperAdmin), restrição por IP, rate limit e upload em RAM
├── prisma/               # Schema do PostgreSQL (schema.prisma)
├── public/               # Ativos estáticos, manifest.json, sw.js e ícones PWA (public/icons/)
├── routes/               # Definição das rotas Express
├── services/             # faceService.js, jornadaService.js e lembreteService.js
├── views/                # Templates EJS e partials (head.ejs, navbar.ejs)
├── Dockerfile            # Build multi-estágio da aplicação Node.js 20
├── docker-compose.yml    # Orquestração db + insightface + app
└── .env.example          # Modelo de variáveis de ambiente
```

---

## Segurança, Privacidade e Regras de Negócio

- **Privacidade Biométrica (RAM-Only):** Fotos enviadas no cadastro, edição ou batida de ponto são processadas exclusivamente em `Buffer` na memória RAM e descartadas imediatamente após a extração do vetor de 512 dimensões (`faceDescriptor`). Nenhuma selfie é salva em disco ou nuvem.
- **Isolamento Multi-Tenant e RBAC:** Todas as consultas, edições, lançamentos manuais, exclusões de ponto e disparos de notificação validam o `empresaId` e o `role` armazenados no banco e na sessão.
- **Blindagem contra Concorrência e Ataques Comuns:**
  - Regeneração de sessão no login e cadastro (`Session Fixation` mitigation) com cookies `httpOnly`, `sameSite: 'lax'` e `secure: 'auto'`.
  - Travas transacionais (`SELECT ... FOR UPDATE`) no registro de ponto (evitando batidas duplicadas simultâneas) e no cadastro de colaboradores (evitando ultrapassar `limiteFuncionarios`).
  - Rate limiting nas rotas de autenticação e criação de conta, validação estrita de entradas, headers de segurança HTTP e proteção contra CSV Formula Injection.
- **Ciclo de Planos:**
  - **Teste Gratuito (7 dias):** toda nova empresa recebe 7 dias de acesso completo (até 5 colaboradores). Após o vencimento, colaboradores são bloqueados e o administrador é direcionado para `/planos`.
  - **Starter:** R$ 49,90/mês (até 5 colaboradores).
  - **Profissional:** R$ 149,90/mês (até 20 colaboradores + folha de ponto em PDF e exportação AFD).
  - **Enterprise:** limite e valor personalizados pelo Super Admin em `/superadmin/dashboard`.

---

## Primeiro Deploy em VPS com Ubuntu (22.04 / 24.04 LTS)

> **Importante:** Câmera (`getUserMedia`), geolocalização (GPS), instalação do PWA (iOS/Android) e notificações Web Push exigem **HTTPS** em produção. Configure um domínio apontando para o IP da VPS antes de finalizar o deploy.

### 1. Atualizar o servidor e configurar firewall (UFW)

Acesse a VPS via SSH e execute:

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl ufw ca-certificates gnupg

sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
```

*(Não libere as portas `5432` do PostgreSQL nem `8000` do InsightFace no firewall; elas ficam isoladas na rede interna do Docker.)*

### 2. Instalar Docker Engine e Docker Compose v2

```bash
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg

echo \
  "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \
  $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | \
  sudo tee /etc/apt/sources.list.d/docker.list > /dev/null

sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

Opcional (rodar Docker sem `sudo`):

```bash
sudo usermod -aG docker $USER
newgrp docker
```

Verifique que o Docker Compose v2.24+ está instalado (necessário para `format: raw` no `env_file`):

```bash
docker compose version
```

### 3. Clonar o repositório na VPS

```bash
sudo mkdir -p /opt/chronos
sudo chown -R $USER:$USER /opt/chronos
cd /opt/chronos

git clone <URL_DO_SEU_REPOSITORIO> .
```

### 4. Configurar variáveis de ambiente (`.env`)

Crie o `.env` a partir do modelo:

```bash
cp .env.example .env
```

Gere chaves seguras para sessão e notificações push:

```bash
# Segredo da sessão (copie a saída para SESSION_SECRET)
openssl rand -hex 32

# Chaves VAPID opcionais para Web Push (requer Node local ou rode dentro de um container temporário)
docker run --rm node:20-bookworm-slim npx --yes web-push generate-vapid-keys
```

Edite o `.env` (`nano .env`) ajustando **obrigatoriamente** para produção:

```env
NODE_ENV=production
PORT=3000
BASE_URL=https://ponto.seudominio.com.br

POSTGRES_USER=chronos
POSTGRES_PASSWORD=TROQUE_POR_SENHA_FORTE_DO_BANCO
POSTGRES_DB=chronos
DATABASE_URL=postgresql://chronos:TROQUE_POR_SENHA_FORTE_DO_BANCO@db:5432/chronos?schema=public
DB_SSL=false

SESSION_SECRET=COLE_A_CHAVE_GERADA_COM_OPENSSL

VAPID_PUBLIC_KEY=COLE_A_PUBLIC_KEY
VAPID_PRIVATE_KEY=COLE_A_PRIVATE_KEY

INSIGHTFACE_URL=http://insightface:8000/extract-embedding
FACE_SIMILARITY_THRESHOLD=0.45

ASAAS_ENV=production
ASAAS_API_KEY='$aact_prod_SUA_CHAVE_DO_ASAAS'
ASAAS_WEBHOOK_TOKEN=SEU_TOKEN_SECRETO_DO_WEBHOOK

RESEND_API_KEY=re_SUA_CHAVE_DO_RESEND
RESEND_FROM_EMAIL=Chronos <no-reply@seudominio.com.br>

ADMIN_EMAIL=rh@seudominio.com.br
ADMIN_SENHA=TROQUE_POR_SENHA_FORTE_RH
SUPER_ADMIN_EMAIL=admin@seudominio.com.br
SUPER_ADMIN_SENHA=TROQUE_POR_SENHA_FORTE_SUPERADMIN
```

> **Atenção sobre a `ASAAS_API_KEY`:** chaves do Asaas contêm `$` (`$aact_...`). Mantenha a chave entre aspas simples `'...'` no `.env` — o `docker-compose.yml` usa `format: raw` no `env_file` para impedir interpolação e a aplicação remove as aspas automaticamente.

### 5. Subir os containers e validar o Healthcheck

```bash
docker compose up -d --build
```

Na primeira inicialização, o serviço `insightface` fará o download automático dos pesos do modelo `buffalo_s` para o volume persistente `insightface_models` (`/root/.insightface`) e o serviço `app` sincronizará o schema do Prisma no PostgreSQL (`prisma db push --skip-generate`).

Acompanhe os logs até ver a inicialização completa:

```bash
docker compose logs -f
```

Valide o endpoint de saúde:

```bash
curl http://127.0.0.1:3000/health
```

Resposta esperada (`HTTP 200`):

```json
{
  "status": "ok",
  "database": "connected",
  "faceService": {
    "motor": "insightface-buffalo_s",
    "modelosCarregados": true,
    "cacheCarregado": true,
    "endpoint": "http://insightface:8000/extract-embedding",
    "limiarSimilaridade": 0.45,
    "totalDescritoresEmRam": 0
  }
}
```

### 6. Configurar Nginx + SSL (HTTPS com Let's Encrypt)

Instale o Nginx e o Certbot na VPS:

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

Crie a configuração do site (`/etc/nginx/sites-available/chronos`):

```nginx
server {
    listen 80;
    server_name ponto.seudominio.com.br;

    client_max_body_size 10M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
```

Ative o site e emita o certificado SSL:

```bash
sudo ln -s /etc/nginx/sites-available/chronos /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx

sudo certbot --nginx -d ponto.seudominio.com.br
```

*(Nota: o Express está configurado com `app.set('trust proxy', true)`, portanto `X-Forwarded-For` e `X-Forwarded-Proto` do Nginx garantem o IP real do colaborador para a restrição por IP e o funcionamento correto dos cookies `Secure`.)*

### 7. Configurar Webhook no Painel do Asaas

1. No painel do Asaas, acesse **Integrações → Webhooks** e crie um webhook:
   - **URL do Webhook:** `https://ponto.seudominio.com.br/pagamento/webhook`
   - **Versão da API:** `v3`
   - **Token de autenticação:** exatamente o mesmo valor definido em `ASAAS_WEBHOOK_TOKEN` no `.env`
   - **Eventos marcados:** `PAYMENT_CONFIRMED` e `PAYMENT_RECEIVED`
2. Em **Minha Conta → Informações** no Asaas, cadastre o domínio `ponto.seudominio.com.br` para habilitar o redirecionamento automático pós-pagamento (`callback.successUrl`).

---

## Instalação do PWA no Celular

Após acessar `https://ponto.seudominio.com.br` pelo navegador:
- **Android (Chrome):** menu **⋮ → Instalar aplicativo** (ou banner automático de instalação).
- **iPhone (Safari):** botão **Compartilhar → Adicionar à Tela de Início**.

---

## Operação, Atualização e Backup na VPS

### Atualizar código após `git pull`

```bash
cd /opt/chronos
git pull
docker compose up -d --build app
```

### Recarregar alterações apenas no `.env`

```bash
docker compose up -d --force-recreate app
```

### Backup e restauração do PostgreSQL

```bash
# Gerar backup compactado
docker compose exec -T db pg_dump -U chronos -d chronos | gzip > backup_chronos_$(date +%F).sql.gz

# Restaurar backup
gunzip -c backup_chronos_AAAA-MM-DD.sql.gz | docker compose exec -T db psql -U chronos -d chronos
```

---

## Execução Local (Desenvolvimento)

Para rodar localmente com Docker (incluindo banco + InsightFace + app):

```bash
cp .env.example .env
docker compose up -d --build
```

Para rodar o Node.js direto na máquina conectando aos serviços de apoio (`db` e `insightface`) no Docker:

```bash
docker compose up -d db insightface
npm install
npx prisma generate
npx prisma db push
npm run dev
```

*(Quando rodar o Node fora do Docker, ajuste `DATABASE_URL` para `localhost:5432` e `INSIGHTFACE_URL` para `http://localhost:8000/extract-embedding`, expondo temporariamente a porta `8000` apenas em ambiente local se necessário.)*
