import { describe, expect, it } from 'vite-plus/test';
import { StreamService } from '../../src/services/stream-service.js';

describe('StreamService', () => {
  it('encodes and decodes StreamContext safely', () => {
    const ctx = {
      type: 'series',
      title: 'The Boys',
      season: 4,
      episode: 1,
      year: 2024,
      episodeTitle: 'Department of Dirty Tricks',
    };

    const encoded = StreamService.encodeStreamContext(ctx);
    expect(encoded).toBeTruthy();
    expect(encoded).not.toMatch(/[+/=]/);
    expect(StreamService.decodeStreamContext(encoded)).toEqual(ctx);
    expect(StreamService.decodeStreamContext(undefined)).toBeUndefined();
    expect(StreamService.decodeStreamContext('not-valid-json-%%%')).toBeUndefined();
  });

  it('resolves providers and tokens from query, headers, routeParams, and env', () => {
    const rdToken = 'RD_TOKEN_123456789012345678901';
    const tbToken = 'TB_TOKEN_12345678';

    const fromQueryTorbox = StreamService.resolveDebridSelection({
      query: { debridProvider: 'torbox', torboxToken: tbToken },
      headers: {},
    });
    expect(fromQueryTorbox.provider).toBe('torbox');
    expect(fromQueryTorbox.token).toBe(tbToken);

    const fromAliasRd = StreamService.resolveDebridSelection({
      query: { provider: 'rd' },
      headers: { 'x-rd-token': rdToken },
    });
    expect(fromAliasRd.provider).toBe('realdebrid');
    expect(fromAliasRd.token).toBe(rdToken);

    const fromEnvFallback = StreamService.resolveDebridSelection({
      query: {},
      headers: {},
      env: { torboxToken: tbToken },
    });
    expect(fromEnvFallback.provider).toBe('torbox');
    expect(fromEnvFallback.token).toBe(tbToken);

    const shortTokens = StreamService.resolveDebridSelection({
      query: { token: 'short' },
      headers: {},
    });
    expect(shortTokens.token).toBeUndefined();
  });

  it('formats TorBox, Real-Debrid, and Direct P2P streams cleanly', () => {
    const baseStream = {
      title: 'Oppenheimer.2023.1080p.BluRay.DUAL.5.1.x264.mkv',
      fileName: 'Oppenheimer.2023.1080p.BluRay.DUAL.5.1.x264.mkv',
      source: 'Comando',
      indexer: 'comando_torrents',
      quality: '1080p',
      size: 4_500_000_000,
      seeders: 42,
      infoHash: 'a'.repeat(40),
      languages: ['Portuguese', 'English'],
      cached: true,
    };

    const tbMeta = StreamService.createStreamMetadata(
      baseStream,
      'https://example.com/torbox/tok/resolve?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3Aaaa',
      { debridProvider: 'torbox', torboxReady: true, forceNotWebReady: false },
    );
    expect(tbMeta.name).toMatch(/^\[TB\+\] 🇧🇷 🇺🇸 Comando 1080p$/);
    expect(tbMeta.behaviorHints?.torboxReady).toBe(true);
    expect(tbMeta.behaviorHints?.notWebReady).toBeUndefined();
    expect(tbMeta.behaviorHints?.bingeGroup).toBe(`comando|torbox|${'a'.repeat(40)}`);
    expect(tbMeta.infoHash).toBeUndefined();

    const rdMeta = StreamService.createStreamMetadata(
      baseStream,
      'https://example.com/realdebrid/tok/resolve?magnet=magnet%3A%3Fxt%3Durn%3Abtih%3Aaaa',
      { debridProvider: 'realdebrid', realDebridReady: false, forceNotWebReady: true },
    );
    expect(rdMeta.name).toMatch(/^\[RD\] Brindex 🇧🇷 🇺🇸\n1080p$/);
    expect(rdMeta.behaviorHints?.realDebridReady).toBe(false);
    expect(rdMeta.behaviorHints?.notWebReady).toBe(true);

    const p2pMeta = StreamService.createStreamMetadata(
      baseStream,
      `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
      { isDirectP2P: true, forceNotWebReady: true },
    );
    expect(p2pMeta.name).toMatch(/^\[P2P\] Brindex 🇧🇷 🇺🇸\n1080p$/);
    expect(p2pMeta.infoHash).toBe('a'.repeat(40));
    expect(p2pMeta.behaviorHints?.realDebridReady).toBeUndefined();
    expect(p2pMeta.behaviorHints?.torboxReady).toBeUndefined();
    expect(p2pMeta.behaviorHints?.notWebReady).toBe(true);
  });

  it('detects Dual Audio Portuguese + English from text', () => {
    const stream = {
      title: 'Duna Parte Dois 2024 Dual Audio Dublado 1080p',
      source: 'BluDV',
      quality: '1080p',
    };

    const meta = StreamService.createStreamMetadata(stream, 'https://example.com/stream', {
      debridProvider: 'realdebrid',
      realDebridReady: true,
      forceNotWebReady: false,
    });

    expect(meta.languages).toEqual(['Portuguese', 'English']);
    expect(meta.name).toContain('🇧🇷');
    expect(meta.name).toContain('🇺🇸');
  });
});
