'use strict';

const DAY_MS = 86_400_000;
const TOMSK_OFFSET_MS = 7 * 3_600_000;
const RETENTION_DAYS = 90;
const DEFAULT_DAYS = 7;
const INTERACTIONS = new Set(['from_open', 'to_open', 'from_select', 'to_select', 'apply_click',
  'login_username_click', 'login_password_click', 'login_submit_click']);
const integer = new Intl.NumberFormat('ru-RU');
const decimal = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });

function dateKey (ms) { return new Date(ms).toISOString().slice(0, 10); }

function parseDate (value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return NaN;
  const ms = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(ms) && dateKey(ms) === value ? ms : NaN;
}

function dateRange (params, now) {
  // Use UTC arithmetic for calendar dates, then shift the query bounds to Tomsk midnight.
  const today = Math.floor((now + TOMSK_OFFSET_MS) / DAY_MS) * DAY_MS;
  const earliest = today - (RETENTION_DAYS - 1) * DAY_MS;
  const defaultFrom = today - (DEFAULT_DAYS - 1) * DAY_MS;
  const custom = params.has('from') || params.has('to');
  const from = custom ? parseDate(params.get('from')) : defaultFrom;
  const to = custom ? parseDate(params.get('to')) : today;
  const valid = from >= earliest && from <= to && to <= today;
  return {
    from: dateKey(valid ? from : defaultFrom), to: dateKey(valid ? to : today),
    earliest: dateKey(earliest), latest: dateKey(today), valid,
    after: (valid ? from : defaultFrom) - TOMSK_OFFSET_MS,
    before: (valid ? to : today) + DAY_MS - TOMSK_OFFSET_MS,
  };
}

function recordBirdPizzaInteraction (event) {
  if (!INTERACTIONS.has(event)) return false;
  console.info(JSON.stringify({ event: 'bird_pizza_report_interaction', action: event }));
  return true;
}

function period (db, { after, before }) {
  const activity = db.prepare(`
    WITH players AS (
      SELECT player, COUNT(*) AS launches, SUM(shifts_started) AS started, SUM(deliveries) AS delivered,
             SUM(shifts_ended) AS ended, SUM(shifts_full) AS completed
      FROM vk_play WHERE vk_play.started >= ? AND vk_play.started < ? GROUP BY player
    )
    SELECT COUNT(*) AS players, SUM(launches) AS launches,
           SUM(started > 0) AS started, SUM(delivered > 0) AS delivered, SUM(ended > 0) AS ended,
           SUM(completed > 0) AS completed, SUM(started >= 2) AS returned, SUM(started >= 5) AS five
    FROM players
  `).get(after, before);
  const time = db.prepare(`
    WITH ranked AS (
      SELECT active_ms, ROW_NUMBER() OVER (ORDER BY active_ms) AS pos, COUNT(*) OVER () AS n
      FROM vk_play WHERE started >= ? AND started < ? AND active_ms > 0
    )
    SELECT COUNT(*) AS measured, AVG(active_ms) AS average, SUM(active_ms) AS total,
           AVG(CASE WHEN pos IN ((n + 1) / 2, (n + 2) / 2) THEN active_ms END) AS median
    FROM ranked
  `).get(after, before);
  return { ...activity, ...time };
}

function purchases (db, { after, before }) {
  return db.prepare(`
    SELECT COUNT(DISTINCT player) AS buyers, COUNT(*) AS total,
           COUNT(DISTINCT player) FILTER (WHERE kind = 'car') AS car_buyers,
           SUM(kind = 'car') AS cars, SUM(kind = 'upgrade') AS upgrades,
           SUM(kind = 'paint') AS paint, SUM(kind = 'repair') AS repairs
    FROM vk_purchase WHERE happened >= ? AND happened < ?
  `).get(after, before);
}

