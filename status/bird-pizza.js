'use strict';

const DAY_MS = 86_400_000;
const TOMSK_OFFSET_MS = 7 * 3_600_000;
const RETENTION_DAYS = 90;
const DEFAULT_DAYS = 30;
const RETURN_DAYS = [1, 3, 7, 14, 30];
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
  const start = valid ? from : defaultFrom;
  const end = valid ? to : today;
  return {
    from: dateKey(start), to: dateKey(end),
    earliest: dateKey(earliest), latest: dateKey(today), valid,
    after: start - TOMSK_OFFSET_MS,
    before: end + DAY_MS - TOMSK_OFFSET_MS,
    startDay: start / DAY_MS,
    endDay: end / DAY_MS,
    completedThrough: Math.min(end, today - DAY_MS) / DAY_MS,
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

function visits (db, { startDay, endDay, completedThrough, before }) {
  const daysByPlayer = new Map();
  const daily = Array.from({ length: endDay - startDay + 1 }, (_, index) => ({
    day: startDay + index, players: 0, first: 0, returning: 0, launches: 0,
  }));
  let firstDay = Infinity;
  // A player can launch several times on one calendar day, including on different devices.
  const records = db.prepare(`
    SELECT player, CAST((started + ?) / ? AS INTEGER) AS day, COUNT(*) AS launches
    FROM vk_play WHERE started < ? GROUP BY player, day ORDER BY player, day
  `).iterate(TOMSK_OFFSET_MS, DAY_MS, before);
  for (const { player, day, launches } of records) {
    firstDay = Math.min(firstDay, day);
    if (!daysByPlayer.has(player)) daysByPlayer.set(player, []);
    const days = daysByPlayer.get(player);
    if (day >= startDay) {
      const current = daily[day - startDay];
      current.players++;
      current.launches += launches;
      if (days.length) current.returning++;
      else current.first++;
    }
    days.push(day);
  }

  const frequency = { daily: 0, three: 0, weekly: 0, rare: 0, single: 0 };
  const recent = { day: 0, week: 0, month: 0 };
  const lastVisit = { today: 0, three: 0, week: 0, fortnight: 0, older: 0 };
  const retention = RETURN_DAYS.map(offset => ({ offset, eligible: 0, returned: 0 }));
  let activeDays = 0;
  for (const days of daysByPlayer.values()) {
    const first = days[0];
    const last = days[days.length - 1];
    const idle = endDay - last;
    if (idle === 0) recent.day++;
    if (idle < 7) recent.week++;
    if (idle < 30) recent.month++;
    if (idle === 0) lastVisit.today++;
    else if (idle <= 3) lastVisit.three++;
    else if (idle <= 7) lastVisit.week++;
    else if (idle <= 14) lastVisit.fortnight++;
    else lastVisit.older++;

    if (first >= startDay) {
      for (const result of retention) {
        const target = first + result.offset;
        // Do not count people whose return day has not fully elapsed.
        if (target > completedThrough) continue;
        result.eligible++;
        if (days.includes(target)) result.returned++;
      }
    }

    const selected = days.filter(day => day >= startDay);
    activeDays += selected.length;
    if (selected.length === 0) continue;
    if (selected.length === 1) {
      frequency.single++;
      continue;
    }
    const gap = (last - selected[0]) / (selected.length - 1);
    if (gap <= 1) frequency.daily++;
    else if (gap <= 3) frequency.three++;
    else if (gap <= 7) frequency.weekly++;
    else frequency.rare++;
  }
  return {
    firstDay: Number.isFinite(firstDay) ? firstDay : null,
    daily: daily.filter(record => record.day >= firstDay),
    frequency, recent, lastVisit, retention, activeDays,
    observed: daysByPlayer.size,
  };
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
function ratio (value, total) {
  return total ? `${count(value)} (${decimal.format(100 * value / total)}%)` : '—';
}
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

function renderVisits (data, players, range) {
  const { frequency, recent, lastVisit, retention, activeDays, observed, firstDay } = data;
  const history = firstDay === null ? 'На эту дату сохраненных запусков еще нет.'
    : `Первая доступная запись — ${dateKey(firstDay * DAY_MS)}. Более ранние посещения неизвестны.`;
  return `<section><h2>Активная аудитория</h2>
  <div class="metrics">
    <div><span>DAU · за день</span><strong>${count(recent.day)}</strong></div>
    <div><span>WAU · за 7 дней</span><strong>${count(recent.week)}</strong></div>
    <div><span>MAU · за 30 дней</span><strong>${count(recent.month)}</strong></div>
    <div><span>DAU / MAU</span><strong>${recent.month ? decimal.format(100 * recent.day / recent.month) + '%' : '—'}</strong></div>
  </div><p class="foot">На ${range.to} включительно, по доступной истории. Текущий день еще может пополняться. ${history}</p></section>
  <section><h2>Как часто возвращаются</h2><table><thead><tr><th>Средний интервал между днями входа</th><th>Игроки</th></tr></thead><tbody>
  ${row('Ежедневно (1 день)', ratio(frequency.daily, players))}
  ${row('Примерно раз в 2–3 дня', ratio(frequency.three, players))}
  ${row('Примерно раз в 4–7 дней', ratio(frequency.weekly, players))}
  ${row('Реже раза в неделю', ratio(frequency.rare, players))}
  ${row('Заходили только в один день', ratio(frequency.single, players))}
  </tbody></table><p class="foot">Среди уникальных игроков за выбранный период. Разница между датами первого и последнего входа делится на число промежутков между днями входа. Границы групп — 1 день, до 3 дней, до 7 дней и больше недели. Повторные запуски в тот же день не меняют частоту. При одном дне входа частота еще неизвестна.</p>
  <table><tbody>
  ${row('Вернулись в другой день', ratio(players - frequency.single, players))}
  ${row('Среднее число дней с входом на игрока', players ? decimal.format(activeDays / players) : '—')}
  </tbody></table></section>
  <section><h2>Когда заходили в последний раз</h2><table><thead><tr><th>Дней с последнего входа</th><th>Игроки</th></tr></thead><tbody>
  ${row('0 · в последний выбранный день', ratio(lastVisit.today, observed))}
  ${row('1–3 дня', ratio(lastVisit.three, observed))}
  ${row('4–7 дней', ratio(lastVisit.week, observed))}
  ${row('8–14 дней', ratio(lastVisit.fortnight, observed))}
  ${row('15 дней и больше', ratio(lastVisit.older, observed))}
  </tbody></table><p class="foot">Среди ${count(observed)} игроков из всей доступной истории до ${range.to}, включая тех, кто не заходил в выбранном периоде.</p></section>
  <section><h2>Удержание новых игроков (Retention)</h2><table><thead><tr><th>День после первого входа</th><th>Вернулись</th><th>Можно оценить</th></tr></thead><tbody>
  ${retention.map(({ offset, eligible, returned }) => `<tr><th scope="row">D${offset} · через ${offset} ${offset === 1 ? 'день' : offset === 3 ? 'дня' : 'дней'}</th><td>${ratio(returned, eligible)}</td><td>${count(eligible)}</td></tr>`).join('')}
  </tbody></table><p class="foot">Считается доля игроков, впервые зафиксированных в выбранные даты, которые открыли игру в конкретный день после первого входа. В знаменателе только те, для кого этот день уже полностью прошел к концу периода. Прочерк означает, что пока рано считать удержание.</p></section>`;
}

function renderDaily (days) {
  if (!days.length) return '';
  const peak = Math.max(1, ...days.map(day => day.players));
  return `<section><h2>Посещения по дням</h2><table><thead><tr><th>Дата</th><th>Игроки</th><th>Впервые</th><th>Вернулись</th><th>Запуски</th></tr></thead><tbody>
  ${days.map(day => `<tr><th scope="row">${dateKey(day.day * DAY_MS).slice(5).split('-').reverse().join('.')}</th><td><div class="day-bar" style="--width:${100 * day.players / peak}%">${count(day.players)}</div></td><td>${count(day.first)}</td><td>${count(day.returning)}</td><td>${count(day.launches)}</td></tr>`).join('')}
  </tbody></table><p class="foot">Впервые — первый запуск в сохраненной истории. Вернулись — запускали игру в один из предыдущих дней. У одного игрока может быть несколько запусков за день.</p></section>`;
}

function renderBirdPizza (params) {
  const range = dateRange(params, Date.now());
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('/bird-pizza/progress.db', { readOnly: true });
  let activity, progress, spending, visitData;
  try {
    db.exec('BEGIN');
    activity = period(db, range);
    visitData = visits(db, range);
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
    .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px}
    .metrics div{background:#f6f4f9;border-radius:10px;padding:14px;display:grid;gap:4px}
    .metrics span{font-size:14px;color:var(--muted)}.metrics strong{font-size:clamp(22px,4vw,32px);font-variant-numeric:tabular-nums}
    .day-bar{background:linear-gradient(to right,#e9e1fa var(--width),transparent var(--width));padding:2px 6px;border-radius:4px}
    @media(max-width:480px){th,td{font-size:13px;padding:8px 3px}td{min-width:0}}
  </style></head><body><main>
  <h1>Птица Пицца в VK</h1>
  <p>Аудитория, возвращаемость, время игры и прогресс по подтвержденным запускам из ВКонтакте.</p>
  <form method="get" id="report-period" aria-describedby="period-info">
    <label>С <input type="date" name="from" min="${range.earliest}" max="${range.latest}" value="${range.from}" data-event="from_open" required></label>
    <label>По <input type="date" name="to" min="${range.earliest}" max="${range.latest}" value="${range.to}" data-event="to_open" required></label>
    <button type="submit" data-event="apply_click">Показать</button>
  </form>
  <p id="period-info" class="foot">Даты включительно, по Томску. Доступны последние 90 дней.</p>
  ${range.valid ? '' : '<p role="alert">Выберите даты по порядку в пределах последних 90 дней. Сейчас показаны последние 30 дней.</p>'}
  ${activity.players ? '' : '<p role="status">За выбранный период данных пока нет.</p>'}
  ${renderVisits(visitData, activity.players, range)}
  <section><h2>Сколько играют</h2><table><thead><tr><th>Показатель</th><th>За период</th></tr></thead><tbody>
  ${row('Уникальные игроки', count(activity.players))}
  ${row('Запуски', count(activity.launches))}
  ${row('Среднее число запусков на игрока', activity.players ? decimal.format(activity.launches / activity.players) : '—')}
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
  ${renderDaily(visitData.daily)}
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
