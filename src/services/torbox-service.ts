/**
 * TorBox Service built on top of TorboxClient.
 * Handles both torrents (magnet) and WebDL (HTTP) flows.
 * Delegates media file selection and BR-optimised episode matching to file-selector.ts.
 */

import { ConfigService } from './config-service.js';
import { selectBestMediaFile } from './file-selector.js';
import { BoundedTtlCache } from '../utils/ttl-cache.js';
import type { StreamContext } from '../models/source-model.js';
import {
  TorboxClient,
  type TorboxFile,
  type TorboxTorrent,
  type TorboxWebDl,
} from './torbox-client.js';

export interface TorboxDirectResult {
  url: string;
  ready: boolean;
  fileName?: string;
  size?: number;
}

export class TorboxService {
  private static readonly INSTANT_AVAILABILITY_TTL_MS = 5 * 60 * 1000; // 5 min
  private static availabilityCache = new BoundedTtlCache<string, boolean>({
    maxEntries: 5_000,
    defaultTtlMs: TorboxService.INSTANT_AVAILABILITY_TTL_MS,
  });

  private client: TorboxClient;

  constructor(token: string) {
    this.client = new TorboxClient({ token });
  }

  // ---------- Instant availability ----------
  static async fetchCachedInfoHashes(hashes: string[], token?: string): Promise<Set<string>> {
    const result = new Set<string>();
    if (!token || hashes.length === 0) {
      return result;
    }

    const normalized = hashes.map((h) => h?.toLowerCase()).filter((h): h is string => Boolean(h));

    const now = Date.now();
    const toFetch: string[] = [];
    for (const h of normalized) {
      const cached = this.availabilityCache.get(h, now);
      if (cached !== undefined) {
        if (cached) result.add(h);
        continue;
      }
      toFetch.push(h);
    }

    if (toFetch.length === 0) return result;

    const client = new TorboxClient({ token });
    try {
      const payload = await client.checkTorrentsCached(toFetch, true);
      const cachedSet = new Set<string>();
      for (const item of payload) {
        const h = (item.hash ?? '').toLowerCase();
        const hasFiles = !!item.files && item.files.length > 0;
        const flaggedCached = (item as Record<string, unknown>).cached === true;
        if (h && (hasFiles || flaggedCached)) {
          cachedSet.add(h);
        }
      }
      this.updateAvailabilityCache(toFetch, cachedSet, now);
      cachedSet.forEach((h) => result.add(h));
    } catch {
      // ignore failures, return what we have
    }

    return result;
  }

  private static updateAvailabilityCache(hashes: string[], cached: Set<string>, now: number): void {
    for (const h of hashes) {
      this.availabilityCache.set(
        h,
        cached.has(h.toLowerCase()),
        this.INSTANT_AVAILABILITY_TTL_MS,
        now,
      );
    }
  }

  // ---------- Magnet flow ----------
  async processMagnetToDirectUrl(
    magnet: string,
    context?: StreamContext,
  ): Promise<TorboxDirectResult> {
    try {
      const { torrent_id } = await this.client.createTorrent(magnet);

      const attempt = async () => {
        const info = await this.client.getTorrent(torrent_id);
        console.debug('[TorBox] torrent state', {
          id: torrent_id,
          state: info.download_state,
          present: info.download_present,
          finished: info.download_finished,
          files: info.files?.length,
          progress: info.progress,
        });
        const ready = this.isReady(info);
        const file = this.selectBestFile(info.files || [], context);
        const fileId = file?.id;

        console.debug('[TorBox] selected file', {
          fileId,
          name: file?.name || file?.short_name,
          size: file?.size,
        });

        const tryLinks = async (): Promise<string | undefined> => {
          // 1) with fileId (supports fileId === 0)
          if (fileId !== undefined) {
            const link = await this.safeCall(() =>
              this.client.requestDownloadLink({ torrentId: torrent_id, fileId }),
            );
            if (link) return link;
          }
          // 2) without fileId
          const linkNoId = await this.safeCall(() =>
            this.client.requestDownloadLink({ torrentId: torrent_id }),
          );
          if (linkNoId) return linkNoId;
          // 3) iterate other files by size desc
          const filesBySize = [...(info.files || [])]
            .filter((f) => f && f.id !== undefined)
            .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
          for (const f of filesBySize) {
            const link = await this.safeCall(() =>
              this.client.requestDownloadLink({ torrentId: torrent_id, fileId: f.id }),
            );
            if (link) return link;
          }
          return undefined;
        };

        const link = await tryLinks();
        if (link) {
          const chosen = file ?? info.files?.[0];
          const effectiveReady = ready && !this.isWaitingLikeLink(link);
          console.debug('[TorBox] link acquired', {
            torrentId: torrent_id,
            fileId: chosen?.id,
            name: chosen?.name || chosen?.short_name,
            size: chosen?.size,
            ready,
            effectiveReady,
            waitingLike: !effectiveReady,
          });
          return { url: link, ready: effectiveReady, fileName: chosen?.name, size: chosen?.size };
        }

        if (ready) {
          console.debug('[TorBox] ready but no link from requestdl or wait link');
        }
        return undefined;
      };

      const attemptDelays = [0, 1000, 2500];
      for (const delay of attemptDelays) {
        if (delay > 0) await this.sleep(delay);
        const res = await attempt();
        if (res) return res;
      }

      console.debug('[TorBox] no link after attempts, returning configured wait video fallback');
      return this.placeholderResult();
    } catch (err) {
      console.debug('[TorBox] error in processMagnetToDirectUrl', err);
      return this.placeholderResult();
    }
  }