function career (db, { after, before }) {
  return db.prepare(`
    WITH saves AS (
      SELECT CAST(json_extract(snapshot, '$."dlv-shifts"') AS INTEGER) AS shifts,
             CAST(json_extract(snapshot, '$."dlv-delivered"') AS INTEGER) AS deliveries
      FROM progress WHERE EXISTS (
        SELECT 1 FROM vk_play WHERE player = progress.player AND started >= ? AND started < ?
      )
    )
    SELECT COUNT(*) AS players, SUM(deliveries >= 1) AS delivered,
           SUM(shifts >= 1) AS one, SUM(shifts >= 3) AS three, SUM(shifts >= 5) AS five,
           SUM(shifts >= 10) AS ten, MAX(shifts) AS max_shifts, MAX(deliveries) AS max_deliveries
    FROM saves
  `).get(after, before);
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

function row (label, value) {
  return `<tr><th scope="row">${label}</th><td>${value}</td></tr>`;
}

function renderBirdPizza (params) {
  const range = dateRange(params, Date.now());
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/bird-pizza/progress.db', { readOnly: true });
  let activity, progress, spending;
  try {
    db.exec('BEGIN');
    activity = period(db, range);
    spending = purchases(db, range);
    progress = career(db, range);
  } finally { db.close(); }
  const share = key => activity.players ? `${count(activity[key])} (${count(Math.round(100 * activity[key] / activity.players))}%)` : '—';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Птица Пицца в VK — статистика</title>
  <style>
    :root{color-scheme:light;--ink:#221c2d;--muted:#534c60;--line:#d9d4e4;--accent:#5028a2}
    *{box-sizing:border-box}body{margin:0;background:#f6f4f9;color:var(--ink);font:16px/1.5 system-ui,sans-serif}
    main{max-width:920px;margin:auto;padding:44px 20px 60px}h1{font-size:clamp(28px,6vw,48px);line-height:1.04;margin:0 0 12px;letter-spacing:-.03em}
    h2{font-size:22px;margin:0 0 12px}p{margin:0 0 16px;color:var(--muted);max-width:75ch}
    form{display:flex;flex-wrap:wrap;align-items:end;gap:12px;margin:20px 0 8px}
    label{display:grid;gap:4px;font-weight:600}input,button{font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink)}
    button{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;cursor:pointer}
    section{margin-top:24px;padding:clamp(14px,4vw,25px);background:#fff;border:1px solid var(--line);border-radius:16px}
    table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:9px 5px;border-bottom:1px solid var(--line)}
    th{text-align:left;font-weight:600}td,thead th:not(:first-child){text-align:right}td{min-width:72px}thead th{color:var(--accent)}
    tr:last-child>*{border-bottom:0}.foot{margin:12px 0 0;font-size:14px}
  </style></head><body><main>
  <h1>Птица Пицца в VK</h1>
  <p>Время и этапы прохождения по подтвержденным запускам из ВКонтакте.</p>
  <form method="get" id="report-period" aria-describedby="period-info">
    <label>С <input type="date" name="from" min="${range.earliest}" max="${range.latest}" value="${range.from}" data-event="from_open" required></label>
    <label>По <input type="date" name="to" min="${range.earliest}" max="${range.latest}" value="${range.to}" data-event="to_open" required></label>
    <button type="submit" data-event="apply_click">Показать</button>
  </form>
  <p id="period-info" class="foot">Даты включительно, по Томску. Доступны последние 90 дней.</p>
  ${range.valid ? '' : '<p role="alert">Выберите даты по порядку в пределах последних 90 дней. Сейчас показаны последние 7 дней.</p>'}
  ${activity.players ? '' : '<p role="status">За выбранный период данных пока нет.</p>'}
  <section><h2>Сколько играют</h2><table><thead><tr><th>Показатель</th><th>За период</th></tr></thead><tbody>
  ${row('Уникальные игроки', count(activity.players))}
  ${row('Запуски', count(activity.launches))}
  ${row('Запуски с игровым временем', count(activity.measured))}
  ${row('Медиана времени за запуск', timeLabel(activity.median))}
  ${row('Среднее время за запуск', timeLabel(activity.average))}
  ${row('Всего игрового времени', timeLabel(activity.total))}
  </tbody></table><p class="foot">Сеансы отнесены к дате запуска. Считается время в игре на переднем плане. Меню, пауза, открытая карта и реклама исключены. Среднее и медиана рассчитаны по запускам с игровым временем.</p></section>
  <section><h2>Как далеко доходят</h2><table><thead><tr><th>Этап</th><th>За период</th></tr></thead><tbody>
  ${steps.map(([key, label]) => row(label, share(key))).join('')}
  </tbody></table><p class="foot">Здесь показана доля уникальных игроков за период. Этапы считаются по всем их запускам за этот период.</p></section>
  <section><h2>Покупки за период</h2><table><tbody>
  ${row('Игроки, купившие машину', count(spending.car_buyers))}
  ${row('Куплено машин', count(spending.cars))}
  ${row('Игроки с любыми покупками', count(spending.buyers))}
  ${row('Всего покупок', count(spending.total))}
  ${row('Улучшения брони и мотора', count(spending.upgrades))}
  ${row('Покраски', count(spending.paint))}
  ${row('Ремонты', count(spending.repairs))}
  </tbody></table><p class="foot">Покупки за игровые рубли. Сбор начался в VK 0.40.</p></section>
  <section><h2>Текущий прогресс игроков за период</h2><table><tbody>
  ${row('Игроки с сохранением', count(progress.players))}
  ${row('С хотя бы одной доставкой', count(progress.delivered))}
  ${row('Закончили хотя бы одну смену', count(progress.one))}
  ${row('Закончили 3 смены и больше', count(progress.three))}
  ${row('Закончили 5 смен и больше', count(progress.five))}
  ${row('Закончили 10 смен и больше', count(progress.ten))}
  ${row('Больше всего смен у одного игрока', count(progress.max_shifts))}
  ${row('Больше всего доставок у одного игрока', count(progress.max_deliveries))}
  </tbody></table><p class="foot">Текущие сохранения тех, кто запускал игру в выбранные даты. Сюда входят доставки и закрытые смены за всю их карьеру.</p></section>
  <script>
    const form = document.getElementById('report-period');
    const from = form.elements.from;
    const to = form.elements.to;
    const track = (event) => fetch('interaction', {
      method: 'POST', keepalive: true, headers: { 'X-Report-Event': event }
    }).catch(() => {});
    form.addEventListener('click', (event) => {
      const target = event.target.closest('[data-event]');
      if (target) track(target.dataset.event);
    });
    function validateDates () {
      to.setCustomValidity(from.value && to.value && from.value > to.value ? 'Дата окончания должна быть не раньше даты начала' : '');
    }
    from.addEventListener('input', validateDates);
    to.addEventListener('input', validateDates);
    from.addEventListener('change', () => track('from_select'));
    to.addEventListener('change', () => track('to_select'));
  </script>
  </main></body></html>`;
}

module.exports = { renderBirdPizza, recordBirdPizzaInteraction };
