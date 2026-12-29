# Guia de Contribuição — Brindex

Obrigado pelo interesse em contribuir com o **Brindex**! Este guia reúne o fluxo de setup, padrões de código, estratégia de testes e processo de Pull Request.

---

## 1. Pré-requisitos

- **Node.js:** `^22.18.0 || ^24.11.0 || >=26.0.0` (consulte [`.nvmrc`](.nvmrc))
- **npm:** 10+
- **Opcional (para testes contra indexador real):** instância local ou remota do [`torrent-indexer`](https://github.com/felipemarinho97/torrent-indexer) e uma `TMDB_API_KEY`.

---

## 2. Setup Local

```bash
git clone https://github.com/GuickerZ/guindex.git
cd guindex
npm install
cp .env.example .env
```

Inicie o servidor em modo watch (empacota com `vp pack --watch` e reinicia automaticamente):

```bash
npm run dev
```

O servidor sobe por padrão em `http://localhost:7000` (página de configuração em `/configure` e healthcheck em `/health`).

---

## 3. Comandos Principais (Vite+)

O projeto utiliza a toolchain unificada **[Vite+](https://viteplus.dev/guide/)** configurada em [`vite.config.ts`](vite.config.ts):

| Comando                 | O que faz                                                                         |
| ----------------------- | --------------------------------------------------------------------------------- |
| `npm run check`         | Executa formatação (`Oxfmt`), linting type-aware (`Oxlint`) e typecheck (`tsrs`). |
| `npx vp check --fix`    | Corrige automaticamente formatação e fixes seguros de lint.                       |
| `npm test`              | Executa toda a suíte unitária e de integração offline (`vp test run`).            |
| `npm run test:watch`    | Executa os testes em modo watch (`vp test`).                                      |
| `npm run build`         | Gera o bundle de produção em `dist/server.js` (`vp pack`).                        |
| `npm run test:midpatch` | Mede latência de cold-path contra um `torrent-indexer` real (opcional).           |

---

## 4. Arquitetura e Onde Fazer Mudanças

Antes de abrir um PR com alterações estruturais, consulte [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) para entender o fluxo completo.

### Regras de organização

- **Lógica pura vs. I/O:** mantenha funções de parsing, regex, limpeza de título, ranking e seleção de arquivos como funções puras em `src/services/indexer/` ou `src/services/file-selector.ts` — isso facilita testes determinísticos sem rede.
- **Caches em memória:** sempre use `BoundedTtlCache` (`src/utils/ttl-cache.ts`) em vez de `Map` sem limite, evitando vazamentos de memória em VPS.
- **Requisições HTTP (`undici`):**
  - Sempre defina timeout (`AbortSignal.timeout(...)` ou `headersTimeout`/`bodyTimeout`).
  - Em respostas `>= 400` onde o corpo não é lido, sempre drene o stream com `await response.body.dump().catch(() => undefined)` para não vazar sockets.
- **Segurança:**
  - Nunca faça commit de chaves de API, tokens Debrid ou JWTs (nem em scripts de teste).
  - Qualquer valor dinâmico inserido em HTML deve passar por `ConfigController.escapeHtml`.

### Como adicionar uma nova fonte de streams

1. Crie uma classe estendendo `BaseSourceProvider` (`src/services/base-source-provider.ts`) implementando `getStreams(type, id, options)`.
2. Registre a fonte em `src/config/sources.ts` (de preferência configurável via variável de ambiente).
3. Adicione testes unitários com servidor HTTP mock local (sem depender de internet) em `tests/unit/`.

### Como adicionar um novo provedor Debrid

1. Adicione o novo identificador em `DebridProvider` (`src/models/debrid-model.ts`).
2. Implemente o serviço em `src/services/<provedor>-service.ts` reutilizando `selectBestMediaFile` (`src/services/file-selector.ts`) e `BoundedTtlCache` (`src/utils/ttl-cache.ts`).
3. Integre a seleção de provedor/token em `StreamService.resolveDebridSelection` (`src/services/stream-service.ts`), `StreamController` (`src/controllers/stream-controller.ts`), `ConfigController` (`src/controllers/config-controller.ts`) e `public/config-page.js`.

---

## 5. Como Escrever Testes

Os testes ficam em `tests/unit/*.test.ts` e importam utilitários diretamente de `vite-plus/test`:

```ts
import { describe, expect, it } from 'vite-plus/test';
import { cleanIndexerTitle } from '../../src/services/indexer/text-utils.js';

describe('cleanIndexerTitle', () => {
  it('remove prefixos de spam de trackers BR', () => {
    expect(cleanIndexerTitle('[EVITE.COPIAS] Filme.2024.1080p.mkv')).toBe('Filme.2024.1080p');
  });
});
```

Diretrizes:

- Testes em `tests/unit/` devem ser **100% offline e determinísticos** (use `node:http` para simular respostas do `torrent-indexer` ou `fastify.inject()` para testar rotas).
- Toda correção de bug deve incluir um teste de regressão que falharia antes do fix.

---

## 6. Padrão de Branches, Commits e Pull Requests

1. Crie uma branch a partir de `main`:
   ```bash
   git checkout -b feat/minha-melhoria
   # ou fix/descricao-do-bug, docs/..., refactor/...
   ```
2. Use mensagens de commit descritivas no formato Conventional Commits:
   - `feat: suporte a modo P2P opcional na pagina de configuracao`
   - `fix: corrige selecao de arquivo com fileId 0 no TorBox`
   - `refactor: extrai episode-parser do TorrentIndexerProvider`
   - `test: adiciona testes de integracao das rotas /p2p`
   - `docs: adiciona documentacao de arquitetura e guia de contribuicao`
3. Antes de abrir o Pull Request, valide localmente:
   ```bash
   npm run check
   npm test
   npm run build
   ```
4. No PR, descreva claramente:
   - O problema resolvido ou funcionalidade adicionada;
   - Como testar/validar a mudança;
   - Eventuais novas variáveis de ambiente ou impactos em compatibilidade.

---

## 7. Reportar Bugs e Vulnerabilidades

- **Bugs e sugestões:** abra uma [Issue](https://github.com/GuickerZ/guindex/issues) informando versão do Node, passos para reproduzir, logs relevantes (sem expor tokens!) e comportamento esperado.
- **Segurança:** evite publicar tokens, chaves ou exploits diretamente em issues públicas; reporte o impacto e a área afetada para coordenação segura da correção.
