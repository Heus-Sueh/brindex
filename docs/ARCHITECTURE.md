# Arquitetura e Módulos — Brindex

Este documento descreve a arquitetura interna, o fluxo de dados, os contratos HTTP e a responsabilidade de cada módulo do **Brindex**.

---

## 1. Visão Geral do Sistema

O Brindex é um servidor HTTP ESM em TypeScript (Fastify v5 + Undici v7, empacotado com **Vite+ / tsdown**) que atua como addon Stremio para conteúdo brasileiro. Ele agrega resultados de um `torrent-indexer` (Meilisearch + scrapers de trackers BR) e de addons Stremio externos, normaliza metadados e entrega streams em dois modos:

- **Modo Debrid (TorBox / Real-Debrid):** verifica disponibilidade em cache e entrega URLs `/resolve` que, no momento do play, convertem o magnet (ou WebDL) em link HTTP direto.
- **Modo P2P Direto (`/p2p/manifest.json`):** retorna magnets diretos com `infoHash` e rótulo `[P2P] Brindex`, sem exigir conta Debrid.

```mermaid
flowchart TD
    Client["Stremio / AIOStreams"] --> Router["Fastify (src/routes/routes.ts)"]

    Router -->|"/manifest.json, /p2p/manifest.json, /:provider/:token/manifest.json"| ConfigCtrl["ConfigController"]
    Router -->|"/, /configure"| ConfigCtrl
    Router -->|"/stream/..., /p2p/stream/..., /:provider/:token/stream/..."| StreamCtrl["StreamController"]
    Router -->|"/resolve, /:provider/:token/resolve"| StreamCtrl

    StreamCtrl --> SourceSvc["SourceService (busca paralela)"]
    SourceSvc --> IndexerProv["TorrentIndexerProvider"]
    SourceSvc --> AddonProv["StremioAddonProvider (addons externos)"]

    IndexerProv --> Meta["Cinemeta + TMDB PT-BR (Promise.all)"]
    IndexerProv --> FastPath["Fase 1: /search (Meilisearch)"]
    IndexerProv --> MidPath["Fase 2: /indexers/search (live com deadline)"]
    IndexerProv --> BgQueue["GlobalIndexerQueue (warm em background)"]

    StreamCtrl --> DebridCheck["Cache Check (TorboxService / RealDebridService)"]
    StreamCtrl --> StreamSvc["StreamService (metadados, idiomas, badges)"]
    StreamCtrl -->|"/resolve (no play)"| FileSel["file-selector.ts + Debrid API"]
```

---

## 2. Rotas HTTP (`src/routes/routes.ts`)

| Método        | Rota                                                               | Descrição                                                                                                                                   |
| ------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`         | `/` e `/configure`                                                 | Renderiza a interface web de configuração (`public/config-page.js`), com seleção de TorBox, Real-Debrid ou P2P Direto.                      |
| `ALL`         | `/manifest.json`                                                   | Manifesto padrão (exige configuração se nenhum token for informado).                                                                        |
| `ALL`         | `/p2p/manifest.json`                                               | Manifesto pronto para uso sem Debrid (`behaviorHints.p2p: true`, `configurationRequired: false`).                                           |
| `ALL`         | `/:token/manifest.json`                                            | Manifesto legado com token simples no caminho.                                                                                              |
| `ALL`         | `/:provider/:token/manifest.json`                                  | Manifesto moderno com provedor (`torbox` ou `realdebrid`) e token no caminho.                                                               |
| `ALL`         | `/stream/:type/:id.json`                                           | Busca streams (usa token de query/header/env se houver, ou fallback P2P).                                                                   |
| `ALL`         | `/p2p/stream/:type/:id.json`                                       | Busca streams sempre em modo P2P direto (`p2pMode: true`).                                                                                  |
| `ALL`         | `/:token/stream/:type/:id.json`                                    | Busca streams (formato legado).                                                                                                             |
| `ALL`         | `/:provider/:token/stream/:type/:id.json`                          | Busca streams com provedor e token explícitos. Aceita `?fresh=1` para ignorar caches locais.                                                |
| `GET`, `HEAD` | `/resolve`, `/resolve/:token/:magnet`, `/:provider/:token/resolve` | `HEAD` responde `204` (probe); `GET` resolve o magnet/WebDL no provedor Debrid e redireciona (`302`) para o link direto ou vídeo de espera. |
| `GET`         | `/placeholder/downloading.mp4`                                     | Vídeo placeholder servido de `public/` enquanto um torrent não cacheado está baixando no Debrid.                                            |
| `GET`         | `/health`                                                          | Healthcheck JSON (`{ status: "ok", timestamp }`).                                                                                           |

---

## 3. Mapa de Módulos

### Entrada, Rotas e Configuração

| Arquivo                                                               | Responsabilidade                                                                                                                                         |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/server.ts`](../src/server.ts)                                   | Carrega `.env`, lê configuração via `ConfigService` e inicia o servidor Fastify em `0.0.0.0:PORT`.                                                       |
| [`src/routes/routes.ts`](../src/routes/routes.ts)                     | Registra `@fastify/cors`, `@fastify/static` (`public/`) e todos os endpoints Stremio, P2P, `/resolve` e `/health`.                                       |
| [`src/config/sources.ts`](../src/config/sources.ts)                   | Instancia os provedores ativos (`TorrentIndexerProvider` + addons configurados em `STREMIO_ADDON_SOURCES` com fallback seguro para `Mico-Leão Dublado`). |
| [`src/services/config-service.ts`](../src/services/config-service.ts) | Carrega e normaliza variáveis de ambiente (`PORT`, `BASE_URL`, `LOG_LEVEL`, `TORBOX_WAIT_VIDEO_URL`, `TORBOX_STREAM_LIMIT`).                             |

