import { describe, expect, it } from 'vite-plus/test';
import { ConfigService } from '../../src/services/config-service.js';
import { ConfigController } from '../../src/controllers/config-controller.js';
import { setupRoutes } from '../../src/routes/routes.js';

describe('ConfigService, ConfigController, and HTTP routes', () => {
  it('normalizes BASE_URL and applies sensible defaults', () => {
    const prevBase = process.env.BASE_URL;
    const prevLimit = process.env.TORBOX_STREAM_LIMIT;
    try {
      process.env.BASE_URL = 'example.com/brindex///';
      process.env.TORBOX_STREAM_LIMIT = '20';

      const cfg = ConfigService.loadConfig();
      expect(cfg.baseUrl).toBe('https://example.com/brindex');
      expect(cfg.waitVideoUrl).toBe('https://example.com/brindex/placeholder/downloading.mp4');
      expect(cfg.torboxStreamLimit).toBe(20);
    } finally {
      if (prevBase === undefined) delete process.env.BASE_URL;
      else process.env.BASE_URL = prevBase;
      if (prevLimit === undefined) delete process.env.TORBOX_STREAM_LIMIT;
      else process.env.TORBOX_STREAM_LIMIT = prevLimit;
    }
  });

  it('escapes HTML attributes in generateConfigHTML to prevent XSS', () => {
    const controller = new ConfigController();
    const payload = '"><script>alert(1)</script>';
    const html = controller.generateConfigHTML(
      {
        debridProvider: 'torbox',
        torboxToken: payload,
        realdebridToken: payload,
      },
      true,
    );

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('>Salvar</button>');
  });

  it('handles health, manifest configuration state, and resolve validation', async () => {
    const app = setupRoutes();
    await app.ready();

    try {
      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
      const healthJson = healthRes.json();
      expect(healthJson.status).toBe('ok');
      expect(typeof healthJson.timestamp).toBe('number');

      const unconfManifest = await app.inject({ method: 'GET', url: '/manifest.json' });
      expect(unconfManifest.statusCode).toBe(200);
      expect(unconfManifest.json().behaviorHints.configurationRequired).toBe(true);

      const confManifest = await app.inject({
        method: 'GET',
        url: '/torbox/valid_torbox_token_12345/manifest.json',
      });
      expect(confManifest.statusCode).toBe(200);
      expect(confManifest.json().behaviorHints.configurationRequired).toBe(false);

      const p2pManifest = await app.inject({
        method: 'GET',
        url: '/p2p/manifest.json',
      });
      expect(p2pManifest.statusCode).toBe(200);
      expect(p2pManifest.json().name).toBe('Brindex (P2P)');
      expect(p2pManifest.json().behaviorHints.p2p).toBe(true);
      expect(p2pManifest.json().behaviorHints.configurationRequired).toBe(false);

      const headRes = await app.inject({
        method: 'HEAD',
        url: '/torbox/valid_torbox_token_12345/resolve',
      });
      expect(headRes.statusCode).toBe(204);
      expect(headRes.headers['x-brindex-probe']).toBe('ok');

      const noTokenRes = await app.inject({ method: 'GET', url: '/resolve' });
      expect(noTokenRes.statusCode).toBe(400);

      const noMagnetRes = await app.inject({
        method: 'GET',
        url: '/torbox/valid_torbox_token_12345/resolve',
      });
      expect(noMagnetRes.statusCode).toBe(400);

      const noWebDlUrlRes = await app.inject({
        method: 'GET',
        url: '/torbox/valid_torbox_token_12345/resolve?linkType=webdl',
      });
      expect(noWebDlUrlRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
