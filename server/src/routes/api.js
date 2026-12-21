import express from 'express';
import { Op } from 'sequelize';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import nodemailer from 'nodemailer';
import { exec, fork } from 'child_process';
import Bull from 'bull';
import * as cheerio from 'cheerio';
import { TOTP } from 'otplib';
import QRCode from 'qrcode';

// otplib v13 tidak lagi menyediakan singleton `authenticator`; bungkus kelas TOTP
// agar API lama (generateSecret / keyuri / verify) tetap berfungsi.
const otpTotp = new TOTP();
const authenticator = {
  generateSecret: () => otpTotp.generateSecret(),
  keyuri: (label, issuer, secret) => otpTotp.toURI({ label, issuer, secret }),
  verify: async ({ token, secret }) => Boolean(await otpTotp.verify({ token, secret })),
};

import twilio from 'twilio';
import { sequelize, Rule, User, Role, Analytics } from '../models/index.js';
import scrapeLock from '../utils/scrapeLock.js';
import { generateToken, authenticateToken, authenticateTokenOrService, requireRole } from '../middleware/auth.js';
import CacheService from '../services/CacheService.js';
import BackupService from '../services/BackupService.js';
import ScheduleService from '../services/ScheduleService.js';
import CrawlerService from '../services/CrawlerService.js';
import { politeFetch } from '../utils/crawlerPolicy.js';
import { getBullRedisConfig } from '../config/redis.js';
import { fetchOllama } from '../config/ollama.js';
import { generateGeminiResponse, getGeminiModel, hasGemini } from '../config/gemini.js';
import { generateOpenAIResponse, getAgentModel, hasOpenAI } from '../config/openai.js';
import { selectAgentSystemPrompt } from '../config/prompts.js';
import { buildHierarchy } from '../utils/hierarchy.js';
import { chunkByPasal, extractPasalReferences } from '../utils/chunking.js';
import { analyzeRegulatoryCompliance, getAgentStatus, analyzeMultiHopCompliance } from '../controllers/aiController.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const KPU_PERATURAN_URL = 'https://jdih.kpu.go.id/peraturan-kpu';

function toNumber(value) {
  return parseInt(String(value || '').replace(/[^\d]/g, ''), 10) || 0;
}

const ARTICLE_STOPWORDS = new Set([
  'yang', 'dan', 'atau', 'dengan', 'untuk', 'dalam', 'pada', 'dari', 'oleh', 'atas', 'ini', 'itu',
  'adalah', 'sebagai', 'kepada', 'dapat', 'harus', 'wajib', 'tidak', 'karena', 'terhadap', 'secara',
  'peraturan', 'pasal', 'ayat', 'huruf', 'nomor', 'tahun', 'tentang', 'serta', 'bagi', 'setiap'
]);

const SENSITIVE_LEGAL_TOPICS = [
  {
    name: 'Keabsahan ijazah dan dokumen pendidikan',
    patterns: [
      /ijazah/i,
      /dokumen\s+pendidikan/i,
      /keabsahan\s+dokumen/i,
      /riwayat\s+pendidikan/i,
      /gelar\s+akademik/i,
      /surat\s+palsu/i,
      /keterangan\s+palsu/i,
      /pemalsuan/i
    ],
    terms: [
      'ijazah',
      'dokumen pendidikan',
      'keabsahan dokumen',
      'riwayat pendidikan',
      'gelar akademik',
      'surat palsu',
      'keterangan palsu',
      'pemalsuan'
    ]
  }
];

function tokenizeLegalText(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 3 && !ARTICLE_STOPWORDS.has(word));
}

function detectSensitiveTopicSignals(rule) {
  const haystack = `${rule.title || ''}\n${rule.content || ''}\n${rule.category || ''}`.toLowerCase();
  return SENSITIVE_LEGAL_TOPICS
    .filter((topic) => topic.patterns.some((pattern) => pattern.test(haystack)))
    .flatMap((topic) => topic.terms);
}

function articleFindingsForRule(rule) {
  const signals = [
    ...(Array.isArray(rule.loopholes) ? rule.loopholes : []),
    ...(Array.isArray(rule.impacts) ? rule.impacts : []),
    ...detectSensitiveTopicSignals(rule)
  ];
  const signalTokens = new Set(tokenizeLegalText(signals.join(' ')));
  const chunks = chunkByPasal(rule.content || '', { maxChunkSize: 2200, includeContext: false });

  if (!chunks.length) return [];

  return chunks
    .map((chunk, index) => {
      const tokens = tokenizeLegalText(chunk.text);
      const matched = [...new Set(tokens.filter((token) => signalTokens.has(token)))].slice(0, 10);
      const refs = extractPasalReferences(chunk.text);
      const score = matched.length + refs.length * 0.25;
      return {
        id: `${rule.rule_code || rule.id}-${index}`,
        article: chunk.metadata?.pasal || refs[0] || `Bagian ${index + 1}`,
        heading: chunk.metadata?.headingPath || chunk.metadata?.pasal || refs[0] || `Bagian ${index + 1}`,
        excerpt: chunk.text.slice(0, 900),
        matched_terms: matched,
        referenced_articles: refs,
        relevance_score: Number(score.toFixed(2))
      };
    })
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .slice(0, 8);
}

function parseKpuDate(code) {
  const year = String(code || '').match(/Tahun\s+(\d{4})/i)?.[1];
  return year ? `${year}-01-01` : null;
}

async function scrapeKpuPeraturan() {
  const response = await politeFetch(KPU_PERATURAN_URL, {
    headers: {
      'Accept': 'text/html,application/xhtml+xml',
    },
  });
  if (!response.ok) throw new Error(`KPU HTTP ${response.status}`);

  const html = await response.text();
  const $ = cheerio.load(html);
  const seen = new Set();
  const rows = [];

  $('a[href*="/peraturan-kpu/detail/"]').each((_, element) => {
    const link = $(element);
    const code = link.text().replace(/\s+/g, ' ').trim();
    const href = link.attr('href');
    if (!code || !href || seen.has(href)) return;

    const box = link.closest('.col-md-12, article, .card, .row');
    const boxText = box.text().replace(/\s+/g, ' ').trim();
    const title = (box.find('.terbaru__subtitle').first().text() || boxText.match(/Peraturan Komisi Pemilihan Umum[^]+?(?=Dilihat|Unduh|$)/i)?.[0] || '').replace(/\s+/g, ' ').trim();
    if (!title) return;

    const stats = boxText.match(/Dilihat\s*:?\s*([\d.,]+)(?:\s*Unduh\s*:?\s*([\d.,]+))?/i);
    seen.add(href);
    rows.push({
      rule_code: `KPU-${code.replace(/\s+/g, '-')}`,
      title: title.slice(0, 497),
      regime: 'Komisi Pemilihan Umum',
      category: 'Peraturan KPU',
      content: `Nomor: ${code}`,
      is_active: true,
      publish_date: parseKpuDate(code),
      source: 'jdih.kpu.go.id',
      source_url: href.startsWith('http') ? href : new URL(href, KPU_PERATURAN_URL).toString(),
      view_count: toNumber(stats?.[1]),
      download_count: toNumber(stats?.[2]),
      processed_at: new Date().toISOString(),
      processed_by: 'scraper-kpu-jdih',
      processing_method: 'scrape',
    });
  });

  const deduped = Array.from(new Map(rows.map(row => [row.rule_code, row])).values());
  if (deduped.length) {
    await Rule.bulkCreate(deduped, {
      updateOnDuplicate: ['title', 'regime', 'category', 'content', 'is_active', 'publish_date', 'source_url', 'view_count', 'download_count', 'processed_at', 'processed_by', 'processing_method'],
      validate: false,
    });
  }

  return deduped;
}

const RATE_LIMIT_FILE = path.join(__dirname, '..', '..', 'rate-limit.json');

const formatLockError = (endpoint, lock) => ({
  success: false,
  error: `Scraping untuk "${endpoint}" sedang berjalan${lock.started_at ? ` (sejak ${lock.started_at})` : ''}. Tunggu hingga proses selesai.`,
  data: { endpoint, started_at: lock.started_at || null, retry_after_seconds: lock.ttl || null }
});

const router = express.Router();

const ROLE_PERMISSIONS = [
  'view_dashboard',
  'view_rules',
  'create_rules',
  'edit_rules',
  'delete_rules',
  'analyze_rules',
  'export_data',
  'manage_backup',
  'manage_users',
  'manage_roles'
];

const DEFAULT_ROLES = {
  superadmin: ROLE_PERMISSIONS,
  admin: ROLE_PERMISSIONS,
  analyst: ['view_dashboard', 'view_rules', 'create_rules', 'edit_rules', 'analyze_rules', 'export_data'],
  user: ['view_dashboard', 'view_rules', 'analyze_rules', 'export_data']
};

