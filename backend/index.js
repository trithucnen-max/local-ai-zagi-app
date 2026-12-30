'use strict';
/**
 * "Zagi Connect AI": Zagi app (runtime local) that serves Zagi's AI features from the ChatGPT, Claude Code or
 * Google Antigravity plan the user already has, with a monitoring page.
 *
 *  - aiProviders.{chatgpt,claude,antigravity,gia-lap}: Zagi sends every turn of an assistant on these providers here.
 *  - commands: what the app's page calls with zagi.backend.call (docs/CONTRACTS.md).
 * Everything goes through one Engine (lib/engine.js), created on first use.
 */
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('./lib/engine');
const { CskhRuntime } = require('./lib/cskh/runtime');
const { commands } = require('./lib/commands');
const { parseReminderInput, formatTimeVi } = require('./lib/cskh/scheduleParser');
const { refreshLanguage, t } = require('./lib/t');

let engine = null;
let starting = null;

function dataDirOf(ctx) {
  return (ctx && ctx.dataDir) || process.env.ZAGI_PLUGIN_DATA_DIR || process.env.DEPLAO_PLUGIN_DATA_DIR || path.join(os.tmpdir(), 'zagi-aitrenmay');
}

function ensureEngine(ctx) {
  if (engine) return Promise.resolve(engine);
  if (!starting) {
    starting = (async () => {
      const next = new Engine({ dataDir: dataDirOf(ctx), zagi: ctx && ctx.zagi });
      await next.init();
      // Support groups: own assistants, bindings, message events.
      next.cskh = new CskhRuntime({ engine: next, zagi: ctx && ctx.zagi, dataDir: dataDirOf(ctx) });
      await next.cskh.init();
      engine = next;
      return next;
    })().catch(err => {
      starting = null;
      throw err;
    });
  }
  return starting;
}

function provider(id) {
  return {
    async complete(req, ctx) {
      return (await ensureEngine(ctx)).complete(id, req);
    },
    async status(ctx) {
      return (await ensureEngine(ctx)).statusForDeplao(id);
    },
    async models(ctx) {
      return (await ensureEngine(ctx)).models(id);
    },
  };
}

function findBindingFor(eng, cfg) {
  if (cfg.groupId) {
    const byId = eng.cskh.groups.find(g => g.id === String(cfg.groupId));
    if (byId) return byId;
  }
  if (cfg.accountId && cfg.threadId) {
    return eng.cskh.findBinding(String(cfg.accountId), String(cfg.threadId), String(cfg.topicId || ''));
  }
  return null;
}

async function askOnce(eng, cfg) {
  const providerId = String(cfg.provider || 'antigravity');
  const prompt = String(cfg.prompt || cfg.text || '').trim();
  if (!prompt) throw new Error(t('Nhập câu hỏi hoặc nội dung yêu cầu'));
  const modelName = String(cfg.model || '');
  let turnId = '';
  const outcome = await eng.runExternalTurn({
    providerId,
    question: prompt.slice(0, 200),
    model: modelName,
    priority: 'interactive',
    runTimeoutMs: 120_000,
    deadlineMs: eng.now() + 180_000,
    origin: { feature: 'workflow' },
    onCreated: id => { turnId = id; },
  }, (signal, onEvent) => {
    const p = eng.providers[providerId];
    if (!p) throw new Error(t('Không có kết nối này'));
    return p.run({
      request: { model: modelName, maxTokens: 2000, messages: [{ role: 'user', content: prompt }] },
      signal,
      onEvent,
    });
  });
  return {
    text: String((outcome && outcome.text) || ''),
    provider: providerId,
    model: String((outcome && outcome.model) || modelName),
    turnId,
  };
}

async function summarizeViaNode(eng, cfg) {
  const binding = findBindingFor(eng, cfg);
  if (!binding) throw new Error(t('Hội thoại chưa gắn trợ lý'));
  const assistant = eng.cskh.assistants.find(a => a.id === binding.assistantId);
  if (!assistant) throw new Error(t('Không có trợ lý này'));
  const res = await eng.cskh.summarizeConversation({
    binding,
    assistant,
    args: String(cfg.args || '2h'),
    postToChat: cfg.postToChat === true,
  });
  return {
    text: String((res && res.text) || ''),
    formatted: String((res && res.formatted) || (res && res.text) || ''),
    count: Number((res && res.count) || 0),
  };
}

