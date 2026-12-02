const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// ХРАНИЛИЩЕ В ПАМЯТИ
// ============================================================
const pairs = new Map();
const tokens = new Map();
const commands = new Map();
let cmdId = 1;

// 🆕 ХРАНЕНИЕ СТАТИСТИКИ
const history = {
  hourly: {},      // "2024-01-15 14": { avgCpu, avgRam, maxCpu, maxRam, samples }
  daily: {},       // "2024-01-15": { avgCpu, avgRam, maxCpu, maxRam, samples }
  peaks: {         // Пиковые значения за всё время
    cpu: { value: 0, process: '—', time: null },
    ram: { value: 0, process: '—', time: null },
    disk: { value: 0, process: '—', time: null },
    network: { rx: 0, tx: 0, time: null }
  }
};

// ============================================================
// КОНФИГ ЗАГРУЗКИ АГЕНТА
// ============================================================
const GITHUB_RELEASE_URL = 'https://github.com/Chancick/ChancesStats-Agent/releases/tag/V-1.5.BETA';
const AGENT_VERSION = '2.7.5';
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
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(__dirname));

// ============================================================
// ПОЛУЧЕНИЕ IP
// ============================================================
function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim()
    || req.headers['x-real-ip']
    || req.socket.remoteAddress
    || '—';
}

// ============================================================
// ОПРЕДЕЛЕНИЕ БРАУЗЕРА / ОС / ТИПА УСТРОЙСТВА
// ============================================================
function parseClientInfo(ua) {
  if (!ua) return { browser: '—', os: '—', device: 'ПК' };

  let browser = '—';
  if (ua.includes('YaBrowser/')) browser = 'Яндекс';
  else if (ua.includes('Edg/')) browser = 'Edge';
  else if (ua.includes('OPR/') || ua.includes('Opera')) browser = 'Opera';
  else if (ua.includes('Firefox/')) browser = 'Firefox';
  else if (ua.includes('Chrome/')) browser = 'Chrome';
  else if (ua.includes('Safari/') && !ua.includes('Chrome')) browser = 'Safari';

  let os = '—';
  if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Mac OS')) os = 'macOS';
  else if (ua.includes('Linux') && !ua.includes('Android')) os = 'Linux';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';

  let device = 'ПК';
  if (/Android|iPhone|iPod|Mobile/i.test(ua)) device = 'Мобильный';
  else if (/iPad|Tablet/i.test(ua)) device = 'Планшет';

  return { browser, os, device };
}

// ============================================================
// ОПРЕДЕЛЕНИЕ ГОРОДА ПО IP
// ============================================================
const cityCache = new Map();
async function getCityByIp(ip) {
  if (ip === '—' || ip === '127.0.0.1' || ip === '::1' ||
      ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) {
    return 'Локально';
  }
  if (cityCache.has(ip)) return cityCache.get(ip);
  try {
    const res = await fetch(`http://ip-api.com/json/${ip}?fields=city`, {
      signal: AbortSignal.timeout(3000)
    });
    const data = await res.json();
    const city = data.city || '—';
    cityCache.set(ip, city);
    return city;
  } catch (e) {
    return '—';
  }
}

