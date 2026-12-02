const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// ХРАНИЛИЩЕ В ПАМЯТИ
// ============================================================
const pairs = new Map();        // code -> { code, hostname, token, confirmed, createdAt }
const tokens = new Map();       // token -> { code, hostname, stats, lastSeen, createdAt }
const commands = new Map();     // token -> [{ id, cmd, message, createdAt }]
let cmdId = 1;

// ============================================================
// КОНФИГ ЗАГРУЗКИ АГЕНТА
// ============================================================
const GITHUB_RELEASE_URL = 'https://github.com/Chancick/ChancesStats-Agent/releases/tag/V-1.5.BETA';
const AGENT_VERSION = '2.4.1';
const AGENT_FILENAME = 'ChanceS-Agent-Setup.exe';
const AGENT_SIZE_BYTES = 48234496;
const AGENT_SHA256 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

// ============================================================
// ЛОГГЕР
// ============================================================
function log(method, url, status, extra = '') {
  const time = new Date().toLocaleTimeString('ru-RU');
  console.log(`[${time}] ${method} ${url} -> ${status} ${extra}`);
}

// ============================================================
// MIDDLEWARE
// ============================================================
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(__dirname));

// ============================================================
// ОЧИСТКА СТАРЫХ ДАННЫХ (каждые 10 минут)
// ============================================================
setInterval(() => {
  const now = Date.now();
  let cleanedPairs = 0, cleanedTokens = 0;

  for (const [code, p] of pairs) {
    if (now - p.createdAt > 5 * 60 * 1000) {
      pairs.delete(code);
      cleanedPairs++;
    }
  }

  for (const [token, d] of tokens) {
    if (now - d.lastSeen > 24 * 60 * 60 * 1000) {
      tokens.delete(token);
      commands.delete(token);
      cleanedTokens++;
    }
  }

  if (cleanedPairs > 0) log('CLEAN', '', 0, `удалено ${cleanedPairs} кодов`);
  if (cleanedTokens > 0) log('CLEAN', '', 0, `удалено ${cleanedTokens} токенов`);
}, 10 * 60 * 1000);

// ============================================================
// УТИЛИТЫ
// ============================================================
function generateToken() {
  return 'tok_' + crypto.randomBytes(16).toString('hex');
}

function getAuth(req) {
  return req.headers['x-pair-token'] || req.query.token || (req.body && req.body.token);
}

// ============================================================
// ЭНДПОИНТЫ
// ============================================================

// Главная страница
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Health check
app.get('/api/health', (req, res) => {
  log('GET', '/api/health', 200);
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: Date.now(),
    pairs: pairs.size,
    tokens: tokens.size,
    commands: commands.size
  });
});

// Информация о загрузке агента
app.get('/api/download', (req, res) => {
  log('GET', '/api/download', 200);
  res.json({
    url: GITHUB_RELEASE_URL,
    version: AGENT_VERSION,
    filename: AGENT_FILENAME,
    size: AGENT_SIZE_BYTES,
    sha256: AGENT_SHA256,
    source: 'GitHub Releases · ' + new URL(GITHUB_RELEASE_URL).hostname,
    platforms: ['windows-x64', 'macos-x64', 'macos-arm64', 'linux-x64'],
    generatedAt: new Date().toISOString()
  });
});

// 1. Агент регистрирует код привязки
app.post('/api/pair', (req, res) => {
  const code = String(req.body.code || '');
  if (!/^\d{6}$/.test(code)) {
    log('POST', '/api/pair', 400, '(неверный код)');
    return res.status(400).json({ status: 'error', message: 'Код должен быть 6 цифр' });
  }

  const p = pairs.get(code);
  if (p && !p.confirmed) {
    p.hostname = req.body.hostname || p.hostname;
    p.createdAt = Date.now();
    log('POST', '/api/pair', 200, `(обновлён ${code})`);
  } else {
    pairs.set(code, {
      code,
      hostname: req.body.hostname || 'unknown',
      token: null,
      confirmed: false,
      createdAt: Date.now()
    });
    log('POST', '/api/pair', 200, `(код ${code} от ${req.body.hostname || 'unknown'})`);
  }

  res.json({ status: 'ok', code });
});

// 2. Агент проверяет статус кода
app.get('/api/pair/status', (req, res) => {
  const code = String(req.query.code || '');
  const p = pairs.get(code);

  if (!p) {
    log('GET', '/api/pair/status', 200, `(код ${code} не найден)`);
    return res.json({ status: 'not_found' });
  }
  if (p.confirmed && p.token) {
    log('GET', '/api/pair/status', 200, `(код ${code} подтверждён)`);
    return res.json({ status: 'confirmed', token: p.token });
  }

  log('GET', '/api/pair/status', 200, `(код ${code} ожидает)`);
  res.json({ status: 'pending' });
});

// 3. HTML подтверждает код и получает токен
app.post('/api/confirm', (req, res) => {
  const code = String(req.body.code || '');
  const p = pairs.get(code);

  if (!p) {
    log('POST', '/api/confirm', 400, `(код ${code} не найден)`);
    return res.status(400).json({ status: 'error', message: 'Неверный или истёкший код' });
  }
  if (p.confirmed) {
    log('POST', '/api/confirm', 400, `(код ${code} уже использован)`);
    return res.status(400).json({ status: 'error', message: 'Код уже использован' });
  }

  const token = generateToken();
  p.token = token;
  p.confirmed = true;

  tokens.set(token, {
    code,
    hostname: p.hostname,
    stats: null,
    lastSeen: Date.now(),
    createdAt: Date.now()
  });
  commands.set(token, []);

  log('POST', '/api/confirm', 200, `(код ${code} -> токен ${token.slice(0, 12)}...)`);
  res.json({ status: 'ok', token, hostname: p.hostname });
});