  // ---------- WebDL flow ----------
  async processWebDlToDirectUrl(url: string, context?: StreamContext): Promise<TorboxDirectResult> {
    try {
      const name = context?.title || context?.episodeTitle;
      const { webdownload_id } = await this.client.createWebDl(url, name);
      const attempt = async () => {
        const web = await this.client.getWebDl(webdownload_id);
        const file = this.selectBestFile(web.files || [], context);
        const ready = this.isReady(web);
        if (file?.id !== undefined) {
          const link = await this.safeCall(() =>
            this.client.requestWebDlLink({ webId: webdownload_id, fileId: file.id }),
          );
          if (link) {
            const effectiveReady = ready && !this.isWaitingLikeLink(link);
            return { url: link, ready: effectiveReady, fileName: file.name, size: file.size };
          }
        }

        if (file?.id === undefined) {
          const linkNoFile = await this.safeCall(() =>
            this.client.requestWebDlLink({ webId: webdownload_id }),
          );
          if (linkNoFile) {
            const effectiveReady = ready && !this.isWaitingLikeLink(linkNoFile);
            return { url: linkNoFile, ready: effectiveReady };
          }
        }
        return undefined;
      };

      const immediate = await attempt();
      if (immediate) return immediate;

      await this.sleep(2000);
      const retry = await attempt();
      if (retry) return retry;

      await this.sleep(3000);
      const retry2 = await attempt();
      if (retry2) return retry2;

      return this.placeholderResult();
    } catch {
      return this.placeholderResult();
    }
  }

  // ---------- Helpers ----------
  private async safeCall(fn: () => Promise<string>): Promise<string | undefined> {
    try {
      const link = await fn();
      if (typeof link === 'string' && link.startsWith('http')) {
        return link;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  private isReady(info: TorboxTorrent | TorboxWebDl): boolean {
    const state = (info.download_state || '').toLowerCase();
    return (
      info.download_present === true ||
      info.download_finished === true ||
      state === 'cached' ||
      state === 'completed' ||
      (info.files && info.files.length > 0) ||
      ((info as unknown as Record<string, unknown>).availability as number) > 0 ||
      (info.progress ?? 0) >= 100
    );
  }

  private isWaitingLikeLink(url: string): boolean {
    const normalized = url.toLowerCase();
    return /downloading\.mp4|wait|waiting|processing|placeholder/.test(normalized);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private selectBestFile(files: TorboxFile[], context?: StreamContext): TorboxFile | undefined {
    return selectBestMediaFile(
      files,
      (file) => ({
        path: file.name || file.short_name || file.path || '',
        bytes: file.size ?? 0,
      }),
      context,
    );
  }

  private placeholderResult(): TorboxDirectResult {
    const config = ConfigService.loadConfig();
    const waitUrl = config.waitVideoUrl;
    if (!waitUrl) {
      throw new Error('TORBOX_WAIT_VIDEO_URL is required for TorBox placeholder');
    }
    console.debug('[TorBox] returning wait video', waitUrl);
    return { url: waitUrl, ready: false };
  }
}
