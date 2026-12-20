'use strict';

const crypto = require('node:crypto');

const COOKIE_NAME = 'bird_pizza_report';
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const LOGIN_EVENTS = new Set(['login_username_click', 'login_password_click', 'login_submit_click']);
const secret = crypto.randomBytes(32);

function sameOrigin (req) {
  return req.headers.origin === 'https://' + req.headers.host;
}

function loginPage (failed = false) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Вход в аналитику VK</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f6f4f9;color:#221c2d;font:16px/1.5 system-ui,sans-serif}
    main{max-width:400px;margin:12vh auto 0;padding:24px}form{background:white;border:1px solid #d9d4e4;border-radius:16px;padding:24px;display:grid;gap:14px}
    h1{font-size:27px;line-height:1.15;margin:0 0 8px}p{margin:0;color:#534c60}label{display:grid;gap:4px;font-weight:600}
    input,button{width:100%;font:inherit;padding:12px;border:1px solid #d9d4e4;border-radius:8px}button{background:#5028a2;color:#fff;font-weight:600;border:0;cursor:pointer}
    [role=alert]{color:#a62237}
  </style></head><body><main><form method="post" id="bird-pizza-login">
    <h1>Вход в аналитику VK</h1><p>Птица Пицца</p>
    ${failed ? '<p role="alert">Проверьте логин и пароль.</p>' : ''}
    <label>Логин<input name="username" value="status" autocomplete="username" required data-event="login_username_click"></label>
    <label>Пароль<input type="password" name="password" autocomplete="current-password" required data-event="login_password_click"></label>
    <button type="submit" data-event="login_submit_click">Войти</button>
  </form></main><script>
    document.getElementById('bird-pizza-login').addEventListener('click', event => {
      const target = event.target.closest('[data-event]');
      if (target) fetch('interaction', {method:'POST', keepalive:true, headers:{'X-Report-Event':target.dataset.event}}).catch(() => {});
    });
  </script></body></html>`;
}

function createBirdPizzaLogin (readPassword) {
  const hash = value => crypto.createHash('sha256').update(value).digest();
  const sign = (payload, password) => crypto.createHmac('sha256', secret)
    .update(payload).update('\0').update(password).digest('hex');

  function matches (supplied, password = readPassword()) {
    return !!password && crypto.timingSafeEqual(hash(supplied), hash(password));
  }

  function hasSession (req) {
    const cookie = (req.headers.cookie || '').split(';').map(value => value.trim())
      .find(value => value.startsWith(COOKIE_NAME + '='));
    const parts = cookie?.slice(COOKIE_NAME.length + 1).match(/^(\d{1,13})\.([0-9a-f]{32})\.([0-9a-f]{64})$/);
    if (!parts) return false;
    const [, expires, nonce, signature] = parts;
    const password = readPassword();
    if (!password || Number(expires) <= Date.now()) return false;
    return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(expires + '.' + nonce, password), 'hex'));
  }

  async function login (req, res, url) {
    if (!sameOrigin(req) || !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')) {
      return res.writeHead(400).end('Неверный запрос входа');
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) return res.writeHead(413).end('Слишком длинный запрос');
      chunks.push(chunk);
    }
    const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const password = readPassword();
    if (fields.get('username') !== 'status' || !matches(fields.get('password') || '', password)) {
      console.info(JSON.stringify({ event: 'bird_pizza_report_interaction', action: 'login_failure' }));
      return res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' }).end(loginPage(true));
    }
    const payload = (Date.now() + SESSION_SECONDS * 1000) + '.' + crypto.randomBytes(16).toString('hex');
    const cookie = payload + '.' + sign(payload, password);
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${cookie}; Max-Age=${SESSION_SECONDS}; Path=/server-status/bird-pizza/; Secure; HttpOnly; SameSite=Lax`);
    console.info(JSON.stringify({ event: 'bird_pizza_report_interaction', action: 'login_success' }));
    return res.writeHead(303, { Location: url.pathname + url.search }).end();
  }

  return { matches, hasSession, login, loginPage };
}

module.exports = { createBirdPizzaLogin, LOGIN_EVENTS, sameOrigin };