// 4. Агент отправляет метрики
app.post('/api/stats', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    log('POST', '/api/stats', 401, '(нет токена)');
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const d = tokens.get(token);
  d.stats = req.body;
  d.hostname = (req.body && req.body.hostname) || d.hostname;
  d.lastSeen = Date.now();

  log('POST', '/api/stats', 200, `(устройство ${d.hostname})`);
  res.json({ status: 'ok', received: true });
});

// 5. HTML запрашивает метрики
app.get('/api/stats', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    log('GET', '/api/stats', 401, '(нет токена)');
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const d = tokens.get(token);
  d.lastSeen = Date.now();

  if (!d.stats) {
    log('GET', '/api/stats', 200, `(устройство ${d.hostname}, ожидание)`);
    return res.json({ status: 'waiting', message: 'Агент ещё не прислал данные' });
  }

  log('GET', '/api/stats', 200, `(устройство ${d.hostname})`);
  res.json(d.stats);
});

// 6. HTML получает список устройств
app.get('/api/devices', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    log('GET', '/api/devices', 401, '(нет токена)');
    return res.status(401).json({ status: 'error', message: 'Нет доступа' });
  }

  const now = Date.now();
  const devices = Array.from(tokens, ([tok, d]) => ({
    token: tok,
    hostname: d.hostname,
    code: d.code,
    lastSeen: d.lastSeen,
    hasStats: !!d.stats,
    online: now - d.lastSeen < 60000
  }));

  log('GET', '/api/devices', 200, `(${devices.length} устройств)`);
  res.json(devices);
});

// 7. HTML отправляет команду агенту
app.post('/api/command', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    log('POST', '/api/command', 401, '(нет токена)');
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const cmd = String(req.body.cmd || '');
  const message = req.body.message || null;

  // Whitelist команд (включая новые)
  const allowed = [
    'shutdown', 'restart', 'sleep', 'lock', 'ping', 'custom', 'notify',
    'wake', 'dnd_on', 'dnd_off'
  ];
  const isTimer = /^timer:\d+$/.test(cmd);

  if (allowed.indexOf(cmd) < 0 && !isTimer) {
    log('POST', '/api/command', 400, `(неизвестная команда ${cmd})`);
    return res.status(400).json({ status: 'error', message: 'Неизвестная команда' });
  }

  if (!commands.has(token)) {
    commands.set(token, []);
  }

  const item = {
    id: cmdId++,
    cmd,
    message,
    createdAt: Date.now()
  };

  commands.get(token).push(item);

  const d = tokens.get(token);
  log('POST', '/api/command', 200, `(устройство ${d.hostname} -> ${cmd}${message ? ' · ' + message : ''})`);
  res.json({ status: 'ok', id: item.id });
});

// 8. Агент забирает команду из очереди
app.get('/api/commands', (req, res) => {
  const token = getAuth(req);
  if (!token || !commands.has(token) || !commands.get(token).length) {
    return res.json({});
  }

  const queue = commands.get(token);
  const item = queue.shift();

  if (!queue.length) {
    commands.delete(token);
  }

  const d = tokens.get(token);
  log('GET', '/api/commands', 200, `(устройство ${d.hostname}, команда ${item.cmd})`);
  res.json(item);
});

// 9. Агент подтверждает выполнение команды
app.post('/api/commands/ack', (req, res) => {
  const token = getAuth(req);
  const id = req.body && req.body.id;
  if (token && tokens.has(token)) {
    const d = tokens.get(token);
    log('POST', '/api/commands/ack', 200, `(устройство ${d.hostname}, id ${id || 'unknown'})`);
  } else {
    log('POST', '/api/commands/ack', 200, `(id ${id || 'unknown'})`);
  }
  res.json({ status: 'ok' });
});

// 10. Отвязка устройства
app.post('/api/unpair', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    log('POST', '/api/unpair', 400, '(токен не найден)');
    return res.status(400).json({ status: 'error', message: 'Токен не найден' });
  }

  const d = tokens.get(token);
  if (d.code) {
    pairs.delete(d.code);
  }

  tokens.delete(token);
  commands.delete(token);

  log('POST', '/api/unpair', 200, `(устройство ${d.hostname} отвязано)`);
  res.json({ status: 'ok', message: 'Устройство отвязано' });
});

// ============================================================
// 404 И ОБРАБОТКА ОШИБОК
// ============================================================
app.use((req, res) => {
  log(req.method, req.url, 404);
  res.status(404).json({ status: 'error', message: 'Не найдено' });
});

app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  res.status(500).json({ status: 'error', message: 'Внутренняя ошибка' });
});

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
function shutdown(signal) {
  console.log(`\n[${new Date().toLocaleTimeString('ru-RU')}] Получен сигнал ${signal}, завершаю работу...`);
  server.close(() => {
    console.log('[SHUTDOWN] HTTP-сервер остановлен.');
    process.exit(0);
  });
  setTimeout(() => {
    console.log('[SHUTDOWN] Принудительное завершение.');
    process.exit(1);
  }, 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ============================================================
// ЗАПУСК
// ============================================================
const server = app.listen(PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║   ChanceS Stats API Server v1.1.0        ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║   Порт: ${String(PORT).padEnd(33)}║`);
  console.log(`║   Адрес: http://localhost:${PORT}          ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log('[READY] Сервер запущен и готов принимать подключения');
  console.log('[INFO] Панель: http://localhost:' + PORT + '/');
  console.log('[INFO] Загрузка агента: ' + GITHUB_RELEASE_URL);
  console.log('[INFO] Команды: shutdown, restart, sleep, lock, ping, custom, notify, wake, dnd_on, dnd_off, timer:<сек>');
});