// ============================================================
// 🆕 ОБНОВЛЕНИЕ СТАТИСТИКИ (вызывается при каждом срезе)
// ============================================================
function updateHistory(token, stats) {
  if (!stats || !stats.processes) return;
  
  const now = new Date();
  const hourKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}`;
  const dayKey = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
  
  // Находим топ-процесс по CPU и RAM
  let topCpuProc = { name: '—', cpu: 0 };
  let topRamProc = { name: '—', ram: 0 };
  stats.processes.forEach(p => {
    if (p.cpu > topCpuProc.cpu) topCpuProc = { name: p.name, cpu: p.cpu };
    if (p.ram > topRamProc.ram) topRamProc = { name: p.name, ram: p.ram };
  });
  
  // Почасовая статистика
  if (!history.hourly[hourKey]) {
    history.hourly[hourKey] = { avgCpu: 0, avgRam: 0, maxCpu: 0, maxRam: 0, samples: 0, topCpuProc: '—', topRamProc: '—' };
  }
  const h = history.hourly[hourKey];
  h.avgCpu = (h.avgCpu * h.samples + stats.cpu) / (h.samples + 1);
  h.avgRam = (h.avgRam * h.samples + stats.ram.used) / (h.samples + 1);
  h.maxCpu = Math.max(h.maxCpu, stats.cpu);
  h.maxRam = Math.max(h.maxRam, stats.ram.used);
  h.samples++;
  if (topCpuProc.cpu > 0) h.topCpuProc = topCpuProc.name;
  if (topRamProc.ram > 0) h.topRamProc = topRamProc.name;
  
  // Дневная статистика
  if (!history.daily[dayKey]) {
    history.daily[dayKey] = { avgCpu: 0, avgRam: 0, maxCpu: 0, maxRam: 0, samples: 0, peakCpuProc: '—', peakRamProc: '—' };
  }
  const d = history.daily[dayKey];
  d.avgCpu = (d.avgCpu * d.samples + stats.cpu) / (d.samples + 1);
  d.avgRam = (d.avgRam * d.samples + stats.ram.used) / (d.samples + 1);
  d.maxCpu = Math.max(d.maxCpu, stats.cpu);
  d.maxRam = Math.max(d.maxRam, stats.ram.used);
  d.samples++;
  if (topCpuProc.cpu > d.maxCpu * 0.9) d.peakCpuProc = topCpuProc.name;
  if (topRamProc.ram > d.maxRam * 0.9) d.peakRamProc = topRamProc.name;
  
  // Глобальные пики
  if (stats.cpu > history.peaks.cpu.value) {
    history.peaks.cpu = { value: stats.cpu, process: topCpuProc.name, time: now.toISOString() };
  }
  if (stats.ram.used > history.peaks.ram.value) {
    history.peaks.ram = { value: stats.ram.used, process: topRamProc.name, time: now.toISOString() };
  }
  if (stats.disk && stats.disk.used > history.peaks.disk.value) {
    history.peaks.disk = { value: stats.disk.used, process: 'Система', time: now.toISOString() };
  }
  if (stats.network) {
    if (stats.network.rxSpeed > history.peaks.network.rx) {
      history.peaks.network.rx = stats.network.rxSpeed;
      history.peaks.network.time = now.toISOString();
    }
    if (stats.network.txSpeed > history.peaks.network.tx) {
      history.peaks.network.tx = stats.network.txSpeed;
    }
  }
}

// ============================================================
// ОЧИСТКА СТАРЫХ ДАННЫХ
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
  
  // 🆕 Очистка старой статистики (старше 30 дней)
  const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
  Object.keys(history.hourly).forEach(key => {
    const keyDate = new Date(key + ':00:00');
    if (keyDate.getTime() < thirtyDaysAgo) delete history.hourly[key];
  });
  Object.keys(history.daily).forEach(key => {
    const keyDate = new Date(key + 'T00:00:00');
    if (keyDate.getTime() < thirtyDaysAgo) delete history.daily[key];
  });
  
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

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/health', (req, res) => {
  log('GET', '/api/health', 200);
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: Date.now(),
    pairs: pairs.size,
    tokens: tokens.size,
    commands: commands.size,
    historyHours: Object.keys(history.hourly).length,
    historyDays: Object.keys(history.daily).length
  });
});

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

// 🆕 ЭНДПОИНТ СТАТИСТИКИ
app.get('/api/history', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Нет доступа' });
  }
  
  const period = req.query.period || 'day'; // day, week, month, all
  const now = new Date();
  let filteredHourly = {};
  let filteredDaily = {};
  
  if (period === 'day') {
    const today = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
    Object.keys(history.hourly).forEach(key => {
      if (key.startsWith(today)) filteredHourly[key] = history.hourly[key];
    });
    filteredDaily = { [today]: history.daily[today] || null };
  } else if (period === 'week') {
    const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
    Object.keys(history.hourly).forEach(key => {
      const keyDate = new Date(key + ':00:00');
      if (keyDate >= weekAgo) filteredHourly[key] = history.hourly[key];
    });
    Object.keys(history.daily).forEach(key => {
      const keyDate = new Date(key + 'T00:00:00');
      if (keyDate >= weekAgo) filteredDaily[key] = history.daily[key];
    });
  } else if (period === 'month') {
    const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
    Object.keys(history.hourly).forEach(key => {
      const keyDate = new Date(key + ':00:00');
      if (keyDate >= monthAgo) filteredHourly[key] = history.hourly[key];
    });
    Object.keys(history.daily).forEach(key => {
      const keyDate = new Date(key + 'T00:00:00');
      if (keyDate >= monthAgo) filteredDaily[key] = history.daily[key];
    });
  } else {
    filteredHourly = history.hourly;
    filteredDaily = history.daily;
  }
  
  res.json({
    hourly: filteredHourly,
    daily: filteredDaily,
    peaks: history.peaks,
    period
  });
});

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

app.get('/api/pair/status', (req, res) => {
  const code = String(req.query.code || '');
  const p = pairs.get(code);

  if (!p) return res.json({ status: 'not_found' });
  if (p.confirmed && p.token) return res.json({ status: 'confirmed', token: p.token });

  res.json({ status: 'pending' });
});

app.post('/api/confirm', (req, res) => {
  const code = String(req.body.code || '').trim();

  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ status: 'error', message: 'Код должен содержать ровно 6 цифр' });
  }

  const p = pairs.get(code);

  if (!p) {
    return res.status(400).json({ status: 'error', message: 'Код не найден или истёк' });
  }
  if (p.confirmed) {
    return res.status(400).json({ status: 'error', message: 'Код уже использован' });
  }

  const token = generateToken();
  p.token = token;
  p.confirmed = true;

  const ip = getClientIp(req);
  tokens.set(token, {
    code,
    hostname: p.hostname,
    stats: null,
    lastSeen: Date.now(),
    firstSeen: Date.now(),
    createdAt: Date.now(),
    ip,
    userAgent: req.headers['user-agent'] || '—',
    clientInfo: parseClientInfo(req.headers['user-agent']),
    city: '—'
  });
  commands.set(token, []);

  getCityByIp(ip).then(city => {
    if (tokens.has(token)) tokens.get(token).city = city;
  });

  res.json({ status: 'ok', token, hostname: p.hostname });
});

app.post('/api/stats', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const d = tokens.get(token);
  d.stats = req.body;
  d.hostname = (req.body && req.body.hostname) || d.hostname;
  d.lastSeen = Date.now();

  // 🆕 Обновляем статистику
  updateHistory(token, req.body);

  const newIp = getClientIp(req);
  if (newIp !== d.ip) {
    d.ip = newIp;
    getCityByIp(newIp).then(city => { if (tokens.has(token)) tokens.get(token).city = city; });
  }
  if (req.headers['user-agent']) {
    d.userAgent = req.headers['user-agent'];
    d.clientInfo = parseClientInfo(req.headers['user-agent']);
  }

  res.json({ status: 'ok', received: true });
});

app.get('/api/stats', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const d = tokens.get(token);
  d.lastSeen = Date.now();

  if (!d.stats) {
    return res.json({ status: 'waiting', message: 'Агент ещё не прислал данные' });
  }

  res.json(d.stats);
});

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
    os: d.stats ? d.stats.os : '—',
    arch: d.stats ? d.stats.arch : '—',
    lastSeen: d.lastSeen,
    firstSeen: d.firstSeen || d.createdAt,
    hasStats: !!d.stats,
    online: now - d.lastSeen < 60000,
    ip: d.ip || '—',
    browser: (d.clientInfo && d.clientInfo.browser) || '—',
    clientOs: (d.clientInfo && d.clientInfo.os) || '—',
    device: (d.clientInfo && d.clientInfo.device) || 'ПК',
    city: d.city || '—',
    userAgent: (d.userAgent || '—').slice(0, 120)
  }));

  res.json(devices);
});

app.get('/api/clients', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Нет доступа' });
  }

  const d = tokens.get(token);
  const clients = [];

  if (d) {
    clients.push({
      token: token,
      ip: d.ip || '—',
      browser: (d.clientInfo && d.clientInfo.browser) || '—',
      clientOs: (d.clientInfo && d.clientInfo.os) || '—',
      device: (d.clientInfo && d.clientInfo.device) || 'ПК',
      city: d.city || '—',
      userAgent: (d.userAgent || '—').slice(0, 200),
      firstSeen: d.firstSeen || d.createdAt,
      lastSeen: d.lastSeen,
      hostname: d.hostname,
      online: Date.now() - d.lastSeen < 60000,
      isCurrent: true
    });
  }

  res.json(clients);
});

app.post('/api/command', (req, res) => {
  const token = getAuth(req);
  if (!token || !tokens.has(token)) {
    return res.status(401).json({ status: 'error', message: 'Устройство не привязано' });
  }

  const cmd = String(req.body.cmd || '');
  const message = req.body.message || null;
  const allowed = ['shutdown', 'restart', 'sleep', 'lock', 'ping', 'custom', 'notify', 'wake', 'dnd_on', 'dnd_off'];
  const isTimer = /^timer:\d+$/.test(cmd);

  if (allowed.indexOf(cmd) < 0 && !isTimer) {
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

  res.json({ status: 'ok', id: item.id });
});

app.get('/api/commands', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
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
  console.log('║   ChanceS Stats API Server v1.2.0        ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║   Порт: ${String(PORT).padEnd(33)}║`);
  console.log(`║   Адрес: http://localhost:${PORT}          ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log('[READY] Сервер запущен и готов принимать подключения');
  console.log('[INFO] Панель: http://localhost:' + PORT + '/');
  console.log('[INFO] Загрузка агента: ' + GITHUB_RELEASE_URL);
  console.log('[INFO] Команды: shutdown, restart, sleep, lock, ping, custom, notify, wake, dnd_on, dnd_off, timer:<сек>');
  console.log('[INFO] Эндпоинты: /api/health, /api/download, /api/pair, /api/confirm, /api/stats, /api/devices, /api/clients, /api/command, /api/commands, /api/unpair, /api/history');
});
