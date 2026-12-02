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
const GITHUB_RELEASE_URL = 'https://github.com/your-org/chances-agent/releases/latest/download/ChanceS-Agent-Setup.exe';
const AGENT_VERSION = '2.4.1';
const AGENT_FILENAME = 'ChanceS-Agent-Setup.exe';
const AGENT_SIZE_BYTES = 48234496;
const AGENT_SHA256 = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

// ============================================================
// MIDDLEWARE
// ============================================================
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(__dirname));

// ============================================================
// ОЧИСТКА СТАРЫХ ДАННЫХ
// ============================================================
setInterval(() => {
  const now = Date.now();
  
  // Удаляем коды старше 5 минут
  for (const [code, p] of pairs) {
    if (now - p.createdAt > 5 * 60 * 1000) {
      pairs.delete(code);
    }
  }
  
  // Удаляем токены неактивные 24 часа
  for (const [token, d] of tokens) {
    if (now - d.lastSeen > 24 * 60 * 60 * 1000) {
      tokens.delete(token);
      commands.delete(token);
    }
  }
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
    return res.status(400).json({ status: 'error', message: 'Код должен быть 6 цифр' });
  }
  
  const p = pairs.get(code);
  if (p && !p.confirmed) {
    p.hostname = req.body.hostname || p.hostname;
    p.createdAt = Date.now();
  } else {
    pairs.set(code, {
      code,
      hostname: req.body.hostname || 'unknown',
      token: null,
      confirmed: false,
      createdAt: Date.now()
    });
  }
  
  res.json({ status: 'ok', code });
});

// 2. Агент проверяет статус кода
app.get('/api/pair/status', (req, res) => {
  const p = pairs.get(String(req.query.code || ''));
  if (!p) return res.json({ status: 'not_found' });
  if (p.confirmed && p.token) return res.json({ status: 'confirmed', token: p.token });
  res.json({ status: 'pending' });
});

// 3. HTML подтверждает код и получает токен
app.post('/api/confirm', (req, res) => {
  const code = String(req.body.code || '');
  const p = pairs.get(code);
  
  if (!p) {
    return res.status(400).json({ status: 'error', message: 'Неверный или истёкший код' });
  }
  if (p.confirmed) {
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
  
  res.json({ status: 'ok', token, hostname: p.hostname });
});

// 4. Агент отправляет метрики
app.post('/api/stats', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }
  
  const d = tokens.get(token);
  d.stats = req.body;
  d.hostname = (req.body && req.body.hostname) || d.hostname;
  d.lastSeen = Date.now();
  
  res.json({ status: 'ok', received: true });
});

// 5. HTML запрашивает метрики
app.get('/api/stats', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }
  
  const d = tokens.get(token);
  if (!d.stats) {
    return res.json({ status: 'waiting', message: 'Агент ещё не прислал данные' });
  }
  
  res.json(d.stats);
});

// 6. HTML получает список устройств
app.get('/api/devices', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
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
  
  res.json(devices);
});

// 7. HTML отправляет команду агенту
app.post('/api/command', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }
  
  const cmd = String(req.body.cmd || '');
  const allowed = ['shutdown', 'restart', 'sleep', 'lock', 'ping', 'custom'];
  
  if (allowed.indexOf(cmd) < 0 && !/^timer:\d+$/.test(cmd)) {
    return res.status(400).json({ status: 'error', message: 'Неизвестная команда' });
  }
  
  if (!commands.has(token)) {
    commands.set(token, []);
  }
  
  const item = {
    id: cmdId++,
    cmd,
    message: req.body.message || null,
    createdAt: Date.now()
  };
  
  commands.get(token).push(item);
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
  
  res.json(item);
});

// 9. Агент подтверждает выполнение команды
app.post('/api/commands/ack', (req, res) => {
  res.json({ status: 'ok' });
});

// 10. Отвязка устройства
app.post('/api/unpair', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(400).json({ status: 'error', message: 'Токен не найден' });
  }
  
  const d = tokens.get(token);
  if (d.code) {
    pairs.delete(d.code);
  }
  
  tokens.delete(token);
  commands.delete(token);
  
  res.json({ status: 'ok', message: 'Устройство отвязано' });
});

// 404
app.use((req, res) => {
  res.status(404).json({ status: 'error', message: 'Не найдено' });
});

// Обработка ошибок
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ status: 'error', message: 'Внутренняя ошибка' });
});

// ============================================================
// ЗАПУСК
// ============================================================
app.listen(PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║   ChanceS Stats API Server v1.0.0        ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║   Порт: ${String(PORT).padEnd(33)}║`);
  console.log(`║   Адрес: http://localhost:${PORT}          ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log('[READY] Сервер запущен и готов принимать подключения');
  console.log('[INFO] Панель: http://localhost:' + PORT + '/');
  console.log('[INFO] Загрузка агента: ' + GITHUB_RELEASE_URL);
});
