import { describe, expect, it } from 'vite-plus/test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TorrentIndexerProvider } from '../../src/services/torrent-indexer-provider.js';
import {
  cleanIndexerTitle,
  mapLanguageToDisplay,
  normalizeTorrentPayload,
  parseSizeString,
} from '../../src/services/indexer/text-utils.js';
import {
  buildTextQueryCandidates,
  extractEpisodeFromTorrent,
  extractSeasonFromTorrent,
  extractSeasonRangeFromTexts,
  isCompleteSeriesPack,
  isRelevantTorrent,
  parseStremioId,
} from '../../src/services/indexer/episode-parser.js';

function createMockIndexerServer(handler: http.RequestListener) {
  return new Promise<{ server: http.Server; url: string }>((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

describe('indexer/episode-parser & indexer/text-utils', () => {
  it('handles PT-BR accented patterns, mojibake-free flags, and relevance filtering', () => {
    expect(extractSeasonFromTorrent({ title: 'The Boys 4ª Temporada 1080p' })).toBe(4);
    expect(extractSeasonFromTorrent({ title: 'Walking Dead 3×02 Dublado' })).toBe(3);
    expect(extractEpisodeFromTorrent({ title: 'Walking Dead 3×02 Dublado' })).toBe(2);
    expect(extractEpisodeFromTorrent({ title: 'Serie Episódio 12 1080p' })).toBe(12);
    expect(extractEpisodeFromTorrent({ title: 'Serie Capítulo 05 1080p' })).toBe(5);

    expect(extractSeasonRangeFromTexts(['Série 1ª até 3ª Temporada Completa'])).toEqual({
      start: 1,
      end: 3,
    });
    expect(isCompleteSeriesPack(['The Boys Série Completa Dual Áudio'])).toBe(true);
    expect(isCompleteSeriesPack(['Coleção Completa 1080p'])).toBe(true);

    expect(mapLanguageToDisplay('Portuguese')).toBe('🇧🇷');
    expect(mapLanguageToDisplay('English')).toBe('🇺🇸');
    expect(parseSizeString('4.5 GB')).toBe(Math.round(4.5 * 1024 * 1024 * 1024));
  });

  it('parses Stremio IDs, generates series query candidates, and filters irrelevant torrents', () => {
    const parsed = parseStremioId('tt1190634:4:1');
    expect(parsed).toEqual({ imdbId: 'tt1190634', season: 4, episode: 1 });

    const candidates = buildTextQueryCandidates('series', parsed, ['The Boys'], 2024);
    expect(candidates).toContain('The Boys S04E01');
    expect(candidates).toContain('The Boys temporada 4');

    const ctx = { parsed, type: 'series', targetTitles: ['The Boys'] };
    expect(
      isRelevantTorrent(
        { title: 'The Boys S04E01 1080p DUAL', imdb: 'https://imdb.com/title/tt1190634/' },
        ctx,
        () => [],
      ),
    ).toBe(true);
    expect(
      isRelevantTorrent(
        { title: 'The Boys S03E01 1080p DUAL', imdb: 'https://imdb.com/title/tt1190634/' },
        ctx,
        () => [],
      ),
    ).toBe(false);
  });

  it('cleans dirty Brazilian indexer titles and decodes BLUDV adware links', () => {
    const cleaned = cleanIndexerTitle(
      '[EVITE.COPIAS] WWW.COMANDOTORRENTS.COM.Oppenheimer.2023.1080p.DUAL.MKV.MKV.-comando.la',
    );
    expect(cleaned).not.toContain('EVITE.COPIAS');
    expect(cleaned).not.toContain('COMANDOTORRENTS');
    expect(cleaned).not.toContain('comando.la');
    expect(cleaned).toContain('Oppenheimer');

    const realMagnet = `magnet:?xt=urn:btih:${'b'.repeat(40)}&dn=Test`;
    const reversedB64 = Buffer.from(realMagnet, 'utf-8')
      .toString('base64')
      .split('')
      .reverse()
      .join('');
    const normalized = normalizeTorrentPayload([
      {
        title: 'Test Movie 2024 1080p',
        url: `https://systemads.org/get.php?id=${encodeURIComponent(reversedB64)}`,
      },
    ]);
    expect(normalized[0]?.magnet).toBe(realMagnet);
  });
});

describe('TorrentIndexerProvider', () => {
  it('integrates getSearchStreams with a mock indexer HTTP API', async () => {
    const hashA = '1'.repeat(40);
    const hashB = '2'.repeat(40);

    const { server, url } = await createMockIndexerServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.startsWith('/search')) {
        res.end(
          JSON.stringify({
            results: [
              {
                title: 'Oppenheimer (2023) 1080p BluRay Dual Audio',
                imdb: 'https://www.imdb.com/title/tt15398776/',
                magnet_link: `magnet:?xt=urn:btih:${hashA}&dn=Oppenheimer`,
                info_hash: hashA,
                size: '4.5 GB',
                seed_count: 120,
                audio: ['Português', 'Inglês'],
                details: 'https://torrentdosfilmes.se/oppenheimer-2023/',
              },
              {
                title: 'Oppenheimer (2023) 2160p 4K Dublado',
                imdb: 'https://www.imdb.com/title/tt15398776/',
                magnet_link: `magnet:?xt=urn:btih:${hashB}&dn=Oppenheimer4K`,
                info_hash: hashB,
                size: '12.2 GB',
                seed_count: 85,
                audio: ['Português'],
                details: 'https://starckfilmes.com/oppenheimer-4k/',
              },
              {
                title: 'Oppenheimer Sample',
                magnet_link: `magnet:?xt=urn:btih:${'3'.repeat(40)}`,
                info_hash: '3'.repeat(40),
                size: '1.2 MB',
                seed_count: 10,
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const provider = new TorrentIndexerProvider('Brindex', url);
      const streams = await provider.getSearchStreams('Oppenheimer', { forceFresh: true });

      expect(streams).toHaveLength(2);
      expect(streams[0]?.infoHash).toBe(hashA);
      expect(streams[0]?.quality).toBe('1080p');
      expect(streams[0]?.languages).toEqual(['Portuguese', 'English']);
      expect(streams[0]?.source).toBe('Torrent dos Filmes');

      expect(streams[1]?.infoHash).toBe(hashB);
      expect(streams[1]?.quality).toBe('4K');
      expect(streams[1]?.source).toBe('Starck Filmes');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('follows upstream torrent-indexer API contract (/search single-q + limit=100, GET /, filter_results=true)', async () => {
    const seenRequests: string[] = [];
    const hash1 = 'a'.repeat(40);
    const hash2 = 'b'.repeat(40);

    const { server, url } = await createMockIndexerServer((req, res) => {
      seenRequests.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');

      if (req.url === '/') {
        res.end(JSON.stringify({ indexer_names: ['torrent-dos-filmes', 'starck-filmes'] }));
        return;
      }

      if (req.url?.startsWith('/search')) {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        // Must only pass a single q param and limit=100
        expect(parsed.searchParams.getAll('q')).toHaveLength(1);
        expect(parsed.searchParams.get('limit')).toBe('100');

        const q = parsed.searchParams.get('q');
        if (q === 'Duna') {
          res.end(
            JSON.stringify({
              results: [
                {
                  title: 'Duna 2021 1080p',
                  info_hash: hash1,
                  magnet_link: `magnet:?xt=urn:btih:${hash1}`,
                },
              ],
            }),
          );
          return;
        }
        if (q === 'Dune') {
          res.end(
            JSON.stringify({
              results: [
                {
                  title: 'Dune 2021 4K',
                  info_hash: hash2,
                  magnet_link: `magnet:?xt=urn:btih:${hash2}`,
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ results: [] }));
        return;
      }

      if (req.url?.startsWith('/indexers/')) {
        const parsed = new URL(req.url, 'http://127.0.0.1');
        const q = parsed.searchParams.get('q') ?? '';
        const filterResults = parsed.searchParams.get('filter_results');
        if (/^tt\d+$/.test(q)) {
          expect(filterResults).toBeNull();
        } else {
          expect(filterResults).toBe('true');
        }
        res.end(JSON.stringify({ results: [] }));
        return;
      }

      res.statusCode = 404;
      res.end('{}');
    });

    try {
      const provider = new TorrentIndexerProvider('Brindex', url) as any;

      const merged = await provider.fetchBulkMeilisearchResults(['Duna', 'Dune']);
      expect(merged).toHaveLength(2);

      // Reset cached indexer names so GET / is exercised
      (TorrentIndexerProvider as any).indexerNamesCache = undefined;
      const names = await provider.fetchIndexerNames();
      expect(names).toEqual(['starck-filmes', 'torrent-dos-filmes']);
      expect(seenRequests).toContain('/');

      await provider.fetchSingleIndexerSearch('starck-filmes', 'Duna');
      await provider.fetchSingleIndexerSearch('torrent-dos-filmes', 'tt1160419');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
