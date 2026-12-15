const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;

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
  const remove = db.prepare('DELETE FROM vk_play WHERE player = ?');
  const expire = db.prepare('DELETE FROM vk_play WHERE started < ?');
  return {
    record (session, snapshot) {
      const { activeMs, started, deliveries, ended, full } = snapshot || {};
      if (!Number.isSafeInteger(activeMs) || activeMs < 0 || activeMs > Date.now() - session.started + 1000 ||
          ![started, deliveries, ended, full].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 100_000) ||
          full > ended || ended > started) return false;
      save.run(session.play, session.player, session.started, activeMs, started, deliveries, ended, full);
      return true;
    },
    remove: player => remove.run(player),
    prune: () => expire.run(Date.now() - RETENTION_DAYS * DAY_MS),
  };
}