// GET /api/rules - Get all rules with pagination and filters
router.get('/rules', async (req, res) => {
  try {
    const { search, regime, category, number, year, limit = 20, page = 1 } = req.query;
    
    // Build where clause
    const where = {};
    const andFilters = [];
    if (search) {
      andFilters.push({ [Op.or]: [
        { title: { [Op.iLike]: `%${search}%` } },
        { content: { [Op.iLike]: `%${search}%` } },
        { rule_code: { [Op.iLike]: `%${search}%` } }
      ] });
    }
    if (regime) where.regime = regime;
    if (category) where.category = category;
    if (number) {
      andFilters.push({ [Op.or]: [
        { rule_code: { [Op.iLike]: `%${number}%` } },
        { title: { [Op.iLike]: `%Nomor%${number}%` } },
        { content: { [Op.iLike]: `%Nomor%${number}%` } }
      ] });
    }
    if (year) {
      andFilters.push({ [Op.or]: [
        { publish_date: { [Op.gte]: `${year}-01-01`, [Op.lte]: `${year}-12-31` } },
        { rule_code: { [Op.iLike]: `%${year}%` } },
        { title: { [Op.iLike]: `%${year}%` } },
        { content: { [Op.iLike]: `%${year}%` } }
      ] });
    }
    if (andFilters.length > 0) where[Op.and] = andFilters;
    if (req.query.is_active !== undefined) where.is_active = req.query.is_active === 'true';
    
    // Pagination
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const limitNum = parseInt(limit);
    
    // Execute query
    const { count, rows: rules } = await Rule.findAndCountAll({
      where,
      order: [['created_at', 'DESC'], ['id', 'DESC']],
      offset,
      limit: limitNum
    });
    
    res.json({
      success: true,
      data: rules,
      pagination: {
        page: parseInt(page),
        limit: limitNum,
        total: count,
        pages: Math.ceil(count / limitNum)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/rules/:rule_code - Get rule by rule_code
router.get('/rules/:rule_code', async (req, res) => {
  try {
    const { rule_code } = req.params;
    
    const rule = await Rule.findOne({ where: { rule_code } });
    if (!rule) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }
    
    // Increment view count and update last viewed
    await Rule.update(
      { view_count: rule.view_count + 1, last_viewed: new Date() },
      { where: { rule_code } }
    );
    
    res.json({
      success: true,
      data: rule
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// POST /api/rules - Create new rule (async processing)
router.post('/rules', authenticateToken, async (req, res) => {
  try {
    const ruleData = req.body;
    
    // Validasi data wajib
    if (!ruleData.rule_code || !ruleData.title || !ruleData.content) {
      return res.status(400).json({
        success: false,
        error: 'Field wajib (rule_code, title, content) harus diisi'
      });
    }
    
    // Check if rule already exists
    const existingRule = await Rule.findOne({ where: { rule_code: ruleData.rule_code } });
    if (existingRule) {
      return res.status(409).json({
        success: false,
        error: 'Peraturan dengan rule_code ini sudah ada'
      });
    }
    
    // Create new rule
    const newRule = await Rule.create({
      rule_code: ruleData.rule_code,
      title: ruleData.title,
      regime: ruleData.regime || 'Lainnya',
      category: ruleData.category || 'Lainnya',
      content: ruleData.content,
      loopholes: ruleData.loopholes || [],
      impacts: ruleData.impacts || [],
      sanctions: ruleData.sanctions || { administrative: '', criminal: '' },
      publish_date: ruleData.publish_date || null,
      source: ruleData.source || null,
      pdf_url: ruleData.pdf_url || null
    });
    
    res.status(201).json({
      success: true,
      message: 'Peraturan berhasil dibuat',
      data: newRule
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// PUT /api/rules/:rule_code - Update rule
router.put('/rules/:rule_code', authenticateToken, async (req, res) => {
  try {
    const { rule_code } = req.params;
    const updates = req.body;
    
    // Remove fields that shouldn't be updated via this route
    delete updates.id;
    delete updates.rule_code;
    delete updates.created_at;
    
    const [affectedRows] = await Rule.update(
      { ...updates, updated_at: new Date() },
      { where: { rule_code } }
    );
    
    if (affectedRows === 0) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }
    
    const updatedRule = await Rule.findOne({ where: { rule_code } });
    
    res.json({
      success: true,
      data: updatedRule
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// DELETE /api/rules/:rule_code - Delete rule
router.delete('/rules/:rule_code', authenticateToken, async (req, res) => {
  try {
    const { rule_code } = req.params;
    
    const deletedCount = await Rule.destroy({ where: { rule_code } });
    if (deletedCount === 0) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }
    
    res.json({
      success: true,
      message: 'Peraturan berhasil dihapus'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/rules/analytics/overview - Get analytics overview
router.get('/rules/analytics/overview', async (req, res) => {
  try {
    const totalRules = await Rule.count();
    
    const rulesByRegime = await Rule.findAll({
      attributes: ['regime', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
      group: ['regime'],
      raw: true
    });
    
    const rulesByCategory = await Rule.findAll({
      attributes: ['category', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
      group: ['category'],
      raw: true
    });
    
    const avgViewsResult = await Rule.findOne({
      attributes: [[sequelize.fn('AVG', sequelize.col('view_count')), 'avgViews']],
      raw: true
    });
    
    const avgLoopholesByCategory = await Rule.findAll({
      attributes: [
        'category',
        [sequelize.fn('AVG', sequelize.fn('jsonb_array_length', sequelize.col('loopholes'))), 'avgLoopholes']
      ],
      group: ['category'],
      raw: true
    });
    
    // Get 10 most recent rules for "Peraturan Terbaru"
    const recentRules = await Rule.findAll({
      attributes: ['rule_code', 'title', 'category', 'regime', 'publish_date', 'view_count', 'is_active'],
      order: [['created_at', 'DESC']],
      limit: 10,
      raw: true
    });

    const recentTimeline = await Rule.findAll({
      attributes: ['regime', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
      where: { regime: { [Op.ne]: null } },
      group: ['regime'],
      order: [[sequelize.col('count'), 'DESC']],
      raw: true
    });

    const criticalCount = await Rule.findAll({
      attributes: ['regime', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
      where: sequelize.literal(`jsonb_array_length("loopholes") > 0`),
      group: ['regime'],
      raw: true
    });

    res.json({
      success: true,
      data: {
        total_rules: totalRules,
        latest_regime: recentRules[0]?.regime || recentTimeline[0]?.regime || '-',
        critical_loopholes: criticalCount.reduce((s, r) => s + parseInt(r.count || 0), 0),
        regime_timeline: recentTimeline.map(r => ({ name: r.regime, value: parseInt(r.count || 0) })),
        category_distribution: rulesByCategory.map(r => ({ name: r.category, value: parseInt(r.count || 0) })),
        recent_rules: recentRules
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/rules/:rule_code/hierarchy - Perbandingan hierarki turunan peraturan
// antar jenjang JDIH (internasional → nasional → provinsi → kabupaten/kota)
router.get('/rules/:rule_code/hierarchy', async (req, res) => {
  try {
    const { rule_code } = req.params;
    const rule = await Rule.findOne({ where: { rule_code }, raw: true });
    if (!rule) {
      return res.status(404).json({ success: false, error: 'Peraturan tidak ditemukan' });
    }

    const allRules = await Rule.findAll({
      attributes: ['id', 'title', 'rule_code', 'regime', 'category', 'loopholes',
        'publish_date', 'source', 'derived_rules', 'processed_at'],
      raw: true
    });

    res.json({ success: true, data: buildHierarchy(rule, allRules) });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/rules/search/suggestions - Get search suggestions
router.get('/rules/search/suggestions', async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.length < 2) {
      return res.json({
        success: true,
        data: []
      });
    }
    
    const suggestions = await Rule.findAll({
      attributes: ['id', 'title', 'rule_code', 'regime', 'category'],
      where: {
        [Op.or]: [
          { title: { [Op.iLike]: `%${q}%` } },
          { rule_code: { [Op.iLike]: `%${q}%` } }
        ]
      },
      order: [['title', 'ASC']],
      limit: 10,
      raw: true
    });
    
    res.json({
      success: true,
      data: suggestions
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// POST /api/chat - Chat with local lex-integrity-agent LLM
router.post('/chat', authenticateToken, async (req, res) => {
  try {
    const { message, rule_id, rule_code, rule_title, history = [] } = req.body;
    
    if (!message) {
      return res.status(400).json({
        success: false,
        error: 'Pesan wajib diisi'
      });
    }
    
    const modelName = hasOpenAI()
      ? getAgentModel()
      : hasGemini()
        ? getGeminiModel()
        : process.env.OLLAMA_AGENT_MODEL || process.env.OLLAMA_MODEL || 'lex-integrity-agent:latest';

    // RAG context: Cari pasal dari PostgreSQL jika ada rule_id atau dari pencarian kata kunci
    let extraContext = '';
    if (rule_id || rule_code) {
      try {
        const rule = rule_id
          ? await Rule.findByPk(rule_id)
          : await Rule.findOne({ where: { rule_code } });
        if (rule) {
          extraContext = `\n[KONTEKS REGULASI UTAMA - WAJIB JADI FOKUS]\nKode: ${rule.rule_code}\nJudul: ${rule.title}\nRezim: ${rule.regime || 'Umum'}\nKategori: ${rule.category || '-'}\nIsi: ${(rule.content || '').slice(0, 1800)}\n`;
        } else if (rule_code || rule_title) {
          extraContext = `\n[KONTEKS REGULASI UTAMA - WAJIB JADI FOKUS]\nKode: ${rule_code || '-'}\nJudul: ${rule_title || '-'}\n`;
        }
      } catch (e) {
        console.warn('Chat rule lookup error:', e.message);
      }
    } else {
      // Auto-RAG dari PostgreSQL berdasarkan kata kunci pesan user
      try {
        const keywords = message.split(/\s+/).filter(w => w.length > 3).slice(0, 4);
        if (keywords.length > 0) {
          const matchedRules = await Rule.findAll({
            where: {
              [Op.or]: keywords.map(kw => ({
                title: { [Op.iLike]: `%${kw}%` }
              }))
            },
            limit: 3,
            attributes: ['rule_code', 'title', 'content', 'regime']
          });

          if (matchedRules.length > 0) {
            extraContext = '\n[KONTEKS REGULASI RELEVAN DARI DATABASE POSTGRESQL]:\n' +
              matchedRules.map((r, idx) =>
                `[${idx + 1}] ${r.rule_code} - ${r.title} (${r.regime || 'Umum'}):\n${(r.content || '').slice(0, 500)}`
              ).join('\n---\n') + '\n';
          }
        }
      } catch (dbErr) {
        console.warn('Auto RAG PostgreSQL search error:', dbErr.message);
      }
    }

    // Build system message & prompt
    const baseSystemPrompt = selectAgentSystemPrompt(`${message} ${rule_title || ''}`);
    const systemPrompt = extraContext
      ? `${baseSystemPrompt}\nJika ada KONTEKS REGULASI UTAMA, jadikan peraturan itu fokus utama jawaban. Analisis harus merujuk pada kode, judul, dan isi regulasi tersebut. Jangan mengalihkan fokus ke peraturan lain kecuali sebagai pembanding singkat atau jika user memintanya.\nBerikan jawaban yang lengkap dan cukup panjang: jelaskan konteks, dasar aturan, analisis bertahap, implikasi praktis, dan kesimpulan. Gunakan subjudul dan poin bila membantu. Jangan mengulang isi yang sama; jika bukti/konteks tidak cukup, nyatakan batasnya dengan jelas.`
      : `${baseSystemPrompt}\nBerikan jawaban yang lengkap dan cukup panjang: jelaskan konteks, alasan, implikasi praktis, dan kesimpulan. Gunakan subjudul dan poin bila membantu. Jangan mengulang isi yang sama; jika informasi tidak cukup, nyatakan batasnya dengan jelas.`;

    const chatMessages = [
      { role: 'system', content: systemPrompt }
    ];

    // Include recent history if provided
    if (Array.isArray(history) && history.length > 0) {
      history.slice(-6).forEach(h => {
        if (h.type === 'user' || h.role === 'user') {
          chatMessages.push({ role: 'user', content: h.content });
        } else if (h.type === 'assistant' || h.role === 'assistant') {
          chatMessages.push({ role: 'assistant', content: h.content });
        }
      });
    }

    const userPrompt = extraContext
      ? `${extraContext}\nInstruksi: Jawab pertanyaan user dengan fokus pada REGULASI UTAMA di atas. Bila konteks isi terbatas, sebutkan keterbatasannya dan tetap gunakan kode/judul regulasi sebagai pusat analisis.\n\nPertanyaan User: ${message}`
      : message;
    chatMessages.push({ role: 'user', content: userPrompt });

    let rawContent;
    try {
      if (hasOpenAI()) {
        const openAIResponse = await generateOpenAIResponse({
          systemPrompt,
          messages: chatMessages,
          temperature: parseFloat(process.env.OPENAI_TEMPERATURE || process.env.OLLAMA_TEMPERATURE) || 0.2,
          maxTokens: parseInt(process.env.OPENAI_MAX_TOKENS || '8192', 10),
          responseFormat: { type: 'text' },
        });
        rawContent = openAIResponse.text;
      } else if (hasGemini()) {
        const geminiResponse = await generateGeminiResponse({
          systemPrompt,
          messages: chatMessages,
          temperature: parseFloat(process.env.GEMINI_TEMPERATURE || process.env.OLLAMA_TEMPERATURE) || 0.2
        });
        rawContent = geminiResponse.text;
      } else {
        const ollamaResponse = await fetchOllama('/api/chat', {
          method: 'POST',
          body: JSON.stringify({
            model: modelName,
            messages: chatMessages,
            stream: false,
            options: {
              temperature: parseFloat(process.env.OLLAMA_TEMPERATURE) || 0.2,
              num_ctx: 4096
            }
          })
        });

        if (!ollamaResponse.ok) {
          throw new Error(`Ollama HTTP ${ollamaResponse.status}: ${(await ollamaResponse.text()).slice(0, 200)}`);
        }

        const completion = await ollamaResponse.json();
        rawContent = completion.message?.content || '';
      }
    } catch (modelError) {
      return res.status(503).json({
        success: false,
        error: hasOpenAI()
          ? 'OpenAI-compatible API belum tersedia dari server backend.'
          : hasGemini()
            ? 'Gemini API belum tersedia dari server backend.'
            : 'Ollama / Lex Integrity Agent belum tersedia dari server backend.',
        details: process.env.NODE_ENV === 'development' ? modelError.message : undefined
      });
    }

    // Strip <think>...</think> tags if DeepSeek-R1 reasoning is included
    let cleanResponse = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!cleanResponse) {
      cleanResponse = rawContent.trim();
    }
    
    res.json({
      success: true,
      data: {
        response: cleanResponse,
        model: modelName
      }
    });
  } catch (error) {
    console.error('Chat error:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Gagal mendapatkan respons dari LLM'
    });
  }
});

// POST /api/rules/:rule_code/analyze - Analyze rule using Local LLM
router.post('/rules/:rule_code/analyze', authenticateToken, async (req, res) => {
  try {
    const { rule_code } = req.params;
    
    const rule = await Rule.findOne({ where: { rule_code } });
    if (!rule) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }
    
    res.json({
      success: true,
      message: 'Analisis aturan telah dimulai',
      data: {
        rule_id: rule.id,
        status: 'queued'
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/rules/:rule_code/conflicts - Get rule conflicts using RAG matrix
router.get('/rules/:rule_code/conflicts', async (req, res) => {
  try {
    const { rule_code } = req.params;
    
    const rule = await Rule.findOne({ where: { rule_code } });
    if (!rule) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }
    
    // Find similar rules using ILIKE search on title
    const similarRules = await Rule.findAll({
      attributes: ['id', 'title', 'rule_code', 'regime', 'category'],
      where: {
        rule_code: { [Op.ne]: rule_code },
        title: { [Op.iLike]: `%${rule.title.split(' ').slice(0, 3).join(' ')}%` }
      },
      limit: 10,
      raw: true
    });
    
    res.json({
      success: true,
      data: {
        source_rule: rule,
        similar_rules: similarRules
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/rules/:rule_code/article-findings - Pasal yang paling relevan dengan temuan cacat/dampak
router.get('/rules/:rule_code/article-findings', async (req, res) => {
  try {
    const { rule_code } = req.params;
    const rule = await Rule.findOne({ where: { rule_code } });

    if (!rule) {
      return res.status(404).json({
        success: false,
        error: 'Peraturan tidak ditemukan'
      });
    }

    const findings = articleFindingsForRule(rule);

    res.json({
      success: true,
      data: {
        rule_code: rule.rule_code,
        title: rule.title,
        total: findings.length,
        findings
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/analytics - Dashboard analytics dengan filter range
router.get('/analytics', async (req, res) => {
  try {
    const { range = 'all' } = req.query;

    // Hitung cutoff date berdasarkan range
    const rangeMap = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
    const days = rangeMap[range];
    const where = {};
    if (days) {
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - days);
      // Filter berdasarkan created_at (kapan data masuk) ATAU publish_date
      where[Op.or] = [
        { publish_date: { [Op.gte]: cutoff } },
        { publish_date: null } // tetap sertakan yang belum punya tanggal terbit
      ];
    }

    const rules = await Rule.findAll({
      where,
      attributes: ['id', 'regime', 'category', 'loopholes', 'view_count', 'publish_date', 'title', 'processed_at']
    });

    const total_views = rules.reduce((sum, r) => sum + (r.view_count || 0), 0);
    const rules_analyzed = rules.filter(r => r.processed_at).length;
    const critical_findings = rules.filter(r => Array.isArray(r.loopholes) && r.loopholes.length > 0).length;
    const engagement_rate = rules.length ? Math.round((total_views / rules.length) * 10) / 10 : 0;

    const viewTrendMap = {};
    const analysisTrendMap = {};
    const categoryMap = {};
    const regimeMap = {};

    rules.forEach(r => {
      if (r.publish_date) {
        const year = String(r.publish_date).slice(0, 4);
        viewTrendMap[year] = (viewTrendMap[year] || 0) + (r.view_count || 1);
        analysisTrendMap[year] = (analysisTrendMap[year] || 0) + 1;
      }
      if (r.category) categoryMap[r.category] = (categoryMap[r.category] || 0) + 1;
      if (r.regime) regimeMap[r.regime] = (regimeMap[r.regime] || 0) + 1;
    });

    const toSeries = (map) => Object.entries(map)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    res.json({
      success: true,
      data: {
        total_views,
        rules_analyzed,
        critical_findings,
        engagement_rate,
        view_trends: toSeries(viewTrendMap),
        analysis_trends: toSeries(analysisTrendMap),
        category_breakdown: toSeries(categoryMap),
        regime_evolution: toSeries(regimeMap)
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/analytics/matrix - Laporan celah & risiko (critical loopholes + popular regulations)
router.get('/analytics/matrix', async (req, res) => {
  try {
    const { regime } = req.query;
    const where = {};
    if (regime && regime !== 'all') where.regime = regime;

    // Regime conflicts: jumlah rules per regime yang punya loopholes
    const rules = await Rule.findAll({
      attributes: ['id', 'regime', 'category', 'loopholes', 'view_count', 'publish_date', 'title'],
      where
    });

    const regimeConflictMap = {};
    const criticalCount = {};
    rules.forEach(r => {
      if (!r.regime) return;
      const arr = Array.isArray(r.loopholes) ? r.loopholes : [];
      if (arr.length > 0) {
        regimeConflictMap[r.regime] = (regimeConflictMap[r.regime] || 0) + 1;
        arr.forEach(l => {
          const text = String(l).trim();
          if (text) criticalCount[text] = (criticalCount[text] || 0) + 1;
        });
      }
    });

    const regime_conflicts = Object.entries(regimeConflictMap)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value);

    const timeMap = {};
    rules.forEach(r => {
      if (r.publish_date) {
        const year = String(r.publish_date).slice(0, 4);
        timeMap[year] = (timeMap[year] || 0) + 1;
      }
    });
    const time_series = Object.entries(timeMap)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const critical_loopholes = Object.entries(criticalCount)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([text]) => text);

    const popular_regulations = rules
      .filter(r => r.view_count > 0)
      .sort((a, b) => b.view_count - a.view_count)
      .slice(0, 5)
      .map(r => ({ title: r.title, view_count: r.view_count }));

    res.json({
      success: true,
      data: { regime_conflicts, time_series, critical_loopholes, popular_regulations }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// POST /api/actions/scrape - Mulai scraping baru (jalankan scraper via subprocess)
router.post('/actions/scrape', authenticateToken, async (req, res) => {
  try {
    const { sources = ['jdih.slemankab.go.id'], source = 'sleman' } = req.body;

    const batchId = `batch_${Date.now()}`;
    const outPath = path.join(__dirname, '..', '..', '..', 'scripts', 'scraper', 'sleman_rules_tmp.json');

    if (source === 'kpu') {
      const lock = await scrapeLock.acquire(KPU_PERATURAN_URL, 10 * 60);
      if (!lock.acquired) {
        return res.status(409).json(formatLockError(KPU_PERATURAN_URL, lock));
      }

      scrapeKpuPeraturan()
        .then(rows => console.log(`[KPU] Scraping selesai: ${rows.length} peraturan`))
        .catch(error => console.error('[KPU] Scrape error:', error.message))
        .finally(() => scrapeLock.release(KPU_PERATURAN_URL));

      return res.json({
        success: true,
        message: 'Scraping JDIH KPU sedang dijalankan di latar belakang',
        data: { batch_id: batchId, source: KPU_PERATURAN_URL, status: 'running' }
      });
    }

    if (source === 'sleman') {
      const SLEMAN_ENDPOINT = 'jdih.slemankab.go.id';
      // Tolak scraping dobel dari endpoint yang sama (TTL 8 menit > timeout proses 5 menit)
      const lock = await scrapeLock.acquire(SLEMAN_ENDPOINT, 8 * 60);
      if (!lock.acquired) {
        return res.status(409).json(formatLockError(SLEMAN_ENDPOINT, lock));
      }

      const cmd = `python "${path.join(process.cwd(), '..', '..', 'scripts', 'scraper', 'jdih_sleman_scraper.py')}" --no-pdf --output-json "${outPath}"`;
      exec(cmd, { maxBuffer: 1024 * 1024 * 5, detached: true, timeout: 300000 },
        (err, stdout, stderr) => {
          scrapeLock.release(SLEMAN_ENDPOINT);
          if (err) console.error('Scrape error:', err.message);
        });
      res.json({
        success: true,
        message: 'Scraping Sleman sedang dijalankan di latar belakang',
        data: { batch_id: batchId, source: SLEMAN_ENDPOINT, status: 'running' }
      });
    } else {
      // Kunci semua sumber lebih dulu; gagal satu -> rollback yang sudah terkunci
      const lockedSources = [];
      for (const src of sources) {
        const lock = await scrapeLock.acquire(src, 30 * 60);
        if (!lock.acquired) {
          for (const acquiredSrc of lockedSources) await scrapeLock.release(acquiredSrc);
          return res.status(409).json(formatLockError(src, lock));
        }
        lockedSources.push(src);
      }

      const job = await CrawlerService.queueScheduledScrape(sources, batchId);
      res.json({
        success: true,
        message: 'Scraping telah dijadwalkan',
        data: { batch_id: batchId, job_id: String(job.id), status: 'queued' }
      });
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/actions/scrape-status/:jobId - Status dan hasil job scraping
router.get('/actions/scrape-status/:jobId', authenticateToken, async (req, res) => {
  try {
    const job = await CrawlerService.queue.getJob(req.params.jobId);
    if (!job || job.name !== 'scrape-batch') {
      return res.status(404).json({ success: false, error: 'Job scraping tidak ditemukan atau sudah kedaluwarsa.' });
    }
    const state = await job.getState();
    res.json({
      success: true,
      data: {
        job_id: String(job.id),
        status: state,
        result: state === 'completed' ? job.returnvalue : null,
        error: state === 'failed' ? job.failedReason : null,
      },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/actions/analyze-batch - Analisis batch via worker background process
router.post('/actions/analyze-batch', authenticateToken, async (req, res) => {
  try {
    const { limit = 100 } = req.body;

    // Worker.js memproses queue; pastikan worker berjalan di background
    const workerPath = path.join(__dirname, '..', 'worker.js');
    let worker;
    try { worker = fork(workerPath, [], { detached: true, stdio: 'ignore' }); } catch (e) {
      console.error('Spawn worker error:', e.message);
    }
    res.json({
      success: true,
      message: `Batch analisis LLM dimulai (worker terlanjur, limit ${limit})`,
      data: { status: 'started' }
    });
    if (worker) worker.unref();
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/analytics/export - Ekspor data rules
router.get('/analytics/export', authenticateToken, async (req, res) => {
  try {
    const { format = 'json', regime } = req.query;
    const where = {};
    if (regime && regime !== 'all') where.regime = regime;
    const rules = await Rule.findAll({ where, raw: true });

    if (format === 'csv') {
      const headers = ['rule_code', 'title', 'category', 'regime', 'publish_date', 'source', 'is_active', 'view_count'];
      const esc = (v) => { const s = v == null ? '' : String(v); return `"${s.replace(/"/g, '""')}"`; };
      const lines = rules.map(r => headers.map(h => esc(r[h])).join(','));
      const csv = [headers.join(','), ...lines].join('\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="rules_${Date.now()}.csv"`);
      return res.send(csv);
    }

    res.json({
      success: true,
      data: rules,
      count: rules.length
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/actions/clear-cache - Bersihkan cache Redis
router.post('/actions/clear-cache', authenticateToken, async (req, res) => {
  try {

    await CacheService.connect();
    await CacheService.flush();
    res.json({
      success: true,
      message: 'Cache berhasil dibersihkan'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/regimes - Get all regimes for filter
router.get('/regimes', async (req, res) => {
  try {const regimes = await Rule.findAll({
      attributes: [[sequelize.fn('DISTINCT', sequelize.col('regime')), 'regime']],
      where: { regime: { [Op.ne]: null } },
      raw: true
    });
    const regimeList = regimes.map(r => r.regime).sort();
    
    res.json({
      success: true,
      data: regimeList
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/categories - Get all categories for filter
router.get('/categories', async (req, res) => {
  try {const categories = await Rule.findAll({
      attributes: [[sequelize.fn('DISTINCT', sequelize.col('category')), 'category']],
      where: { category: { [Op.ne]: null } },
      raw: true
    });
    const categoryList = categories.map(c => c.category).sort();
    
    res.json({
      success: true,
      data: categoryList
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/queue/stats - Get Bull queue statistics
router.get('/queue/stats', authenticateToken, async (req, res) => {
  try {

    const queue = new Bull('rule processing', {
      redis: getBullRedisConfig()
    });

    const [waiting, active, completed, failed] = await Promise.all([
      queue.getWaitingCount(),
      queue.getActiveCount(),
      queue.getCompletedCount(),
      queue.getFailedCount()
    ]);

    await queue.close();

    res.json({
      success: true,
      data: {
        waiting,
        active,
        completed,
        failed
      }
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// GET /api/users - List all user accounts (without passwords)
router.get('/users', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const users = await User.findAll({
      attributes: ['id', 'username', 'email', 'role', 'created_at'],
      order: [['created_at', 'DESC']],
      raw: true
    });

    res.json({ success: true, data: users });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/users - Create a new user account
router.post('/users', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { username, email, password, role } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Field wajib (username, email, password) harus diisi'
      });
    }

    if (String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password minimal 6 karakter'
      });
    }

    const existing = await User.findOne({
      where: { [Op.or]: [{ username }, { email }] }
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: existing.username === username
          ? 'Username sudah digunakan'
          : 'Email sudah terdaftar'
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      role: role || 'user'
    });

    res.status(201).json({
      success: true,
      message: 'Akun berhasil dibuat',
      data: {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        role: newUser.role,
        created_at: newUser.created_at
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/users/:id - Update a user account
router.put('/users/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const { username, email, password, role } = req.body;

    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    const updates = {};
    if (username) {
      const dup = await User.findOne({ where: { username, id: { [Op.ne]: id } } });
      if (dup) return res.status(409).json({ success: false, error: 'Username sudah digunakan' });
      updates.username = username;
    }
    if (email) {
      const dup = await User.findOne({ where: { email, id: { [Op.ne]: id } } });
      if (dup) return res.status(409).json({ success: false, error: 'Email sudah terdaftar' });
      updates.email = email;
    }
    if (password) {
      if (String(password).length < 6) {
        return res.status(400).json({ success: false, error: 'Password minimal 6 karakter' });
      }
      updates.password = await bcrypt.hash(password, 10);
    }
    if (role) updates.role = role;

    await user.update(updates);

    res.json({
      success: true,
      message: 'Akun berhasil diperbarui',
      data: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        created_at: user.created_at
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/users/:id - Delete a user account
router.delete('/users/:id', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { id } = req.params;
    const deletedCount = await User.destroy({ where: { id } });
    if (deletedCount === 0) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }
    res.json({ success: true, message: 'Akun berhasil dihapus' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/roles - List roles with permissions (seed defaults if empty)
router.get('/roles', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    for (const [name, permissions] of Object.entries(DEFAULT_ROLES)) {
      const role = await Role.findOne({ where: { name } });
      if (!role) await Role.create({ name, permissions });
    }
    const roles = await Role.findAll({
      attributes: ['id', 'name', 'permissions', 'created_at'],
      order: [['name', 'ASC']],
      raw: true
    });
    res.json({
      success: true,
      data: roles,
      available_permissions: ROLE_PERMISSIONS
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/roles/:name - Update role permissions
router.put('/roles/:name', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const { name } = req.params;
    const { permissions } = req.body;

    if (!Array.isArray(permissions)) {
      return res.status(400).json({ success: false, error: 'Permissions harus berupa array' });
    }

    const valid = permissions.filter(p => ROLE_PERMISSIONS.includes(p));
    const role = await Role.findOne({ where: { name } });
    if (!role) {
      return res.status(404).json({ success: false, error: 'Role tidak ditemukan' });
    }

    await role.update({ permissions: valid });

    res.json({
      success: true,
      message: `Perizinan role "${name}" berhasil diperbarui`,
      data: { name: role.name, permissions: role.permissions }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/login - Authenticate user and return JWT
router.post('/auth/login', async (req, res) => {
  try {
    const { username_or_email, password } = req.body;

    if (!username_or_email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Username/email dan password wajib diisi'
      });
    }

    const user = await User.findOne({
      where: {
        [Op.or]: [{ username: username_or_email }, { email: username_or_email }]
      }
    });

    if (!user) {
      return res.status(401).json({ success: false, error: 'Username atau password salah' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Username atau password salah' });
    }

    if (user.two_factor_enabled) {
      const temp_token = jwt.sign(
        { id: user.id, temp: true, purpose: 'otp' },
        process.env.JWT_SECRET || 'your_jwt_secret_here_change_this_in_production',
        { expiresIn: '5m' }
      );
      return res.json({
        success: true,
        data: { requires_2fa: true, temp_token, mfa_method: user.two_factor_secret ? 'totp' : 'otp' }
      });
    }

    const token = generateToken({ id: user.id, username: user.username, role: user.role });

    return res.json({
      success: true,
      message: 'Login berhasil',
      data: {
        token,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/2fa/login - Verifikasi 2FA saat login (TOTP authenticator + OTP WhatsApp)
router.post('/auth/2fa/login', async (req, res) => {
  try {
    const { temp_token, code } = req.body;

    if (!temp_token || !code) {
      return res.status(400).json({ success: false, error: 'Token dan kode OTP wajib diisi' });
    }

    const decoded = verifyTempToken(temp_token);
    if (!decoded) {
      return res.status(401).json({ success: false, error: 'Token tidak valid atau sudah kedaluwarsa' });
    }

    const result = await verifyLoginOtp(decoded, code);
    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    const { user } = result;
    const token = generateToken({ id: user.id, username: user.username, role: user.role });

    res.json({
      success: true,
      message: 'Login berhasil',
      data: {
        token,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/otp/send - Kirim kode OTP ke email jika SMTP tersedia, fallback WhatsApp/dev console
router.post('/auth/otp/send', async (req, res) => {
  try {
    const { temp_token, phone } = req.body;

    if (!temp_token) {
      return res.status(400).json({ success: false, error: 'Token wajib diisi' });
    }

    const decoded = verifyTempToken(temp_token);
    if (!decoded) {
      return res.status(401).json({ success: false, error: 'Token tidak valid atau sudah kedaluwarsa' });
    }

    const user = await User.findByPk(decoded.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    const hasEmailOtp = canSendEmailOtp();

    if (!hasEmailOtp) {
      // Jika nomor dikirim di body, set & simpan ke profil user
      let normalizedPhone = user.phone
        ? normalizePhone(user.phone)
        : '';
      if (phone !== undefined) {
        normalizedPhone = normalizePhone(phone);
        if (!normalizedPhone) {
          return res.status(400).json({ success: false, error: 'Format nomor WhatsApp tidak valid (contoh: 081234567890)' });
        }
        user.phone = normalizedPhone;
        await user.save();
      }

      if (!normalizedPhone) {
        return res.status(400).json({
          success: false,
          error: 'Nomor WhatsApp belum diatur. Silakan lengkapi nomor Anda.',
          data: { requires_phone: true }
        });
      }
    }

    // Cooldown: 1 OTP per interval, jangan spam
    if (user.otp_code && user.otp_sent_at) {
      const elapsed = Date.now() - new Date(user.otp_sent_at).getTime();
      const remaining = OTP_RESEND_COOLDOWN_MS - elapsed;
      if (remaining > 0) {
        return res.status(429).json({
          success: false,
          error: `Kode OTP sudah dikirim. Coba lagi dalam ${Math.ceil(remaining / 1000)} detik.`,
          data: { retry_after_seconds: Math.ceil(remaining / 1000) }
        });
      }
    }

    const code = generateOtp();
    user.otp_code = hashOtp(code);
    user.otp_expires_at = new Date(Date.now() + OTP_TTL_MS);
    user.otp_attempts = 0;
    user.otp_sent_at = new Date();
    await user.save();

    const message = `Kode OTP Lex-Integrity Anda: ${code}. Berlaku ${Math.round(OTP_TTL_MS / 60000)} menit. Jangan bagikan kode ini kepada siapa pun.`;
    const sendResult = hasEmailOtp
      ? await sendOtpEmail(user.email, code)
      : await sendWablas(user.phone, message);
    if (!sendResult.ok) {
      return res.status(502).json({ success: false, error: `Gagal mengirim OTP: ${sendResult.error}` });
    }

    res.json({
      success: true,
      message: hasEmailOtp ? 'Kode OTP terkirim ke email' : 'Kode OTP terkirim ke WhatsApp',
      data: {
        delivery: hasEmailOtp ? 'email' : 'whatsapp',
        masked_email: hasEmailOtp ? maskEmail(user.email) : null,
        masked_phone: hasEmailOtp ? null : maskPhone(user.phone),
        dev_mode: !!sendResult.dev_mode,
        expires_in_seconds: Math.round(OTP_TTL_MS / 1000),
        resend_after_seconds: Math.round(OTP_RESEND_COOLDOWN_MS / 1000)
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/otp/verify - Verifikasi kode OTP WhatsApp saat login
router.post('/auth/otp/verify', async (req, res) => {
  try {
    const { temp_token, code } = req.body;

    if (!temp_token || !code) {
      return res.status(400).json({ success: false, error: 'Token dan kode OTP wajib diisi' });
    }

    const decoded = verifyTempToken(temp_token);
    if (!decoded) {
      return res.status(401).json({ success: false, error: 'Token tidak valid atau sudah kedaluwarsa' });
    }

    const result = await verifyLoginOtp(decoded, code);
    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    const { user } = result;
    const token = generateToken({ id: user.id, username: user.username, role: user.role });

    res.json({
      success: true,
      message: 'Login berhasil',
      data: {
        token,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/register - Public registration (khusus role user)
router.post('/auth/register', async (req, res) => {
  try {
    const { username, email, password, profile_photo } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({
        success: false,
        error: 'Field wajib (username, email, password) harus diisi'
      });
    }

    if (String(password).length < 6) {
      return res.status(400).json({
        success: false,
        error: 'Password minimal 6 karakter'
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({
        success: false,
        error: 'Format email tidak valid'
      });
    }

    const existing = await User.findOne({
      where: { [Op.or]: [{ username }, { email }] }
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: existing.username === username
          ? 'Username sudah digunakan'
          : 'Email sudah terdaftar'
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    if (profile_photo && (!String(profile_photo).startsWith('data:image/') || String(profile_photo).length > MAX_PROFILE_PHOTO_DATA_URL_LENGTH)) {
      return res.status(400).json({ success: false, error: 'Foto profil harus berupa gambar maksimal 5MB' });
    }

    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      profile_photo: profile_photo || null,
      profile_photo_size: 64,
      role: 'user'
    });

    const token = generateToken({ id: newUser.id, username: newUser.username, role: newUser.role });

    res.status(201).json({
      success: true,
      message: 'Akun berhasil dibuat',
      data: {
        token,
        user: {
          id: newUser.id,
          username: newUser.username,
          email: newUser.email,
          profile_photo: newUser.profile_photo,
          profile_photo_size: newUser.profile_photo_size,
          role: newUser.role
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/sso - Validasi access token Keycloak dan sinkronisasi identitas ke database lokal,
// lalu terbitkan JWT lokal agar token konsisten dengan middleware authenticateToken.
// Keamanan: role TIDAK diambil dari payload klien — user baru selalu 'user'.
router.post('/auth/sso', async (req, res) => {
  try {
    const { access_token } = req.body || {};
    if (!access_token || typeof access_token !== 'string' || access_token.length > 8192) {
      return res.status(400).json({ success: false, error: 'Access token SSO wajib diisi' });
    }
    const userinfoUrl = process.env.SSO_USERINFO_URL || 'http://localhost:8080/realms/lex-integrity/protocol/openid-connect/userinfo';
    let identityResponse;
    try {
      identityResponse = await fetch(userinfoUrl, {
        headers: { Authorization: `Bearer ${access_token}` },
        signal: AbortSignal.timeout(5000)
      });
    } catch {
      return res.status(503).json({ success: false, error: 'Penyedia OAuth2 tidak dapat dihubungi.' });
    }
    if (!identityResponse.ok) {
      return res.status(401).json({ success: false, error: 'Token OAuth2 tidak valid atau kedaluwarsa.' });
    }
    const identity = await identityResponse.json();
    const { sub, email, preferred_username, name, email_verified } = identity;
    if (!sub || !email || !String(email).includes('@')) {
      return res.status(400).json({ success: false, error: 'Data SSO tidak valid (sub & email wajib)' });
    }

    let user = await User.findOne({ where: { oauth_sub: sub } });
    if (!user) {
      user = await User.findOne({ where: { email } });
      if (user && email_verified !== true) {
        return res.status(409).json({ success: false, error: 'Email belum diverifikasi. Verifikasi email di Keycloak untuk menautkan ke akun yang sudah ada.' });
      }
      if (user && !user.oauth_sub) {
        user.oauth_sub = sub;
        await user.save();
      }
    }
    let created = false;
    if (!user) {
      const base = String(preferred_username || name || email.split('@')[0])
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .slice(0, 90) || 'user';
      let username = base;
      let i = 1;
      while (await User.findOne({ where: { username } })) {
        username = `${base.slice(0, 85)}_${i++}`;
      }
      user = await User.create({
        username,
        email,
        oauth_sub: sub,
        // Password acak yang tidak dapat ditebak — akun SSO tidak bisa dibobol lewat login biasa
        password: crypto.randomBytes(32).toString('hex'),
        role: 'user'
      });
      created = true;
    }

    if (user.two_factor_enabled) {
      const temp_token = jwt.sign(
        { id: user.id, temp: true, purpose: 'otp' },
        process.env.JWT_SECRET || 'your_jwt_secret_here_change_this_in_production',
        { expiresIn: '5m' }
      );
      return res.json({ success: true, data: { requires_2fa: true, temp_token, mfa_method: user.two_factor_secret ? 'totp' : 'otp' } });
    }

    const token = generateToken({ id: user.id, username: user.username, role: user.role });
    res.json({
      success: true,
      message: created ? 'Akun SSO berhasil dibuat dan masuk' : 'Login berhasil',
      data: {
        token,
        created,
        user: { id: user.id, username: user.username, email: user.email, role: user.role }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/auth/profile - Ambil data profil dari database
router.get('/auth/profile', authenticateToken, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: ['id', 'username', 'email', 'phone', 'profile_photo', 'profile_photo_size', 'role', 'two_factor_enabled', 'created_at']
    });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }
    res.json({ success: true, data: user });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/auth/profile - Update profile sendiri (email, phone & password)
router.put('/auth/profile', authenticateToken, async (req, res) => {
  try {
    const { email, phone, profile_photo, profile_photo_size, currentPassword, newPassword } = req.body;
    const userId = req.user.id;

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    // Update email
    if (email && email !== user.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ success: false, error: 'Format email tidak valid' });
      }
      const existing = await User.findOne({ where: { email, id: { [Op.ne]: userId } } });
      if (existing) {
        return res.status(409).json({ success: false, error: 'Email sudah terdaftar' });
      }
      user.email = email;
    }

    // Update phone
    if (phone !== undefined) {
      user.phone = phone || null;
    }

    if (profile_photo !== undefined) {
      if (profile_photo && (!String(profile_photo).startsWith('data:image/') || String(profile_photo).length > MAX_PROFILE_PHOTO_DATA_URL_LENGTH)) {
        return res.status(400).json({ success: false, error: 'Foto profil harus berupa gambar maksimal 5MB' });
      }
      user.profile_photo = profile_photo || null;
    }

    if (profile_photo_size !== undefined) {
      const size = parseInt(profile_photo_size, 10);
      if (!Number.isInteger(size) || size < 48 || size > 160) {
        return res.status(400).json({ success: false, error: 'Ukuran foto profil harus antara 48-160px' });
      }
      user.profile_photo_size = size;
    }

    // Update password
    if (newPassword) {
      if (!currentPassword) {
        return res.status(400).json({ success: false, error: 'Password lama wajib diisi' });
      }
      if (String(newPassword).length < 6) {
        return res.status(400).json({ success: false, error: 'Password baru minimal 6 karakter' });
      }
      const valid = await bcrypt.compare(currentPassword, user.password);
      if (!valid) {
        return res.status(401).json({ success: false, error: 'Password lama salah' });
      }
      user.password = await bcrypt.hash(newPassword, 10);
    }

    await user.save();

    res.json({
      success: true,
      message: 'Profil berhasil diperbarui',
      data: {
        id: user.id,
        username: user.username,
        email: user.email,
        profile_photo: user.profile_photo,
        profile_photo_size: user.profile_photo_size,
        phone: user.phone,
        role: user.role
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/2fa/setup - Generate secret & QR code untuk 2FA
router.post('/auth/2fa/setup', authenticateToken, async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    const secret = authenticator.generateSecret();
    const otpauth = authenticator.keyuri(user.email, 'Lex-Integrity', secret);
    const qrCodeUrl = await QRCode.toDataURL(otpauth);

    user.two_factor_secret = secret;
    await user.save();

    res.json({
      success: true,
      data: {
        secret,
        qrCode: qrCodeUrl
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/2fa/verify - Verifikasi kode OTP untuk mengaktifkan 2FA
router.post('/auth/2fa/verify', authenticateToken, async (req, res) => {
  try {
    const { code } = req.body;
    const user = await User.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    if (!user.two_factor_secret) {
      return res.status(400).json({ success: false, error: 'Silakan generate secret terlebih dahulu' });
    }

    const isValid = await authenticator.verify({ token: code, secret: user.two_factor_secret });
    if (!isValid) {
      return res.status(400).json({ success: false, error: 'Kode OTP tidak valid' });
    }

    user.two_factor_enabled = true;
    await user.save();

    res.json({
      success: true,
      message: '2FA berhasil diaktifkan'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/2fa/disable - Nonaktifkan 2FA
router.post('/auth/2fa/disable', authenticateToken, async (req, res) => {
  try {
    const { code } = req.body;
    const user = await User.findByPk(req.user.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    if (!user.two_factor_enabled) {
      return res.status(400).json({ success: false, error: '2FA belum aktif' });
    }

    if (user.two_factor_secret) {
      const isValid = await authenticator.verify({ token: code, secret: user.two_factor_secret });
      if (!isValid) {
        return res.status(400).json({ success: false, error: 'Kode OTP tidak valid' });
      }
    }

    user.two_factor_enabled = false;
    user.two_factor_secret = null;
    await user.save();

    res.json({
      success: true,
      message: '2FA berhasil dinonaktifkan'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/forgot-password - Request password reset (simulated)
router.post('/auth/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, error: 'Email wajib diisi' });
    }

    const user = await User.findOne({ where: { email } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Email tidak terdaftar' });
    }

    res.json({
      success: true,
      message: 'Link reset password telah dikirim ke email Anda (simulasi).'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/auth/reset-password - Set a new password
router.post('/auth/reset-password', async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email dan password baru wajib diisi' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, error: 'Password minimal 6 karakter' });
    }

    const user = await User.findOne({ where: { email } });
    if (!user) {
      return res.status(404).json({ success: false, error: 'Email tidak terdaftar' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    await user.update({ password: hashedPassword });

    res.json({ success: true, message: 'Password berhasil direset. Silakan login.' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ── Rate Limit Settings ─────────────────────────────────────────────────────

function readRateLimitSettings() {
  try {
    if (fs.existsSync(RATE_LIMIT_FILE)) {
      return JSON.parse(fs.readFileSync(RATE_LIMIT_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return { api: { enabled: true, windowMs: 60000, max: 100, label: 'Global API' } };
}

function writeRateLimitSettings(data) {
  fs.writeFileSync(RATE_LIMIT_FILE, JSON.stringify(data, null, 2), 'utf8');
}

router.get('/settings/rate-limit', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const settings = readRateLimitSettings();
    res.json({ success: true, data: settings });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/settings/rate-limit', authenticateToken, requireRole('admin'), (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ success: false, error: 'Data tidak valid' });
    }

    const current = readRateLimitSettings();
    const merged = { ...current };

    for (const [key, val] of Object.entries(incoming)) {
      if (typeof val !== 'object' || val === null) continue;
      merged[key] = {
        label: val.label || current[key]?.label || key,
        enabled: val.enabled !== undefined ? !!val.enabled : (current[key]?.enabled ?? true),
        windowMs: Math.max(1000, parseInt(val.windowMs) || 60000),
        max: val.max === -1 ? -1 : Math.max(1, parseInt(val.max) || 100),
      };
    }

    writeRateLimitSettings(merged);

    if (typeof req.app.reloadRateLimit === 'function') {
      req.app.reloadRateLimit(merged);
    }

    res.json({ success: true, message: 'Pengaturan rate-limit disimpan & diterapkan', data: merged });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/actions/scrape-jogja - Jalankan scraping JDIH Jogja
router.post('/actions/scrape-jogja', authenticateToken, async (req, res) => {
  try {
    const { 
      start = 1, 
      end = 10, 
      noClear = false,
      endpoint = 'https://spl.jogjaprov.go.id/dev-jdih-etalase/public/produk-hukum/'
    } = req.body;
    

    const batchId = `jogja_${Date.now()}`;
    
    // Tolak scraping dobel dari endpoint yang sama (TTL 15 menit > timeout proses 10 menit)
    const lock = await scrapeLock.acquire(endpoint, 15 * 60);
    if (!lock.acquired) {
      return res.status(409).json(formatLockError(endpoint, lock));
    }

    const noClearFlag = noClear ? '--no-clear' : '';
    const cmd = `node "${path.join(process.cwd(), 'src', 'scripts', 'loadJogjaJdih.js')}" --start ${start} --end ${end} ${noClearFlag}`;
    
    console.log('[Jogja Scrape] Executing:', cmd);
    
    exec(cmd, { 
      maxBuffer: 1024 * 1024 * 10, 
      detached: true, 
      timeout: 600000,
      env: { ...process.env, JOGJA_ENDPOINT: endpoint }
    }, (err, stdout, stderr) => {
      scrapeLock.release(endpoint);
      if (err) {
        console.error('[Jogja Scrape] Error:', err.message);
      } else {
        console.log('[Jogja Scrape] Completed:', batchId);
      }
    });
    
    res.json({
      success: true,
      message: `Scraping JDIH Jogja dimulai (halaman ${start}-${end})`,
      data: { batch_id: batchId, source: 'jogja.prov.go.id', status: 'running', pages: `${start}-${end}` }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/actions/create-backup - Buat backup data inti (rules, users, roles)
router.post('/actions/create-backup', authenticateToken, async (req, res) => {
  try {

    const result = await BackupService.createBackup(req.body?.name || 'manual');
    res.json({
      success: true,
      message: `Backup "${result.filename}" berhasil dibuat`,
      data: result
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/actions/backups - Daftar file backup yang tersedia
router.get('/actions/backups', authenticateToken, async (req, res) => {
  try {

    res.json({ success: true, data: BackupService.listBackups() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/actions/schedules - Status scheduler scraping & backup
router.get('/actions/schedules', authenticateToken, async (req, res) => {
  try {
    res.json({ success: true, data: ScheduleService.getStatus() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// PUT /api/actions/schedules - Simpan konfigurasi scheduler dan reload cron
router.put('/actions/schedules', authenticateToken, requireRole('admin'), async (req, res) => {
  try {
    const data = ScheduleService.updateConfig(req.body || {});
    res.json({ success: true, message: 'Jadwal backup diperbarui', data });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

// GET /api/rules/:rule_code/source-docs - Ambil halaman source_url & ekstrak
// daftar tautan dokumen (pdf/doc/xls/ppt) untuk ditampilkan di viewer.
router.get('/rules/:rule_code/source-docs', authenticateToken, async (req, res) => {
  try {
    const { rule_code } = req.params;
    const rule = await Rule.findOne({ where: { rule_code }, raw: true });
    if (!rule) {
      return res.status(404).json({ success: false, error: 'Peraturan tidak ditemukan' });
    }

    // Resolusi URL sumber: kolom source_url, lalu JSON content sebagai fallback
    let sourceUrl = rule.source_url;
    if (!sourceUrl && typeof rule.content === 'string' && rule.content.trim().startsWith('{')) {
      try { sourceUrl = JSON.parse(rule.content).source_url || null; } catch { /* abaikan */ }
    }
    if (!sourceUrl && rule.derived_rules?.source_url) {
      sourceUrl = rule.derived_rules.source_url;
    }
    if (!sourceUrl) {
      return res.status(404).json({ success: false, error: 'Peraturan ini tidak memiliki URL sumber' });
    }

    // Guard SSRF: hanya http(s), blokir host privat/loopback
    let parsed;
    try { parsed = new URL(sourceUrl); } catch {
      return res.status(400).json({ success: false, error: 'URL sumber tidak valid' });
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      return res.status(400).json({ success: false, error: 'Hanya protokol http/https yang didukung' });
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' || host.endsWith('.local') ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1'
    ) {
      return res.status(400).json({ success: false, error: 'URL sumber tidak diizinkan' });
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    const pageRes = await politeFetch(parsed.href, {
      signal: controller.signal,
      headers: { 'Accept': 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8' }
    });
    clearTimeout(timeoutId);
    if (!pageRes.ok) {
      return res.status(502).json({ success: false, error: `Halaman sumber tidak dapat diakses (HTTP ${pageRes.status})` });
    }
    const html = (await pageRes.text()).slice(0, 3 * 1024 * 1024); // batas 3 MB

    // Ekstrak anchor <a href="...">teks</a>
    const DOC_RE = /\.(pdf|docx|doc|xlsx|xls|pptx|ppt|odt|ods|odp|rtf|txt)(?=$|[?#&])/i;
    const DOC_QUERY_RE = /[?&](?:path|file|url|document)=[^"&]*?\.(pdf|docx|doc|xlsx|xls|pptx|ppt|odt|ods|odp|rtf|txt)(?=&|$)/i;
    const extractDocType = (href) => {
      const direct = href.match(DOC_RE);
      if (direct) return direct[1].toLowerCase();
      const viaQuery = href.match(DOC_QUERY_RE);
      return viaQuery ? viaQuery[1].toLowerCase() : null;
    };

    const anchors = [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
    const seen = new Set();
    const documents = [];
    for (const [, rawHref, inner] of anchors) {
      let href;
      try { href = new URL(rawHref, parsed.href).toString(); } catch { continue; }
      const fileType = extractDocType(href);
      if (!fileType || seen.has(href)) continue;
      seen.add(href);
      const text = inner.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      documents.push({ url: href, text: text || decodeURIComponent(href.split('/').pop()), fileType });
    }

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';

    res.json({
      success: true,
      data: {
        url: parsed.href,
        page_title: pageTitle,
        documents,
        total: documents.length
      }
    });
  } catch (error) {
    const msg = error.name === 'AbortError' ? 'Waktu ambil halaman sumber habis' : error.message;
    res.status(500).json({ success: false, error: msg });
  }
});

// ── AI RAG Compliance Analysis ───────────────────────────────────────────────
// POST /api/analyze - Analisis isu hukum via RAG + lex-integrity-agent (single-pass)
router.post('/analyze', authenticateToken, analyzeRegulatoryCompliance);

// POST /api/analyze/multi-hop - Analisis multi-hop (ReAct) untuk query kompleks
router.post('/analyze/multi-hop', authenticateTokenOrService, analyzeMultiHopCompliance);

router.post('/integration/dss/conflict', authenticateToken, async (req, res) => {
  const baseUrl = String(process.env.LEX_DSS_URL || '').replace(/\/$/, '');
  if (!baseUrl || !process.env.INTERNAL_API_KEY) {
    return res.status(503).json({ success: false, error: 'Integrasi Lex-DSS belum dikonfigurasi' });
  }

  try {
    const response = await fetch(`${baseUrl}/api/v1/integration/conflict`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(180000),
    });
    const data = await response.json();
    return res.status(response.status).json({ success: response.ok, data: response.ok ? data : undefined, error: response.ok ? undefined : data });
  } catch (error) {
    return res.status(502).json({ success: false, error: `Lex-DSS tidak tersedia: ${error.message}` });
  }
});

// GET /api/analyze/status - Cek ketersediaan agent & pgvector
router.get('/analyze/status', getAgentStatus);

// ── WhatsApp OTP (Wablas) ──────────────────────────────────────────────
const WABLAS_BASE_URL = (process.env.WABLAS_BASE_URL || 'https://patroli.wablas.com').replace(/\/$/, '');
const OTP_TTL_MS = (parseInt(process.env.OTP_TTL_SECONDS, 10) || 300) * 1000;
const OTP_RESEND_COOLDOWN_MS = (parseInt(process.env.OTP_RESEND_COOLDOWN_SECONDS, 10) || 30) * 1000;
const OTP_MAX_ATTEMPTS = parseInt(process.env.OTP_MAX_ATTEMPTS, 10) || 5;
const SMTP_FROM = process.env.SMTP_FROM || process.env.SMTP_USER || 'miruljungkel@gmail.com';
const MAX_PROFILE_PHOTO_DATA_URL_LENGTH = 7 * 1024 * 1024;

function generateOtp() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function hashOtp(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

// Normalisasi nomor Indonesia: 0812.../62812.../+62812... -> 62812...
function normalizePhone(phone) {
  let p = String(phone || '').trim().replace(/[^\d]/g, '');
  if (p.length < 8) return '';
  if (p.startsWith('0')) p = `62${p.slice(1)}`;
  else if (!p.startsWith('62')) p = `62${p}`;
  return p;
}

function maskPhone(phone) {
  const p = normalizePhone(phone);
  if (p.length < 7) return '****';
  return `${p.slice(0, 3)}****${p.slice(-3)}`;
}

function maskEmail(email) {
  const [name, domain] = String(email || '').split('@');
  if (!name || !domain) return '****';
  return `${name.slice(0, 2)}****@${domain}`;
}

function canSendEmailOtp() {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

function createOtpMailer() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT, 10) || 465,
    secure: String(process.env.SMTP_SECURE || 'true') !== 'false',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

async function sendOtpEmail(email, code) {
  if (!canSendEmailOtp()) {
    console.log(`[EMAIL-OTP-DEV] SMTP belum diatur - OTP untuk ${email}: ${code}`);
    return { ok: true, dev_mode: true };
  }
  try {
    await createOtpMailer().sendMail({
      from: `Lex Integrity <${SMTP_FROM}>`,
      to: email,
      subject: 'Kode OTP Lex Integrity',
      text: `Kode OTP Lex Integrity Anda: ${code}. Berlaku ${Math.round(OTP_TTL_MS / 60000)} menit. Jangan bagikan kode ini kepada siapa pun.`,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function sendWablas(phone, message) {
  const token = process.env.WABLAS_TOKEN;
  if (!token) {
    const code = String(message).match(/\d{6}/)?.[0] || message;
    console.log(`[WABLAS-DEV] WABLAS_TOKEN belum diatur — OTP untuk ${phone}: ${code}`);
    return { ok: true, dev_mode: true };
  }
  try {
    const res = await fetch(`${WABLAS_BASE_URL}/api/send-message`, {
      method: 'POST',
      headers: {
        'Authorization': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ phone: normalizePhone(phone), message, secret: false }),
    });
    if (!res.ok) {
      return { ok: false, error: `Wablas HTTP ${res.status}` };
    }
    const data = await res.json();
    if (data && data.status === false) {
      return { ok: false, error: data.remark || data.message || 'Wablas gagal mengirim pesan' };
    }
    return { ok: true, uid: data?.data?.uid };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function verifyTempToken(temp_token) {
  try {
    const decoded = jwt.verify(temp_token, process.env.JWT_SECRET || 'your_jwt_secret_here_change_this_in_production');
    return decoded && decoded.temp === true && decoded.purpose === 'otp' ? decoded : null;
  } catch (e) {
    return null;
  }
}

// Verifikasi kode saat login: prioritas OTP WhatsApp → fallback TOTP authenticator (legacy)
async function verifyLoginOtp(decoded, code) {
  const user = await User.findByPk(decoded.id);
  if (!user) return { ok: false, status: 404, error: 'Pengguna tidak ditemukan' };

  // Prioritas 1: OTP WhatsApp yang tersimpan
  if (user.otp_code && user.otp_expires_at) {
    if (new Date(user.otp_expires_at).getTime() < Date.now()) {
      user.otp_code = null;
      user.otp_expires_at = null;
      user.otp_attempts = 0;
      user.otp_sent_at = null;
      await user.save();
      return { ok: false, status: 400, error: 'Kode OTP kedaluwarsa. Silakan kirim ulang.' };
    }

    if (user.otp_attempts >= OTP_MAX_ATTEMPTS) {
      user.otp_code = null;
      user.otp_expires_at = null;
      user.otp_attempts = 0;
      user.otp_sent_at = null;
      await user.save();
      return { ok: false, status: 429, error: 'Terlalu banyak percobaan. Silakan kirim ulang OTP.' };
    }

    if (user.otp_code !== hashOtp(code)) {
      user.otp_attempts = (user.otp_attempts || 0) + 1;
      await user.save();
      if (user.otp_attempts >= OTP_MAX_ATTEMPTS) {
        user.otp_code = null;
        user.otp_expires_at = null;
        user.otp_attempts = 0;
        user.otp_sent_at = null;
        await user.save();
        return { ok: false, status: 429, error: 'Percobaan habis. Silakan kirim ulang OTP.' };
      }
      return { ok: false, status: 400, error: `Kode OTP salah. Sisa percobaan: ${OTP_MAX_ATTEMPTS - user.otp_attempts}.` };
    }

    user.otp_code = null;
    user.otp_expires_at = null;
    user.otp_attempts = 0;
    user.otp_sent_at = null;
    await user.save();
    return { ok: true, user };
  }

  // Prioritas 2: TOTP authenticator (dipakai bila user mengaktifkan 2FA via Profil)
  if (user.two_factor_enabled && user.two_factor_secret) {
    const windowExpired = !user.otp_sent_at || Date.now() - new Date(user.otp_sent_at).getTime() > OTP_TTL_MS;
    if (windowExpired) {
      user.otp_attempts = 0;
      user.otp_sent_at = new Date();
    }
    if (user.otp_attempts >= OTP_MAX_ATTEMPTS) {
      await user.save();
      return { ok: false, status: 429, error: 'Terlalu banyak percobaan kode. Coba lagi beberapa menit.' };
    }
    const isValid = await authenticator.verify({ token: code, secret: user.two_factor_secret });
    if (!isValid) {
      user.otp_attempts += 1;
      await user.save();
      const status = user.otp_attempts >= OTP_MAX_ATTEMPTS ? 429 : 400;
      return { ok: false, status, error: status === 429 ? 'Terlalu banyak percobaan kode. Coba lagi beberapa menit.' : `Kode OTP salah. Sisa percobaan: ${OTP_MAX_ATTEMPTS - user.otp_attempts}.` };
    }
    user.otp_attempts = 0;
    user.otp_sent_at = null;
    await user.save();
    return { ok: true, user };
  }

  return { ok: false, status: 400, error: 'Kode OTP belum dikirim. Klik "Kirim OTP" terlebih dahulu.' };
}

// ── WhatsApp Messaging ───────────────────────────────────────────────

const WA_LOG_FILE = path.join(__dirname, '..', '..', 'wa-messages.json');

function readWaMessages() {
  try {
    if (fs.existsSync(WA_LOG_FILE)) {
      return JSON.parse(fs.readFileSync(WA_LOG_FILE, 'utf8'));
    }
  } catch (e) { /* ignore */ }
  return [];
}

function writeWaMessages(messages) {
  fs.writeFileSync(WA_LOG_FILE, JSON.stringify(messages, null, 2), 'utf8');
}

// POST /api/whatsapp/send - Kirim pesan WhatsApp
router.post('/whatsapp/send', authenticateToken, async (req, res) => {
  try {
    const { recipient, message } = req.body;

    if (!recipient || !message) {
      return res.status(400).json({ success: false, error: 'Nomor dan pesan wajib diisi' });
    }

    // Validasi format nomor (harus dimulai dengan +)
    if (!recipient.startsWith('+')) {
      return res.status(400).json({ success: false, error: 'Nomor harus menggunakan format internasional, contoh: +6281234567890' });
    }

    // Simpan ke riwayat sebagai pending
    const messages = readWaMessages();
    const newMessage = {
      id: `wa_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      recipient,
      message,
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    messages.push(newMessage);
    writeWaMessages(messages);

    // Kirim via WhatsApp API (Twilio)
    let twilioResult = null;
    try {
      const accountSid = process.env.TWILIO_ACCOUNT_SID;
      const authToken = process.env.TWILIO_AUTH_TOKEN;
      const twilioNumber = process.env.TWILIO_PHONE_NUMBER;

      if (!accountSid || !authToken || !twilioNumber) {
        throw new Error('Konfigurasi Twilio belum lengkap (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER)');
      }

      const client = twilio(accountSid, authToken);

      const result = await client.messages.create({
        body: message,
        from: twilioNumber,
        to: recipient,
      });

      twilioResult = { sid: result.sid, status: result.status };

      // Update status jadi success
      newMessage.status = 'success';
      newMessage.twilio_sid = result.sid;
      newMessage.sent_at = new Date().toISOString();
      writeWaMessages(messages);
    } catch (twilioError) {
      // Update status jadi failed
      newMessage.status = 'failed';
      newMessage.error = twilioError.message;
      writeWaMessages(messages);

      // Tetap return sukses tapi dengan catatan gagal (biar user bisa retry)
      console.error('Twilio send error:', twilioError.message);
    }

    res.json({
      success: true,
      message: twilioResult
        ? 'Pesan WhatsApp terkirim!'
        : 'Pesan dicatat tapi pengiriman gagal (cek konfigurasi Twilio)',
      data: newMessage,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// GET /api/whatsapp/history - Ambil riwayat pengiriman WhatsApp
router.get('/whatsapp/history', authenticateToken, async (req, res) => {
  try {
    const messages = readWaMessages();
    res.json({
      success: true,
      data: messages.sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// DELETE /api/whatsapp/history/:id - Hapus pesan dari riwayat
router.delete('/whatsapp/history/:id', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    let messages = readWaMessages();
    const before = messages.length;
    messages = messages.filter(m => m.id !== id);

    if (messages.length === before) {
      return res.status(404).json({ success: false, error: 'Pesan tidak ditemukan' });
    }

    writeWaMessages(messages);
    res.json({ success: true, message: 'Pesan terhapus dari riwayat' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /api/whatsapp/send-bulk - Kirim pesan ke banyak nomor
router.post('/whatsapp/send-bulk', authenticateToken, async (req, res) => {
  try {
    const { recipients, message } = req.body;

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ success: false, error: 'Daftar nomor wajib diisi (array)' });
    }
    if (!message) {
      return res.status(400).json({ success: false, error: 'Pesan wajib diisi' });
    }
    if (recipients.length > 50) {
      return res.status(400).json({ success: false, error: 'Maksimal 50 nomor per pengiriman batch' });
    }

    // Validasi format semua nomor
    const invalidNumbers = recipients.filter(r => !r.startsWith('+'));
    if (invalidNumbers.length > 0) {
      return res.status(400).json({ success: false, error: `Nomor tidak valid: ${invalidNumbers.join(', ')}` });
    }

    // Simpan ke riwayat sebagai pending untuk setiap nomor
    const messages = readWaMessages();
    const newMessages = recipients.map(recipient => ({
      id: `wa_${Date.now()}_${Math.random().toString(36).slice(2, 9)}_${recipient.replace('+', '')}`,
      recipient,
      message,
      status: 'pending',
      created_at: new Date().toISOString(),
    }));
    messages.push(...newMessages);
    writeWaMessages(messages);

    // Kirim via Twilio untuk setiap nomor (sequential)
    let sent = 0;
    let failed = 0;

    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    const twilioNumber = process.env.TWILIO_PHONE_NUMBER;

    if (!accountSid || !authToken || !twilioNumber) {
      return res.status(500).json({
        success: false,
        error: 'Konfigurasi Twilio belum lengkap (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER)'
      });
    }

    const client = twilio(accountSid, authToken);

    for (const msg of newMessages) {
      try {
        const result = await client.messages.create({
          body: message,
          from: twilioNumber,
          to: msg.recipient,
        });
        msg.status = 'success';
        msg.twilio_sid = result.sid;
        msg.sent_at = new Date().toISOString();
        sent++;
      } catch (err) {
        msg.status = 'failed';
        msg.error = err.message;
        failed++;
      }
    }

    writeWaMessages(messages);

    res.json({
      success: true,
      message: `Pengiriman batch selesai: ${sent} berhasil, ${failed} gagal`,
      data: { sent, failed, total: recipients.length },
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;



