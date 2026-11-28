const fs = require('fs');
const path = require('path');
const log = require('./logger');
const { float32ToBuffer, bufferToFloat32 } = require('./shoot-embeddings');

const MAX_EMBEDDING_ROWS = 50_000;

let DatabaseCtor = null;

function getDatabase() {
  if (DatabaseCtor === false) return null;
  if (DatabaseCtor) return DatabaseCtor;
  try {
    DatabaseCtor = require('better-sqlite3');
    return DatabaseCtor;
  } catch (err) {
    log.warn('[shoot-embedding-store] better-sqlite3 unavailable; embeddings will not persist:', err?.message || err);
    DatabaseCtor = false;
    return null;
  }
}

function normalizePathPrefix(dirPath) {
  const resolved = path.resolve(String(dirPath || '')).replace(/[/\\]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeStoredPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function createShootEmbeddingStore(dbPath) {
  let db = null;

  function ensureOpen() {
    if (db) return db;
    const Database = getDatabase();
    if (!Database || !dbPath) return null;
    try {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      db = new Database(dbPath);
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.exec(`
        CREATE TABLE IF NOT EXISTS photo_embeddings (
          video_id   TEXT NOT NULL,
          model_id   TEXT NOT NULL,
          file_path  TEXT NOT NULL DEFAULT '',
          file_size  INTEGER NOT NULL,
          file_mtime INTEGER NOT NULL,
          embedding  BLOB,
          color_hist BLOB NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (video_id, model_id)
        );
      `);
      const columns = db.prepare('PRAGMA table_info(photo_embeddings)').all();
      if (!columns.some((c) => c.name === 'file_path')) {
        db.exec("ALTER TABLE photo_embeddings ADD COLUMN file_path TEXT NOT NULL DEFAULT '';");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_photo_embeddings_path ON photo_embeddings(file_path);
        CREATE INDEX IF NOT EXISTS idx_photo_embeddings_updated ON photo_embeddings(updated_at);
      `);
      return db;
    } catch (err) {
      log.warn('[shoot-embedding-store] Failed to open embedding DB:', err?.message || err);
      db = null;
      return null;
    }
  }

  function enforceRowCap(conn) {
    try {
      const row = conn.prepare('SELECT COUNT(*) AS cnt FROM photo_embeddings').get();
      const total = row?.cnt ?? 0;
      if (total <= MAX_EMBEDDING_ROWS) return;
      const excess = total - MAX_EMBEDDING_ROWS;
      conn.prepare(`
        DELETE FROM photo_embeddings
        WHERE rowid IN (
          SELECT rowid FROM photo_embeddings
          ORDER BY updated_at ASC
          LIMIT ?
        )
      `).run(excess);
    } catch (err) {
      log.warn('[shoot-embedding-store] Failed to enforce LRU cap:', err?.message || err);
    }
  }

  return {
    /**
     * Load cached features for a list of photos.
     * Returns Map<videoId, { embedding: Float32Array | null, colorHist: Float32Array }>.
     */
    loadMany(modelId, photos) {
      const result = new Map();
      const conn = ensureOpen();
      if (!conn || !Array.isArray(photos) || photos.length === 0) return result;

      const stmt = conn.prepare(`
        SELECT video_id, file_size, file_mtime, embedding, color_hist
        FROM photo_embeddings
        WHERE video_id = ? AND model_id = ?
      `);

      for (const photo of photos) {
        const row = stmt.get(photo.id, modelId);
        if (!row) continue;
        if (row.file_size !== (photo.sizeBytes ?? 0) || row.file_mtime !== (photo.date ?? 0)) {
          continue;
        }
        const colorHist = bufferToFloat32(row.color_hist);
        if (!colorHist) continue;
        const embedding = row.embedding ? bufferToFloat32(row.embedding) : null;
        result.set(photo.id, { embedding, colorHist });
      }
      return result;
    },

    /**
     * Save newly extracted features in a single transaction and enforce LRU row cap.
     */
    saveMany(modelId, entries) {
      const conn = ensureOpen();
      if (!conn || !Array.isArray(entries) || entries.length === 0) return;

      const stmt = conn.prepare(`
        INSERT INTO photo_embeddings (video_id, model_id, file_path, file_size, file_mtime, embedding, color_hist, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(video_id, model_id) DO UPDATE SET
          file_path = excluded.file_path,
          file_size = excluded.file_size,
          file_mtime = excluded.file_mtime,
          embedding = excluded.embedding,
          color_hist = excluded.color_hist,
          updated_at = excluded.updated_at
      `);

      const now = Date.now();
      const tx = conn.transaction((rows) => {
        for (const item of rows) {
          if (!item.colorHist) continue;
          stmt.run(
            item.id,
            modelId,
            normalizeStoredPath(item.path),
            item.sizeBytes ?? 0,
            item.date ?? 0,
            float32ToBuffer(item.embedding),
            float32ToBuffer(item.colorHist),
            now,
          );
        }
      });
      tx(entries);
      enforceRowCap(conn);
    },

    deleteByVideoIds(videoIds) {
      const conn = ensureOpen();
      if (!conn || !Array.isArray(videoIds) || videoIds.length === 0) return 0;
      const stmt = conn.prepare('DELETE FROM photo_embeddings WHERE video_id = ?');
      let deleted = 0;
      const tx = conn.transaction((ids) => {
        for (const id of ids) {
          if (typeof id === 'string' && id) {
            deleted += stmt.run(id).changes;
          }
        }
      });
      tx(videoIds);
      return deleted;
    },

    deleteByFilePaths(filePaths) {
      const conn = ensureOpen();
      if (!conn || !Array.isArray(filePaths) || filePaths.length === 0) return 0;
      const stmt = conn.prepare('DELETE FROM photo_embeddings WHERE file_path = ?');
      let deleted = 0;
      const tx = conn.transaction((paths) => {
        for (const p of paths) {
          const norm = normalizeStoredPath(p);
          if (norm) deleted += stmt.run(norm).changes;
        }
      });
      tx(filePaths);
      return deleted;
    },

    deleteByFolder(dirPath) {
      const conn = ensureOpen();
      if (!conn || !dirPath) return 0;
      const prefix = normalizePathPrefix(dirPath);
      if (!prefix) return 0;
      const sep = path.sep;
      const info = conn.prepare(`
        DELETE FROM photo_embeddings
        WHERE file_path = ? OR file_path LIKE ?
      `).run(prefix, `${prefix}${sep}%`);
      return info.changes;
    },

    clearAll() {
      const conn = ensureOpen();
      if (!conn) return 0;
      const info = conn.prepare('DELETE FROM photo_embeddings').run();
      try {
        conn.pragma('wal_checkpoint(TRUNCATE)');
        conn.exec('VACUUM');
      } catch {
        // ignore vacuum/checkpoint errors
      }
      return info.changes;
    },

    getStats() {
      let count = 0;
      let sizeBytes = 0;
      if (dbPath) {
        for (const suffix of ['', '-wal', '-shm']) {
          try {
            const st = fs.statSync(dbPath + suffix);
            if (st.isFile()) sizeBytes += st.size;
          } catch {
            // file doesn't exist
          }
        }
      }
      if (dbPath && fs.existsSync(dbPath)) {
        const conn = ensureOpen();
        if (conn) {
          try {
            const row = conn.prepare('SELECT COUNT(*) AS cnt FROM photo_embeddings').get();
            count = row?.cnt ?? 0;
          } catch {
            count = 0;
          }
        }
      }
      return { count, sizeBytes };
    },

    close() {
      if (db) {
        try {
          db.close();
        } catch {
          // ignore
        }
        db = null;
      }
    },
  };
}

module.exports = {
  MAX_EMBEDDING_ROWS,
  createShootEmbeddingStore,
};
