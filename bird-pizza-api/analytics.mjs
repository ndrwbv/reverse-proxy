const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;
const PURCHASE_KINDS = new Set(['car', 'upgrade', 'paint', 'repair']);

export function createAnalytics (db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS vk_play (
      play TEXT PRIMARY KEY,
      player TEXT NOT NULL,
      started INTEGER NOT NULL,
      active_ms INTEGER NOT NULL,
      shifts_started INTEGER NOT NULL,
      deliveries INTEGER NOT NULL,
      shifts_ended INTEGER NOT NULL,
      shifts_full INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS vk_play_started ON vk_play(started);
    CREATE INDEX IF NOT EXISTS vk_play_player ON vk_play(player);
    CREATE TABLE IF NOT EXISTS vk_purchase (
      play TEXT NOT NULL,
      seq INTEGER NOT NULL,
      player TEXT NOT NULL,
      happened INTEGER NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (play, seq)
    );
    CREATE INDEX IF NOT EXISTS vk_purchase_happened ON vk_purchase(happened);
    CREATE INDEX IF NOT EXISTS vk_purchase_player ON vk_purchase(player);
  `);
  const save = db.prepare(`
    INSERT INTO vk_play VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(play) DO UPDATE SET
      active_ms = MAX(active_ms, excluded.active_ms),
      shifts_started = MAX(shifts_started, excluded.shifts_started),
      deliveries = MAX(deliveries, excluded.deliveries),
      shifts_ended = MAX(shifts_ended, excluded.shifts_ended),
      shifts_full = MAX(shifts_full, excluded.shifts_full)
  `);
  const savePurchase = db.prepare(`
    INSERT INTO vk_purchase (play, seq, player, happened, kind) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(play, seq) DO NOTHING
  `);
  const removePlay = db.prepare('DELETE FROM vk_play WHERE player = ?');
  const removePurchases = db.prepare('DELETE FROM vk_purchase WHERE player = ?');
  const expirePlay = db.prepare('DELETE FROM vk_play WHERE started < ?');
  const expirePurchases = db.prepare('DELETE FROM vk_purchase WHERE happened < ?');
  return {
    record (session, snapshot) {
      const { activeMs, started, deliveries, ended, full, purchases = [] } = snapshot || {};
      const now = Date.now();
      if (!Number.isSafeInteger(activeMs) || activeMs < 0 || activeMs > now - session.started + 1000 ||
          ![started, deliveries, ended, full].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000) ||
          full > ended || ended > started || !Array.isArray(purchases) || purchases.length > 64 ||
          (purchases.length > 0 && !session.purchaseAnalytics) || purchases.some(purchase =>
            !purchase || !Number.isSafeInteger(purchase.seq) || purchase.seq < 1 ||
            !Number.isSafeInteger(purchase.at) || purchase.at < 0 || !PURCHASE_KINDS.has(purchase.kind))) return false;
      db.exec('BEGIN');
      try {
        save.run(session.play, session.player, session.started, activeMs, started, deliveries, ended, full);
        for (const { seq, at, kind } of purchases) {
          const happened = Math.max(session.started, Math.min(now, at));
          savePurchase.run(session.play, seq, session.player, happened, kind);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return true;
    },
    remove (player) {
      removePlay.run(player);
      removePurchases.run(player);
    },
    prune () {
      const cutoff = Date.now() - RETENTION_DAYS * DAY_MS;
      expirePlay.run(cutoff);
      expirePurchases.run(cutoff);
    },
  };
}
