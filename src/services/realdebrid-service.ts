/**
 * Real-Debrid Service
 *
 * Handles magnet → direct-link resolution via the Real-Debrid API.
 * Delegates media file selection and BR-optimised episode matching to file-selector.ts.
 */

import { request } from 'undici';
import { ConfigService } from './config-service.js';
import { selectBestMediaFile } from './file-selector.js';
import { BoundedTtlCache } from '../utils/ttl-cache.js';
import type {
  TorrentInfo,
  MagnetResponse,
  UnrestrictResponse,
} from '../models/realdebrid-model.js';
import type { StreamContext } from '../models/source-model.js';

type InstantAvailabilityRecord = Record<string, unknown>;

const API_BASE = 'https://api.real-debrid.com/rest/1.0';
const REQUEST_TIMEOUT_MS = 15_000;

export class RealDebridService {
  private static readonly INSTANT_AVAILABILITY_TTL_MS = 5 * 60 * 1000; // 5 minutes
  private static instantAvailabilityCache = new BoundedTtlCache<string, boolean>({
    maxEntries: 5_000,
    defaultTtlMs: RealDebridService.INSTANT_AVAILABILITY_TTL_MS,
  });

  constructor(private token: string) {}

  // ── Public API ──────────────────────────────────────────────────────────