async function reminderViaNode(eng, cfg) {
  const binding = findBindingFor(eng, cfg);
  if (!binding) throw new Error(t('Hội thoại chưa gắn trợ lý'));
  const assistant = eng.cskh.assistants.find(a => a.id === binding.assistantId);
  const input = String(cfg.input || cfg.text || '').trim();
  const parsed = parseReminderInput(input, eng.now());
  if (!parsed) throw new Error(t('Chưa nhận diện được thời gian. Ví dụ: 15:00 gửi bảng giá, mai 9h họp nhóm'));
  const rec = await eng.cskh.scheduleReminder({
    binding,
    assistant,
    title: parsed.title,
    dueAt: parsed.dueAt,
    creatorName: String(cfg.creatorName || 'Workflow'),
  });
  return {
    id: String((rec && rec.id) || ''),
    title: String((rec && rec.title) || parsed.title),
    dueAt: Number((rec && rec.dueAt) || parsed.dueAt),
    dueText: formatTimeVi(Number((rec && rec.dueAt) || parsed.dueAt)),
    zaloSynced: !!(rec && rec.zaloSynced),
    taskSynced: !!(rec && rec.taskSynced),
  };
}

async function teachViaNode(eng, cfg) {
  const assistantId = String(cfg.assistantId || '');
  const assistant = eng.cskh.assistants.find(a => a.id === assistantId) || eng.cskh.assistants[0];
  if (!assistant) throw new Error(t('Không có trợ lý này'));
  const res = await eng.cskh.teachKnowledge({
    assistant,
    role: 'owner',
    text: String(cfg.text || '').trim(),
  });
  return {
    saved: !!(res && res.saved),
    duplicate: !!(res && res.duplicate),
    pending: !!(res && res.pending),
    fact: String((res && res.fact) || ''),
  };
}

const nodes = {
  'aitrenmay.ask': async (cfg, _run, ctx) => askOnce(await ensureEngine(ctx), cfg || {}),
  'aitrenmay.summarizeChat': async (cfg, _run, ctx) => summarizeViaNode(await ensureEngine(ctx), cfg || {}),
  'aitrenmay.scheduleReminder': async (cfg, _run, ctx) => reminderViaNode(await ensureEngine(ctx), cfg || {}),
  'aitrenmay.teachKnowledge': async (cfg, _run, ctx) => teachViaNode(await ensureEngine(ctx), cfg || {}),
};

const routes = {
  'GET /status': async (_req, ctx) => {
    const eng = await ensureEngine(ctx);
    return {
      ok: true,
      assistants: eng.cskh.listAssistants().length,
      groups: eng.cskh.groups.length,
      overview: eng.overview(),
    };
  },
  'GET /assistants': async (_req, ctx) => {
    const eng = await ensureEngine(ctx);
    return {
      assistants: eng.cskh.listAssistants(),
      groups: eng.cskh.groups,
    };
  },
  'POST /ask': async (req, ctx) => askOnce(await ensureEngine(ctx), (req && req.body) || {}),
  'POST /summarize': async (req, ctx) => summarizeViaNode(await ensureEngine(ctx), (req && req.body) || {}),
  'POST /reminders': async (req, ctx) => reminderViaNode(await ensureEngine(ctx), (req && req.body) || {}),
  'POST /knowledge': async (req, ctx) => teachViaNode(await ensureEngine(ctx), (req && req.body) || {}),
};

/** @type {import('@deplao/plugin-sdk').PluginBackend} */
module.exports = {
  async activate(ctx) {
    await refreshLanguage(ctx && ctx.zagi, { force: true });
    await ensureEngine(ctx);
  },

  async deactivate() {
    const current = engine;
    engine = null;
    starting = null;
    if (current) {
      if (current.cskh) current.cskh.close();
      await current.close();
    }
  },

  aiProviders: {
    chatgpt: provider('chatgpt'),
    claude: provider('claude'),
    antigravity: provider('antigravity'),
    'gia-lap': provider('gia-lap'),
  },

  commands: Object.fromEntries(Object.entries(commands).map(([name, fn]) => [
    name,
    async (params, ctx) => {
      // The page reloads after a language change, so its calls also pick up the new language.
      await refreshLanguage(ctx && ctx.zagi);
      return fn(await ensureEngine(ctx), params && typeof params === 'object' && !Array.isArray(params) ? params : {}, ctx);
    },
  ])),

  nodes,
  routes,
};
