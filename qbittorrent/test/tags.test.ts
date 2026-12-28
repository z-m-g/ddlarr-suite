import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const { dataPath } = vi.hoisted(() => {
  const dataPath = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ddl-qb-tags-'));
  process.env.DATA_PATH = dataPath;
  return { dataPath };
});

import { closeDatabase } from '../src/db/schema.js';
import * as repository from '../src/db/repository.js';
import { downloadManager } from '../src/services/download-manager.js';

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // Database created before the tags column existed
  const old = new Database(path.join(dataPath, 'qbittorrent.db'));
  old.exec(`CREATE TABLE downloads (hash TEXT PRIMARY KEY, name TEXT NOT NULL, original_link TEXT NOT NULL,
    debrided_link TEXT, save_path TEXT NOT NULL, total_size INTEGER DEFAULT 0, downloaded_size INTEGER DEFAULT 0,
    download_speed INTEGER DEFAULT 0, state TEXT DEFAULT 'queued', status_message TEXT, error_message TEXT,
    added_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER, category TEXT, priority INTEGER DEFAULT 0)`);
  old.exec(`INSERT INTO downloads (hash, name, original_link, save_path, state, added_at, category, priority)
    VALUES ('OLD', 'old', 'x', '/downloads', 'completed', 1, 'radarr', 3)`);
  old.close();
});

afterAll(() => {
  closeDatabase();
  fs.rmSync(dataPath, { recursive: true, force: true });
});

it('migrates existing downloads and persists tag changes', () => {
  expect(repository.getDownloadByHash('OLD')).toMatchObject({ category: 'radarr', tags: [], priority: 3 });
  downloadManager.addTags(['OLD', 'MISSING'], ['a', 'b']);
  downloadManager.addTags(['OLD'], ['b', 'c']);
  expect(repository.getDownloadByHash('OLD')!.tags).toEqual(['a', 'b', 'c']);
  downloadManager.removeTags(['OLD'], ['b']);
  expect(repository.getDownloadByHash('OLD')!.tags).toEqual(['a', 'c']);
  downloadManager.removeTags(['OLD'], []);
  expect(repository.getDownloadByHash('OLD')!.tags).toEqual([]);
});

it('stores the tags of a new download', () => {
  repository.createDownload({ ...repository.getDownloadByHash('OLD')!, hash: 'NEW', tags: ['romarr-1', 'x'], priority: 2 });
  expect(repository.getDownloadByHash('NEW')).toMatchObject({ category: 'radarr', tags: ['romarr-1', 'x'], priority: 2 });
});
