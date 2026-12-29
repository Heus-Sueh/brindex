import { describe, expect, it } from 'vite-plus/test';
import { isJunkFile, isVideoFile, selectBestMediaFile } from '../../src/services/file-selector.js';

const MB = 1024 * 1024;

describe('file-selector', () => {
  it('distinguishes real videos from samples, ads, and small files', () => {
    expect(isVideoFile('Movie.2024.1080p.mkv')).toBe(true);
    expect(isVideoFile('readme.txt')).toBe(false);

    expect(isJunkFile('Movie.2024.sample.mkv', 50 * MB)).toBe(true);
    expect(isJunkFile('1xbet_promo.mp4', 20 * MB)).toBe(true);
    expect(isJunkFile('tiny.mp4', 2 * MB)).toBe(true);
    expect(isJunkFile('subtitles.srt', 10 * MB)).toBe(true);
    expect(isJunkFile('Movie.2024.1080p.DUAL.mkv', 1500 * MB)).toBe(false);
  });

  it('selects standard SxxExx episode from season pack', () => {
    const files = [
      { id: 0, path: 'The.Boys.S04/The.Boys.S04E01.1080p.DUAL.mkv', bytes: 2000 * MB },
      { id: 1, path: 'The.Boys.S04/The.Boys.S04E02.1080p.DUAL.mkv', bytes: 2100 * MB },
      { id: 2, path: 'The.Boys.S04/The.Boys.S04E03.1080p.DUAL.mkv', bytes: 2200 * MB },
      { id: 3, path: 'The.Boys.S04/Sample.S04E02.mkv', bytes: 30 * MB },
    ];

    const picked = selectBestMediaFile(files, (f) => ({ path: f.path, bytes: f.bytes }), {
      type: 'series',
      title: 'The Boys',
      season: 4,
      episode: 2,
    });

    expect(picked?.id).toBe(1);
  });

  it('supports id === 0, multiplication sign (3×02), bare numbers, and PT-BR labels', () => {
    const crossFiles = [
      { id: 0, path: 'Walking Dead/3×02 - Sick.mp4', bytes: 800 * MB },
      { id: 1, path: 'Walking Dead/3×03 - Walk With Me.mp4', bytes: 900 * MB },
    ];
    const pickedCross = selectBestMediaFile(crossFiles, (f) => ({ path: f.path, bytes: f.bytes }), {
      type: 'series',
      title: 'Walking Dead',
      season: 3,
      episode: 2,
    });
    expect(pickedCross?.id).toBe(0);

    const ptFiles = [
      { id: 0, path: 'Serie/Episódio 01 - Piloto.mkv', bytes: 700 * MB },
      { id: 1, path: 'Serie/Episódio 02 - Continuação.mkv', bytes: 720 * MB },
    ];
    const pickedPt = selectBestMediaFile(ptFiles, (f) => ({ path: f.path, bytes: f.bytes }), {
      type: 'series',
      season: 1,
      episode: 2,
    });
    expect(pickedPt?.id).toBe(1);

    const bareFiles = [
      { id: 0, path: '1 - First.mp4', bytes: 500 * MB },
      { id: 1, path: '2 - Sick.mp4', bytes: 510 * MB },
    ];
    const pickedBare = selectBestMediaFile(bareFiles, (f) => ({ path: f.path, bytes: f.bytes }), {
      type: 'series',
      season: 3,
      episode: 2,
      episodeTitle: 'Sick',
    });
    expect(pickedBare?.id).toBe(1);
  });

  it('for movies penalizes episodic files and picks largest clean video', () => {
    const files = [
      { id: 0, path: 'Duna.2024.1080p.DUAL.mkv', bytes: 4200 * MB },
      { id: 1, path: 'Duna.2024.Trailer.mkv', bytes: 120 * MB },
      { id: 2, path: 'Duna.S01E01.1080p.mkv', bytes: 5000 * MB },
    ];

    const picked = selectBestMediaFile(files, (f) => ({ path: f.path, bytes: f.bytes }), {
      type: 'movie',
      title: 'Duna',
      year: 2024,
    });

    expect(picked?.id).toBe(0);
  });
});
