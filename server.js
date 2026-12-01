// ============================================================
// ChanceS Stats API Server — оптимизированная версия с очередью команд
// ============================================================

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// === MIDDLEWARE ===
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
// Убедитесь, что index.html лежит в той же директории, что и этот файл!
app.use(express.static(path.join(__dirname)));

// === ХРАНИЛИЩЕ В ПАМЯТИ ===
const pairs = new Map();       // код привязки -> данные
const tokens = new Map();      // токен -> данные сессии
const commands = new Map();    // токен -> МАССИВ команд (очередь)
let cmdIdCounter = 1;

// === ОЧИСТКА: Старые коды привязки (> 5 минут) ===
setInterval(() => {
  const now = Date.now();
  let cleanedPairs = 0;
  for (const [code, data] of pairs) {
    if (now - data.createdAt > 5 * 60 * 1000) {
      pairs.delete(code);
      cleanedPairs++;
    }
  }
  if (cleanedPairs > 0) console.log(`[CLEAN] Удалено ${cleanedPairs} устаревших кодов`);
}, 10 * 60 * 1000);

// === ОЧИСТКА: Неактивные токены (> 24 часов без активности) ===
setInterval(() => {
  const now = Date.now();
  let cleanedTokens = 0;
  for (const [token, data] of tokens) {
    if (now - data.lastSeen > 24 * 60 * 60 * 1000) {
      tokens.delete(token);
      commands.delete(token);
      cleanedTokens++;
    }
  }
  if (cleanedTokens > 0) console.log(`[CLEAN] Удалено ${cleanedTokens} неактивных сессий`);
}, 60 * 60 * 1000); // Проверка раз в час

// === ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ===
function generateToken() {
  return 'tok_' + crypto.randomBytes(16).toString('hex');
}

function isAuthenticated(req, res) {
  const token = req.headers['x-pair-token'] || req.query.token;
  if (!token || !tokens.has(token)) {
    res.status(401).json({ error: 'Unauthorized', message: 'Неверный или отсутствующий токен' });
    return null;
  }
  return token;
}

function log(method, url, status, extra = '') {
  console.log(`[${new Date().toLocaleTimeString('ru-RU')}] ${method} ${url} -> ${status} ${extra}`);
}

// ============================================================
// ЭНДПОИНТЫ
// ============================================================

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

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

// 1. Агент регистрирует код
app.post('/api/pair', (req, res) => {
  const { code, hostname } = req.body;
  if (!code || String(code).length !== 6 || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Invalid code', message: 'Код должен быть 6 цифр' });
  }

  const codeStr = String(code);
  if (pairs.has(codeStr)) {
    const existing = pairs.get(codeStr);
    existing.hostname = hostname || existing.hostname;
    existing.createdAt = Date.now();
    return res.json({ status: 'ok', message: 'Код обновлён' });
  }

  pairs.set(codeStr, { code: codeStr, hostname: hostname || 'unknown', token: null, confirmed: false, createdAt: Date.now() });
  log('POST', '/api/pair', 200, `(код ${codeStr})`);
  res.json({ status: 'ok', code: codeStr });
});

// 2. Агент проверяет статус кода
app.get('/api/pair/status', (req, res) => {
  const code = String(req.query.code || '');
  const p = pairs.get(code);

  if (!p) return res.json({ status: 'not_found' });
  if (p.confirmed && p.token) return res.json({ status: 'confirmed', token: p.token });
  
  res.json({ status: 'pending' });
});

// 3. Сайт подтверждает код → выдаёт токен
app.post('/api/confirm', (req, res) => {
  const { code } = req.body;
  if (!code) return res.status(400).json({ status: 'error', message: 'Код не указан' });

  const p = pairs.get(String(code));
  if (!p) return res.status(400).json({ status: 'error', message: 'Неверный код' });
  if (p.confirmed) return res.status(400).json({ status: 'error', message: 'Код уже использован' });

  const token = generateToken();
  p.token = token;
  p.confirmed = true;

  tokens.set(token, { code: String(code), hostname: p.hostname, stats: null, lastSeen: Date.now(), createdAt: Date.now() });
  commands.set(token, []); // Инициализируем пустую очередь команд

  log('POST', '/api/confirm', 200, `(код ${code} -> токен)`);
  res.json({ status: 'ok', token: token, hostname: p.hostname });
});

