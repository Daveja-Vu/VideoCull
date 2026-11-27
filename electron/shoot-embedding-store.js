const fs = require('fs');
const path = require('path');
const log = require('./logger');
const { float32ToBuffer, bufferToFloat32 } = require('./shoot-embeddings');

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
          file_size  INTEGER NOT NULL,
          file_mtime INTEGER NOT NULL,
          embedding  BLOB,
          color_hist BLOB NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (video_id, model_id)
        );
      `);
      return db;
    } catch (err) {
      log.warn('[shoot-embedding-store] Failed to open embedding DB:', err?.message || err);
      db = null;
      return null;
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
     * Save newly extracted features in a single transaction.
     */
    saveMany(modelId, entries) {
      const conn = ensureOpen();
      if (!conn || !Array.isArray(entries) || entries.length === 0) return;

      const stmt = conn.prepare(`
        INSERT INTO photo_embeddings (video_id, model_id, file_size, file_mtime, embedding, color_hist, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(video_id, model_id) DO UPDATE SET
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
            item.sizeBytes ?? 0,
            item.date ?? 0,
            float32ToBuffer(item.embedding),
            float32ToBuffer(item.colorHist),
            now,
          );
        }
      });
      tx(entries);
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
  createShootEmbeddingStore,
};