### Controllers

| Arquivo                                                                           | Responsabilidade                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/controllers/config-controller.ts`](../src/controllers/config-controller.ts) | Gera o `AddonManifest` (Debrid ou P2P) e o HTML da página de configuração com escape HTML contra XSS.                                                                                   |
| [`src/controllers/stream-controller.ts`](../src/controllers/stream-controller.ts) | Orquestra a busca em `SourceService`, consulta disponibilidade em cache no Debrid, constrói URLs `/resolve` ou payloads P2P, ordena/limita streams e processa `processLinkForPlayback`. |

### Serviços Core e Indexação

| Arquivo                                                                                   | Responsabilidade                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/services/base-source-provider.ts`](../src/services/base-source-provider.ts)         | Contrato abstrato `BaseSourceProvider` e interface `SourceFetchOptions` para qualquer fonte de streams.                                                                                                                                                           |
| [`src/services/source-service.ts`](../src/services/source-service.ts)                     | Dispara `getStreams` em paralelo em todas as fontes de `SOURCES`, isolando falhas individuais.                                                                                                                                                                    |
| [`src/services/torrent-indexer-provider.ts`](../src/services/torrent-indexer-provider.ts) | Orquestra a busca híbrida em 2 fases + fallback, metadados Cinemeta/TMDB em paralelo, caches limitados (`BoundedTtlCache`), circuit breaker/cooldown por indexador, ranking por performance histórica e fila global de background warming (`GlobalIndexerQueue`). |
| [`src/services/indexer/types.ts`](../src/services/indexer/types.ts)                       | Tipos internos do indexador (`ParsedIdInfo`, `CinemetaMeta`, `TorrentResult`, `MatchContext`, métricas de performance e falha).                                                                                                                                   |
| [`src/services/indexer/text-utils.ts`](../src/services/indexer/text-utils.ts)             | Funções puras de limpeza de títulos BR (`cleanIndexerTitle`), parse/formatação de tamanho, inferência de qualidade, bandeiras/aliases de idiomas, `SITE_LABEL_MAP` e decodificação de links adware Base64 (BLUDV).                                                |
| [`src/services/indexer/episode-parser.ts`](../src/services/indexer/episode-parser.ts)     | Parse de ID Stremio (`ttXXXX:S:E`), regexes PT-BR de temporada/episódio/packs completos, geração de queries multi-idioma, `isRelevantTorrent` e `scoreTorrentForQuery`.                                                                                           |
| [`src/services/stremio-addon-provider.ts`](../src/services/stremio-addon-provider.ts)     | Consome addons Stremio externos com timeout configurável (`STREMIO_ADDON_TIMEOUT_MS`), drenando corpo de erro e normalizando qualidade, tamanho, seeders, `infoHash` e idiomas.                                                                                   |
| [`src/services/stream-service.ts`](../src/services/stream-service.ts)                     | Monta o objeto `StremioStream` final (títulos, badges `[TB+]`/`[RD+]`/`[P2P]`, bandeiras, `bingeGroup`, `behaviorHints`), codifica/decodifica `StreamContext` em Base64URL e resolve provedor/token Debrid.                                                       |

### Debrid e Seleção de Arquivos

