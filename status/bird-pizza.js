'use strict';

const DAY_MS = 86_400_000;
const integer = new Intl.NumberFormat('ru-RU');
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

function period (db, after) {
  const activity = db.prepare(`
    WITH players AS (
      SELECT player, COUNT(*) AS launches, SUM(shifts_started) AS started, SUM(deliveries) AS delivered,
             SUM(shifts_ended) AS ended, SUM(shifts_full) AS completed
      FROM vk_play WHERE vk_play.started >= ? GROUP BY player
    )
    SELECT COUNT(*) AS players, SUM(launches) AS launches,
           SUM(started > 0) AS started, SUM(delivered > 0) AS delivered, SUM(ended > 0) AS ended,
           SUM(completed > 0) AS completed, SUM(started >= 2) AS returned, SUM(started >= 5) AS five
    FROM players
  `).get(after);
  const time = db.prepare(`
    WITH ranked AS (
      SELECT active_ms, ROW_NUMBER() OVER (ORDER BY active_ms) AS pos, COUNT(*) OVER () AS n
      FROM vk_play WHERE started >= ? AND active_ms > 0
    )
    SELECT COUNT(*) AS measured, AVG(active_ms) AS average, SUM(active_ms) AS total,
           AVG(CASE WHEN pos IN ((n + 1) / 2, (n + 2) / 2) THEN active_ms END) AS median
    FROM ranked
  `).get(after);
  return { ...activity, ...time };
}

function career (db) {
  return db.prepare(`
    WITH saves AS (
      SELECT CAST(json_extract(snapshot, '$."dlv-shifts"') AS INTEGER) AS shifts,
             CAST(json_extract(snapshot, '$."dlv-delivered"') AS INTEGER) AS deliveries
      FROM progress WHERE EXISTS (SELECT 1 FROM vk_play WHERE player = progress.player)
    )
    SELECT COUNT(*) AS players, SUM(deliveries >= 1) AS delivered,
           SUM(shifts >= 1) AS one, SUM(shifts >= 3) AS three, SUM(shifts >= 5) AS five,
           SUM(shifts >= 10) AS ten, MAX(shifts) AS max_shifts, MAX(deliveries) AS max_deliveries
    FROM saves
  `).get();
}

function count (value) { return integer.format(value ?? 0); }
function timeLabel (ms) {
  if (ms == null) return '—';
  if (ms < 60_000) return `${count(Math.round(ms / 1000))} с`;
  if (ms < 3_600_000) return `${decimal.format(ms / 60_000)} мин`;
  return `${decimal.format(ms / 3_600_000)} ч`;
}

const steps = [
  ['started', 'Начали смену'], ['delivered', 'Доставили заказ'], ['ended', 'Увидели итоги смены'],
  ['completed', 'Доработали смену до конца по времени'], ['returned', 'Начали две смены'], ['five', 'Начали пять смен'],
];

function row (label, values) {
  return `<tr><th scope="row">${label}</th>${values.map(value => `<td>${value}</td>`).join('')}</tr>`;
}

function renderBirdPizza () {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/bird-pizza/progress.db', { readOnly: true });
  let windows, progress;
  try {
    db.exec('BEGIN');
    const now = Date.now();
    windows = [7, 30].map(days => period(db, now - days * DAY_MS));
    progress = career(db);
  } finally { db.close(); }
  const compare = (label, fn) => row(label, windows.map(fn));
  const share = (window, key) => window.players ? `${count(window[key])} (${count(Math.round(100 * window[key] / window.players))}%)` : '—';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Птица Пицца в VK — статистика</title>
  <style>
    :root{color-scheme:light;--ink:#221c2d;--muted:#534c60;--line:#d9d4e4;--accent:#5028a2}
    *{box-sizing:border-box}body{margin:0;background:#f6f4f9;color:var(--ink);font:16px/1.5 system-ui,sans-serif}
    main{max-width:920px;margin:auto;padding:44px 20px 60px}h1{font-size:clamp(28px,6vw,48px);line-height:1.04;margin:0 0 12px;letter-spacing:-.03em}
    h2{font-size:22px;margin:0 0 12px}p{margin:0 0 16px;color:var(--muted);max-width:75ch}
    section{margin-top:24px;padding:clamp(14px,4vw,25px);background:#fff;border:1px solid var(--line);border-radius:16px}
    table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:9px 5px;border-bottom:1px solid var(--line)}
    th{text-align:left;font-weight:600}td,thead th:not(:first-child){text-align:right}td{min-width:72px}thead th{color:var(--accent)}
    tr:last-child>*{border-bottom:0}.foot{margin:12px 0 0;font-size:14px}
  </style></head><body><main>
  <h1>Птица Пицца в VK</h1>
  <p>Время и этапы прохождения по подтвержденным запускам из ВКонтакте.</p>
  ${windows[1].players ? '' : '<p role="status">Пока нет данных за последние 30 дней. Они появятся после первых запусков с обновленной политикой.</p>'}
  <section><h2>Сколько играют</h2><table><thead><tr><th>Показатель</th><th>7 дней</th><th>30 дней</th></tr></thead><tbody>
  ${compare('Уникальные игроки', w => count(w.players))}
  ${compare('Запуски', w => count(w.launches))}
  ${compare('Запуски с игровым временем', w => count(w.measured))}
  ${compare('Медиана времени за запуск', w => timeLabel(w.median))}
  ${compare('Среднее время за запуск', w => timeLabel(w.average))}
  ${compare('Всего игрового времени', w => timeLabel(w.total))}
  </tbody></table><p class="foot">Считается время в игре на переднем плане. Меню, пауза, открытая карта и реклама исключены. Среднее и медиана рассчитаны по запускам с игровым временем.</p></section>
  <section><h2>Как далеко доходят</h2><table><thead><tr><th>Этап</th><th>7 дней</th><th>30 дней</th></tr></thead><tbody>
  ${steps.map(([key, label]) => compare(label, w => share(w, key))).join('')}
  </tbody></table><p class="foot">Здесь показана доля уникальных игроков за период. Этапы считаются по всем их запускам за этот период.</p></section>
  <section><h2>Прогресс по сохранениям</h2><table><tbody>
  ${row('Игроки с сохранением', [count(progress.players)])}
  ${row('С хотя бы одной доставкой', [count(progress.delivered)])}
  ${row('Закончили хотя бы одну смену', [count(progress.one)])}
  ${row('Закончили 3 смены и больше', [count(progress.three)])}
  ${row('Закончили 5 смен и больше', [count(progress.five)])}
  ${row('Закончили 10 смен и больше', [count(progress.ten)])}
  ${row('Больше всего смен у одного игрока', [count(progress.max_shifts)])}
  ${row('Больше всего доставок у одного игрока', [count(progress.max_deliveries)])}
  </tbody></table><p class="foot">Включает прежний прогресс игроков, которые приняли обновленную политику и запустили игру за последние 90 дней. Сохранение учитывает все закрытые смены, включая досрочные.</p></section>
  </main></body></html>`;
}

module.exports = { renderBirdPizza };