  async addMagnet(magnet: string): Promise<MagnetResponse> {
    const response = await request(`${API_BASE}/torrents/addMagnet`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ magnet }).toString(),
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });

    if (response.statusCode >= 400) {
      const body = await response.body.text().catch(() => '');
      throw new Error(`Failed to add magnet: ${response.statusCode} ${body}`);
    }

    return (await response.body.json()) as MagnetResponse;
  }

  async selectFiles(torrentId: string, fileIds: string): Promise<void> {
    const response = await request(`${API_BASE}/torrents/selectFiles/${torrentId}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ files: fileIds }).toString(),
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });

    if (response.statusCode >= 400) {
      const body = await response.body.text().catch(() => '');
      throw new Error(`Failed to select files: ${response.statusCode} ${body}`);
    }

    await response.body.dump().catch(() => undefined);
  }

  async getTorrentInfo(torrentId: string): Promise<TorrentInfo> {
    const response = await request(`${API_BASE}/torrents/info/${torrentId}`, {
      headers: { Authorization: `Bearer ${this.token}` },
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });

    if (response.statusCode >= 400) {
      const body = await response.body.text().catch(() => '');
      throw new Error(`Failed to get torrent info: ${response.statusCode} ${body}`);
    }

    return (await response.body.json()) as TorrentInfo;
  }

  async unrestrictLink(link: string): Promise<UnrestrictResponse> {
    const response = await request(`${API_BASE}/unrestrict/link`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ link }).toString(),
      headersTimeout: REQUEST_TIMEOUT_MS,
      bodyTimeout: REQUEST_TIMEOUT_MS,
    });

    if (response.statusCode >= 400) {
      const body = await response.body.text().catch(() => '');
      throw new Error(`Failed to unrestrict link: ${response.statusCode} ${body}`);
    }

    return (await response.body.json()) as UnrestrictResponse;
  }

  // ── Instant Availability (cache check) ──────────────────────────────────

  static async fetchCachedInfoHashes(hashes: string[], token?: string): Promise<Set<string>> {
    const result = new Set<string>();
    if (!hashes || hashes.length === 0) {
      return result;
    }

    const normalizedHashes = hashes
      .map((hash) => hash?.toLowerCase())
      .filter((hash): hash is string => Boolean(hash));

    const now = Date.now();
    const hashesToFetch: string[] = [];

    for (const hash of normalizedHashes) {
      const cached = this.instantAvailabilityCache.get(hash, now);
      if (cached !== undefined) {
        if (cached) {
          result.add(hash);
        }
      } else if (token) {
        hashesToFetch.push(hash);
      }
    }

    if (!token || hashesToFetch.length === 0) {
      return result;
    }

    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    const chunkSize = 50;

    for (let i = 0; i < hashesToFetch.length; i += chunkSize) {
      const chunk = hashesToFetch.slice(i, i + chunkSize);
      const upperChunk = chunk.map((hash) => hash.toUpperCase());
      let chunkPayload = await this.fetchInstantAvailabilityPayload(
        `${API_BASE}/torrents/instantAvailability/${upperChunk.join('/')}`,
        headers,
      );

      if (!chunkPayload || this.isPayloadEmpty(chunkPayload)) {
        chunkPayload = await this.fetchInstantAvailabilityPayload(
          `${API_BASE}/torrents/instantAvailability/${upperChunk.join(',')}`,
          headers,
        );
      }

      if (chunkPayload && !this.isPayloadEmpty(chunkPayload)) {
        const chunkCached = new Set<string>();
        this.collectCachedHashesFromPayload(chunkPayload, chunkCached);
        for (const hash of chunkCached) {
          result.add(hash);
        }
        this.updateAvailabilityCache(chunk, chunkCached, now);
        continue;
      }

      await this.fetchPerHash(chunk, headers, result, now);
    }

    return result;
  }

  private static async fetchPerHash(
    hashes: string[],
    headers: Record<string, string>,
    cached: Set<string>,
    now: number,
  ): Promise<void> {
    for (const hash of hashes) {
      const payload = await this.fetchInstantAvailabilityPayload(
        `${API_BASE}/torrents/instantAvailability/${hash.toUpperCase()}`,
        headers,
      );

      const perHashCached = new Set<string>();
      if (payload && !this.isPayloadEmpty(payload)) {
        this.collectCachedHashesFromPayload(payload, perHashCached);
        for (const cachedHash of perHashCached) {
          cached.add(cachedHash);
        }
      }

      this.updateAvailabilityCache([hash], perHashCached, now);
    }
  }

  private static async fetchInstantAvailabilityPayload(
    endpoint: string,
    headers: Record<string, string>,
  ): Promise<InstantAvailabilityRecord | undefined> {
    try {
      const response = await request(endpoint, {
        headers,
        headersTimeout: REQUEST_TIMEOUT_MS,
        bodyTimeout: REQUEST_TIMEOUT_MS,
      });
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        return undefined;
      }
      const json = (await response.body.json()) as InstantAvailabilityRecord;
      return json;
    } catch {
      return undefined;
    }
  }

  private static collectCachedHashesFromPayload(
    payload: InstantAvailabilityRecord,
    cached: Set<string>,
  ): void {
    for (const [key, value] of Object.entries(payload)) {
      try {
        if (this.isInstantAvailabilityCached(value)) {
          cached.add(key.toLowerCase());
        }
      } catch {
        // ignore malformed entries
      }
    }
  }

  private static isPayloadEmpty(payload: InstantAvailabilityRecord): boolean {
    return !payload || Object.keys(payload).length === 0;
  }

  private static isInstantAvailabilityCached(value: unknown): boolean {
    if (!value || typeof value !== 'object') {
      return false;
    }

    const record = value as Record<string, unknown>;
    const keys = ['rd', 'rdp'];

    for (const key of keys) {
      if (this.hasCachedNested(record[key])) {
        return true;
      }
    }

    return false;
  }

  private static hasCachedNested(value: unknown): boolean {
    if (!value) {
      return false;
    }

    if (Array.isArray(value)) {
      return value.length > 0;
    }

    if (typeof value === 'object') {
      return Object.values(value as Record<string, unknown>).some((entry) =>
        this.hasCachedNested(entry),
      );
    }

    return false;
  }

  private static updateAvailabilityCache(
    hashes: string[],
    cachedHashes: Set<string>,
    now: number,
  ): void {
    for (const hash of hashes) {
      const normalized = hash.toLowerCase();
      this.instantAvailabilityCache.set(
        normalized,
        cachedHashes.has(normalized),
        this.INSTANT_AVAILABILITY_TTL_MS,
        now,
      );
    }
  }

  // ── Magnet → Direct URL ─────────────────────────────────────────────────

  async processMagnetToDirectUrl(magnet: string, context?: StreamContext): Promise<string> {
    const { id: torrentId } = await this.addMagnet(magnet);
    const torrentInfo = await this.getTorrentInfo(torrentId);

    if (!torrentInfo.files || torrentInfo.files.length === 0) {
      throw new Error(`No files found in torrent: ${torrentId}`);
    }

    const selectedFile = selectBestMediaFile(
      torrentInfo.files,
      (file) => ({ path: file.path, bytes: file.bytes }),
      context,
    );
    if (!selectedFile) {
      throw new Error('No playable files found in torrent');
    }

    console.debug(
      `[RD] selected file id=${selectedFile.id} path=${selectedFile.path} bytes=${selectedFile.bytes}`,
    );

    await this.selectFiles(torrentId, String(selectedFile.id));

    const currentInfo = await this.getTorrentInfo(torrentId);
    if (currentInfo.status === 'downloaded') {
      return await this.getDirectDownloadUrl(torrentId, currentInfo);
    }

    await new Promise((resolve) => setTimeout(resolve, 5000));

    const retryInfo = await this.getTorrentInfo(torrentId);
    if (retryInfo.status === 'downloaded') {
      return await this.getDirectDownloadUrl(torrentId, retryInfo);
    }

    return this.createPlaceholderUrl();
  }

  private async getDirectDownloadUrl(torrentId: string, knownInfo?: TorrentInfo): Promise<string> {
    const finalInfo = knownInfo?.links?.length ? knownInfo : await this.getTorrentInfo(torrentId);

    if (!finalInfo.links || finalInfo.links.length === 0) {
      throw new Error(`No download links available for torrent: ${torrentId}`);
    }

    const downloadLink = finalInfo.links[0];
    if (!downloadLink) {
      throw new Error(`Download link is undefined for torrent: ${torrentId}`);
    }

    const { download } = await this.unrestrictLink(downloadLink);
    return download;
  }

  private createPlaceholderUrl(): string {
    const config = ConfigService.loadConfig();
    return `${config.baseUrl}/placeholder/downloading.mp4`;
  }
}