// 4. Агент отправляет статистику
app.post('/api/stats', (req, res) => {
  const token = req.headers['x-pair-token'];
  if (!token || !tokens.has(token)) return res.status(401).json({ error: 'Unauthorized' });

  const t = tokens.get(token);
  t.stats = req.body;
  t.lastSeen = Date.now();
  
  res.json({ status: 'ok', received: true });
});

// 5. Сайт читает статистику
app.get('/api/stats', (req, res) => {
  const token = req.query.token || req.headers['x-pair-token'];
  if (!token || !tokens.has(token)) return res.json({ error: 'No data yet' });

  const t = tokens.get(token);
  t.lastSeen = Date.now();
  res.json(t.stats || { message: 'Ожидание первых данных...' });
});

// 6. Список устройств
app.get('/api/devices', (req, res) => {
  const token = req.query.token || req.headers['x-pair-token'];
  if (!token || !tokens.has(token)) return res.status(401).json({ error: 'Unauthorized' });

  const devices = [];
  for (const [tok, data] of tokens) {
    devices.push({
      token: tok,
      hostname: data.hostname,
      lastSeen: data.lastSeen,
      online: (Date.now() - data.lastSeen) < 60000 // Онлайн, если был активен минуту назад
    });
  }
  res.json(devices);
});

// 7. Сайт отправляет команду (теперь в очередь!)
app.post('/api/command', (req, res) => {
  const token = req.headers['x-pair-token'];
  if (!token || !tokens.has(token)) return res.status(401).json({ error: 'Unauthorized' });

  const { cmd, message } = req.body;
  if (!cmd) return res.status(400).json({ error: 'No command' });

  const allowed = ['shutdown', 'restart', 'sleep', 'lock', 'ping', 'custom'];
  const isTimer = /^timer:\d+$/.test(cmd); // Строгая проверка: timer: и только цифры

  if (!allowed.includes(cmd) && !isTimer) {
    return res.status(400).json({ error: 'Unknown command' });
  }

  // Добавляем команду в очередь, а не перезаписываем
  if (!commands.has(token)) commands.set(token, []);
  const cmdObj = { id: cmdIdCounter++, cmd, message: message || null, createdAt: Date.now() };
  commands.get(token).push(cmdObj);

  log('POST', '/api/command', 200, `(в очередь: ${cmd})`);
  res.json({ status: 'ok', id: cmdObj.id });
});

// 8. Агент забирает команду (извлекает первую из очереди)
app.get('/api/commands', (req, res) => {
  const token = req.query.token;
  if (!token || !commands.has(token) || commands.get(token).length === 0) {
    return res.json({}); // Пусто, команд нет
  }

  const queue = commands.get(token);
  const cmd = queue.shift(); // Берем первую и удаляем из массива
  
  if (queue.length === 0) commands.delete(token); // Если очередь пуста, удаляем ключ

  log('GET', '/api/commands', 200, `(выдана: ${cmd.cmd})`);
  res.json(cmd);
});

// 9. Агент подтверждает выполнение (для логов)
app.post('/api/commands/ack', (req, res) => {
  const { token, id } = req.body;
  if (token && tokens.has(token)) {
    log('POST', '/api/commands/ack', 200, `(id ${id || 'unknown'} для ${tokens.get(token).hostname})`);
  }
  res.json({ status: 'ok' });
});

// 10. Отвязка устройства
app.post('/api/unpair', (req, res) => {
  const token = req.headers['x-pair-token'] || (req.body && req.body.token);
  if (!token || !tokens.has(token)) return res.status(400).json({ status: 'error', message: 'Токен не найден' });

  const data = tokens.get(token);
  if (data.code && pairs.has(data.code)) pairs.delete(data.code);
  
  tokens.delete(token);
  commands.delete(token);

  log('POST', '/api/unpair', 200, `(устройство ${data.hostname} отвязано)`);
  res.json({ status: 'ok', message: 'Устройство отвязано' });
});

// === ОБРАБОТКА 404 И 500 ===
app.use((req, res) => {
  log(req.method, req.url, 404);
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  console.error('[ERROR]', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

// === ЗАПУСК ===
app.listen(PORT, () => {
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║   ChanceS Stats API Server v1.1.0        ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║   Порт: ${String(PORT).padEnd(33)}║`);
  console.log(`║   Режим: ${process.env.NODE_ENV === 'production' ? 'Production' : 'Development'} ${' '.repeat(22)}║`);
  console.log('╚══════════════════════════════════════════╝\n');
});
