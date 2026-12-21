// Konfigurasi server Express
import 'dotenv/config';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getBullRedisConfig } from './config/redis.js';
import { getOllamaBaseUrl, ollamaHeaders } from './config/ollama.js';
import { getGeminiModel, hasGemini } from './config/gemini.js';
import { getAgentModel, hasOpenAI } from './config/openai.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Trust reverse proxy (CRA dev proxy & production LB send X-Forwarded-For)
app.set('trust proxy', 1);

// Middleware
app.use(helmet());
app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true
}));

// Rate limiting (keyed by client IP; safe now that trust proxy is on)
const RATE_LIMIT_FILE = path.join(__dirname, '..', 'rate-limit.json');

function loadRateLimitSettings() {
  try {
    if (fs.existsSync(RATE_LIMIT_FILE)) {
      return JSON.parse(fs.readFileSync(RATE_LIMIT_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return {};
}

function createLimiter(settings) {
  if (!settings || settings.enabled === false) return null;
  return rateLimit({
    windowMs: settings.windowMs || 60000,
    max: settings.max === -1 ? 0 : (settings.max || 100),
    keyGenerator: (req) => req.ip,
    message: 'Terlalu banyak permintaan dari IP ini',
    standardHeaders: true,
    legacyHeaders: false,
  });
}

let globalLimiter = createLimiter({ windowMs: 60000, max: 100 });

function reloadRateLimit(allSettings) {
  globalLimiter = createLimiter(allSettings.api);
  console.log(`⚡ Rate-limit reloaded: api=${allSettings.api?.enabled ? allSettings.api.max + '/' + allSettings.api.windowMs + 'ms' : 'off'}`);
}

app.reloadRateLimit = reloadRateLimit;

app.use('/api/', (req, res, next) => {
  if (!globalLimiter) return next();
  globalLimiter(req, res, next);
});

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Redis client
import { createClient } from 'redis';

const redis = createClient({
  url: process.env.REDIS_URL || process.env.REDIS_PRIVATE_URL || process.env.REDIS_PUBLIC_URL || 'redis://localhost:6379',
  password: process.env.REDIS_PASSWORD || undefined,
  socket: {
    reconnectStrategy: (options) => {
      if (options.total_retry_time > 1000 * 60 * 60) {
        return new Error('Redis reconnect time exceeded');
      }
      if (options.errorCount > 10) return new Error('Redis max retries reached');
      return Math.min(options.attempt * 100, 3000);
    }
  }
});

const withTimeout = (promise, ms, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timeout`)), ms))
]);

redis.on('error', (err) => {
  console.error('Redis connection error:', err);
});

redis.on('connect', () => {
  console.log('Connected to Redis');
});

// Health check endpoint
app.get('/health', async (req, res) => {
  const health = {
    timestamp: new Date().toISOString(),
    status: 'ok',
    diagnostic_version: 'health-timeout-v2',
    ai_provider: hasOpenAI() ? 'griphubrouter' : hasGemini() ? 'gemini' : 'ollama',
    chat_model: hasOpenAI() ? getAgentModel() : hasGemini() ? getGeminiModel() : process.env.OLLAMA_AGENT_MODEL || process.env.OLLAMA_MODEL || 'lex-integrity-agent:latest',
    gemini: hasGemini() ? 'configured' : 'not_configured'
  };
  
  try {
    await redis.ping();
    health.redis = 'connected';
  } catch (error) {
    health.redis = 'disconnected';
    health.redis_error = error.message;
  }
  
  try {
    const { sequelize } = await import('./config/database.js');
    await sequelize.authenticate();
    const [results] = await sequelize.query('SELECT COUNT(*) as cnt FROM rules');
    const count = results[0].cnt || 0;
    health.database = 'connected';
    health.rule_count = count;
  } catch (error) {
    health.database = 'disconnected';
    health.database_error = error.message;
  }
  
  // Check Ollama availability (server-side, avoids browser CORS)
  try {
    const ollamaHost = getOllamaBaseUrl();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const ollamaRes = await fetch(`${ollamaHost}/api/tags`, { signal: controller.signal, headers: ollamaHeaders });
    clearTimeout(timeout);
    if (ollamaRes.ok) {
      const tags = await ollamaRes.json();
      health.ollama = 'connected';
      health.ollama_models = (tags.models || []).map(m => m.name);
    } else {
      health.ollama = 'disconnected';
    }
  } catch (error) {
    health.ollama = 'disconnected';
    health.ollama_error = error.message;
  }
  
  // Check Bull queue availability
  try {
    const Bull = (await import('bull')).default;
    const queue = new Bull('rule processing', {
      redis: getBullRedisConfig()
    });
    const [waiting, active, completed, failed] = await withTimeout(
      Promise.all([
        queue.getWaitingCount(),
        queue.getActiveCount(),
        queue.getCompletedCount(),
        queue.getFailedCount()
      ]),
      3000,
      'queue health'
    );
    await queue.close();
    health.queue = 'connected';
    health.queue_stats = { waiting, active, completed, failed };
  } catch (error) {
    health.queue = 'disconnected';
    health.queue_error = error.message;
  }
  
  const statusCode = health.redis === 'connected' && health.database === 'connected' ? 200 : 503;
  res.status(statusCode).json(health);
});

// API Routes
import apiRoutes from './routes/api.js';
app.use('/api', apiRoutes);

// 404 handler (path-less middleware avoids decodeURIComponent on stray
// literal %PUBLIC_URL%/... requests that the CRA proxy may forward)
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint tidak ditemukan' });
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({
    error: err.message || 'Terjadi kesalahan pada server',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});

// Start server
const startServer = async () => {
  try {
    await redis.connect();
    
    // Sync database tables
    const { sequelize } = await import('./models/index.js');
    
    await sequelize.sync();
    const userColumns = [
      'ADD COLUMN IF NOT EXISTS oauth_sub VARCHAR(255) UNIQUE',
      'ADD COLUMN IF NOT EXISTS phone VARCHAR(20)',
      'ADD COLUMN IF NOT EXISTS profile_photo TEXT',
      'ADD COLUMN IF NOT EXISTS profile_photo_size INTEGER DEFAULT 64',
      'ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN DEFAULT false',
      'ADD COLUMN IF NOT EXISTS two_factor_secret VARCHAR(255)',
      'ADD COLUMN IF NOT EXISTS otp_code VARCHAR(64)',
      'ADD COLUMN IF NOT EXISTS otp_expires_at TIMESTAMP',
      'ADD COLUMN IF NOT EXISTS otp_attempts INTEGER DEFAULT 0',
      'ADD COLUMN IF NOT EXISTS otp_sent_at TIMESTAMP',
    ];
    for (const columnSql of userColumns) {
      await sequelize.query(`ALTER TABLE users ${columnSql}`);
    }
    console.log('📊 Database tables synced');
    
    let currentPort = parseInt(PORT, 10) || 3000;
    const maxRetries = 50;
    let server;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        server = await new Promise((resolve, reject) => {
          const s = app.listen(currentPort);
          s.once('listening', () => resolve(s));
          s.once('error', (err) => {
            if (err.code === 'EADDRINUSE') reject(err);
            else reject(err);
          });
        });
        break;
      } catch (err) {
        if (err.code === 'EADDRINUSE') {
          console.log(`Port ${currentPort} dipakai, coba ${currentPort + 1}...`);
          currentPort++;
        } else {
          throw err;
        }
      }
    }
    if (!server) throw new Error(`Gagal cari port kosong setelah ${maxRetries} percobaan`);
    console.log(`Server berjalan di port ${currentPort}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);

    // Scheduler scraping & backup otomatis (konfigurasi: server/scrape-schedule.json)
    const ScheduleService = (await import('./services/ScheduleService.js')).default;
    ScheduleService.init();

    // Naikkan timeout untuk inferensi LLM 14b (bisa sampai 5 menit)
    server.timeout          = 600000; // 10 menit max
    server.keepAliveTimeout = 620000;
    
    // Graceful shutdown
    process.on('SIGTERM', () => {
      console.log('SIGTERM diterima, menghentikan server...');
      ScheduleService.stopAll();
      server.close(() => {
        console.log('Server ditutup');
        redis.quit();
        process.exit(0);
      });
    });
    
  } catch (error) {
    console.error('Gagal memulai server:', error);
    process.exit(1);
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startServer();
}

export { app, startServer };