| Arquivo                                                                       | Responsabilidade                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/services/file-selector.ts`](../src/services/file-selector.ts)           | Motor compartilhado de seleção de vídeo em torrents multi-arquivo e season packs: rejeita junk/samples/anúncios (< 5 MB ou regex de spam) e pontua episódios em formatos `SxxExx`, `N×NN`, `Episódio N`, `Capítulo N` e números soltos. |
| [`src/services/realdebrid-service.ts`](../src/services/realdebrid-service.ts) | Cliente da API REST do Real-Debrid (`/torrents/addMagnet`, `selectFiles`, `info`, `unrestrict/link`, `instantAvailability` com cache TTL/LRU).                                                                                          |
| [`src/services/torbox-client.ts`](../src/services/torbox-client.ts)           | Cliente HTTP enxuto para endpoints `/v1/api/torrents/*` e `/v1/api/webdl/*` do TorBox.                                                                                                                                                  |
| [`src/services/torbox-service.ts`](../src/services/torbox-service.ts)         | Fluxo completo de TorBox (cache check, magnet → direct URL, WebDL → direct URL, tentativas rápidas com fallback para vídeo de espera).                                                                                                  |

### Utilitários, Modelos, Scripts e Frontend

| Arquivo                                                           | Responsabilidade                                                                                                                                           |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/utils/ttl-cache.ts`](../src/utils/ttl-cache.ts)             | `BoundedTtlCache<K, V>`: cache em memória com expiração por TTL e evicção LRU limitada por `maxEntries`.                                                   |
| [`src/models/*.ts`](../src/models/)                               | Interfaces TypeScript de configuração, Debrid, Real-Debrid, fontes e streams.                                                                              |
| [`src/scripts/fetch-latest.ts`](../src/scripts/fetch-latest.ts)   | Script para pré-aquecer o Meilisearch com lançamentos recentes de cada indexador (`npm run populate:latest`).                                              |
| [`src/scripts/populate-tmdb.ts`](../src/scripts/populate-tmdb.ts) | Script para pré-aquecer o Meilisearch com tendências do TMDB (`npm run populate:tmdb` / `populate:tmdb:all`).                                              |
| [`public/config-page.js`](../public/config-page.js)               | Lógica client-side da página `/configure` (alternância TorBox / Real-Debrid / P2P, modal de instalação, deep-link `stremio://`, QR Code e URL AIOStreams). |

---

## 4. Fluxo de Busca Híbrida e Resiliência

1. **Resolução paralela de metadados:** `fetchCinemetaMeta` e `fetchLocalizedTitleCandidates` (TMDB PT-BR) rodam em paralelo com `Promise.all` e resultados são armazenados em `BoundedTtlCache` (5 min para Cinemeta, 7 dias para TMDB).
2. **Fase 1 (Fast-Path — Meilisearch):** dispara consultas paralelas em `GET /search?q=<query>&limit=100` (uma por variante de query, até 5 em paralelo, respeitando o `r.URL.Query().Get("q")` e o limite máximo de 100 do `torrent-indexer` oficial) e deduplica os resultados. Se retornar streams válidos, responde imediatamente e agenda warming em background na `GlobalIndexerQueue`.
3. **Fase 2 (Mid-Path — Live Scrape com deadline global):** descobre indexadores ativos em `GET /` e consulta `/indexers/{nome}?q=...&filter_results=true` (em buscas textuais) protegido por `Promise.race` + `clearTimeout` no `finally`. Um endpoint custom `/indexers/search` pode ser habilitado opcionalmente via `TORRENT_INDEXER_ENABLE_BULK_ENDPOINT=true`.
4. **Fase 2.5 (Fallback amplo):** se o Mid-Path também vier vazio e houver queries adicionais, executa `fetchMultiSearchResults` antes de retornar lista vazia.
5. **Saúde de indexadores:** falhas `5xx`/rede incrementam contador por indexador; ao atingir `TORRENT_INDEXER_FAILURE_THRESHOLD`, o indexador entra em cooldown por `TORRENT_INDEXER_FAILURE_COOLDOWN_MS`. A prioridade dos indexadores é ajustada dinamicamente com média móvel exponencial de latência e taxa de acerto.

---

## 5. Toolchain (Vite+)

Toda a toolchain de desenvolvimento está consolidada em [`vite.config.ts`](../vite.config.ts) via `vite-plus` (`vp`):

- **`vp pack` (`npm run build`):** empacota `src/server.ts` em `dist/server.js` (ESM Node 22+).
- **`vp check` (`npm run check`):** executa formatação (`Oxfmt`), linting type-aware (`Oxlint`) e checagem de tipos (`tsrs`) em uma única passagem.
- **`vp test run` (`npm test`):** executa a suíte unitária e de integração em TypeScript com Vitest 5 (`vite-plus/test`).
