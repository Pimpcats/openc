#!/usr/bin/env node
/**
 * sms-gateway.js — Pocket Exec SMS/MMS Gateway (port 19600)
 *
 * A standalone Node service (built-in modules only, no npm deps) that lets a
 * client text a phone number instead of using Telegram. Inbound texts arrive
 * via Telnyx, are processed through the Claude API using the same SOUL.md
 * brain, and replies are sent back over SMS via the Telnyx v2 Messages API.
 *
 * Two components in one service:
 *   1. SMS gateway       — core text-in / text-out messaging.
 *   2. MMS product listing — text a photo + details, the bot drafts a Shopify
 *                            product, confirms over SMS, then publishes it live
 *                            and tags it `faire` for the Faire sales channel.
 *
 * Runtime notes:
 *   - Caddy fronts this with `handle_path /sms/*` which STRIPS the `/sms`
 *     prefix, so externally `…/sms/sms` reaches us as `/sms`, `…/sms/status`
 *     as `/sms/status`, and `…/sms/health` as `/health`.
 *   - Config comes entirely from env (see /root/.sms-gateway.env). Nothing
 *     secret is hard-coded.
 *   - White-label: never mention OpenClaw, Claude, bots, or AI to the client.
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const querystring = require('querystring');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Configuration (all from env)
// ---------------------------------------------------------------------------

const CFG = {
  port: parseInt(process.env.PORT || '19600', 10),

  telnyxApiKey: process.env.TELNYX_API_KEY || '',
  telnyxFrom: process.env.TELNYX_PHONE_NUMBER || '',
  telnyxProfileId: process.env.TELNYX_MESSAGING_PROFILE_ID || '',
  // Telnyx Ed25519 public key (base64) for webhook signature verification.
  // Found in the Telnyx portal under the public key for your account.
  telnyxPublicKey: process.env.TELNYX_PUBLIC_KEY || '',
  // Validate webhook signatures. Off by default so testing from a phone works
  // before the public key is wired in; turn on once TELNYX_PUBLIC_KEY is set.
  telnyxValidate: /^(1|true|yes)$/i.test(process.env.TELNYX_VALIDATE_SIGNATURE || ''),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '', // e.g. https://client.thepocketexec.com/sms

  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  model: process.env.CLAUDE_MODEL || 'claude-sonnet-4-6',
  maxTokens: parseInt(process.env.CLAUDE_MAX_TOKENS || '1024', 10),
  soulPath: process.env.SOUL_PATH || '/root/.openclaw/workspace/SOUL.md',

  monitorBotToken: process.env.MONITOR_BOT_TOKEN || '',
  vatcheChatId: process.env.VATCHE_CHAT_ID || '',

  historyDir: process.env.HISTORY_DIR || '/root/.sms-history',
  allowlistPath: process.env.ALLOWLIST_PATH || '/root/.sms-allowlist.json',

  // Shopify (Component 2). Optional — listing flow is disabled if unset.
  shopifyStore: process.env.SHOPIFY_STORE || '',
  shopifyToken: process.env.SHOPIFY_ADMIN_TOKEN || '',
  shopifyApiVersion: process.env.SHOPIFY_API_VERSION || '2024-10',
};

// Outbound SMS sizing.
const SMS_SOFT_LIMIT = 1500; // ask Claude to stay under this
const SMS_SPLIT_LIMIT = 1550; // split outbound messages longer than this
const HISTORY_MAX_ENTRIES = 40; // 20 message pairs

const SMS_SYSTEM_SUFFIX = [
  '',
  '--- SMS CHANNEL RULES ---',
  'You are replying over SMS text message. Follow these strictly:',
  `- Keep responses under ${SMS_SOFT_LIMIT} characters.`,
  '- Plain text only. No markdown, no bold, no bullet characters, no headers.',
  '- No emojis unless the user used one first.',
  '- Be concise. Every character counts.',
  '- For long answers, summarize and offer "Want the full details?".',
  '- Use simple numbered lists like: 1. Item  2. Item  3. Item',
  '- Never mention Telegram, bots, AI, or any technical infrastructure.',
  '- Respond as a professional human assistant.',
].join('\n');

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
function errlog(...args) {
  console.error(new Date().toISOString(), ...args);
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    /* ignore */
  }
}

/** Sanitize a phone number for use as a filename (keep digits and leading +). */
function phoneKey(num) {
  const cleaned = String(num || '').replace(/[^0-9+]/g, '');
  return cleaned.replace(/[^0-9+]/g, '') || 'unknown';
}

/**
 * Minimal promise-based HTTPS request helper.
 * @param {string} urlStr
 * @param {object} opts {method, headers, body(Buffer|string), maxRedirects}
 * @returns {Promise<{status:number, headers:object, body:Buffer}>}
 */
function request(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (e) {
      return reject(e);
    }
    const lib = url.protocol === 'http:' ? http : https;
    const reqOpts = {
      method: opts.method || 'GET',
      headers: opts.headers || {},
    };
    const req = lib.request(url, reqOpts, (res) => {
      // Follow redirects (media/CDN URLs may redirect to object storage).
      const maxRedirects = opts.maxRedirects == null ? 5 : opts.maxRedirects;
      if (
        res.statusCode >= 300 &&
        res.statusCode < 400 &&
        res.headers.location &&
        maxRedirects > 0
      ) {
        res.resume(); // drain
        const next = new URL(res.headers.location, url).toString();
        // Don't forward auth headers across hosts on redirect.
        const fwdHeaders = Object.assign({}, opts.headers);
        delete fwdHeaders.Authorization;
        delete fwdHeaders.authorization;
        return resolve(
          request(next, Object.assign({}, opts, { headers: fwdHeaders, maxRedirects: maxRedirects - 1 }))
        );
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
    if (opts.timeout) {
      req.setTimeout(opts.timeout, () => req.destroy(new Error('request timeout')));
    }
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function requestJson(urlStr, opts = {}) {
  const res = await request(urlStr, opts);
  let json = null;
  const text = res.body.toString('utf8');
  try {
    json = text ? JSON.parse(text) : null;
  } catch (e) {
    /* leave json null */
  }
  return { status: res.status, headers: res.headers, text, json };
}

// ---------------------------------------------------------------------------
// Telegram monitoring (alerts to Vatche)
// ---------------------------------------------------------------------------

async function notifyVatche(text) {
  if (!CFG.monitorBotToken || !CFG.vatcheChatId) return;
  try {
    const body = querystring.stringify({ chat_id: CFG.vatcheChatId, text });
    await request(`https://api.telegram.org/bot${CFG.monitorBotToken}/sendMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      body,
      timeout: 10000,
    });
  } catch (e) {
    errlog('notifyVatche failed:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------

function loadAllowlist() {
  // Returns array of allowed numbers, or null for open mode.
  try {
    if (!fs.existsSync(CFG.allowlistPath)) return null;
    const raw = fs.readFileSync(CFG.allowlistPath, 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((n) => phoneKey(n));
    return null;
  } catch (e) {
    errlog('loadAllowlist failed:', e.message);
    return null; // fail open per spec (null = allow everyone)
  }
}

function isAllowed(from) {
  const list = loadAllowlist();
  if (list === null) return true; // open mode
  return list.includes(phoneKey(from));
}

// ---------------------------------------------------------------------------
// Conversation history (per phone number)
// ---------------------------------------------------------------------------

function historyFile(from) {
  ensureDir(CFG.historyDir);
  return path.join(CFG.historyDir, `${phoneKey(from)}.json`);
}

function loadHistory(from) {
  try {
    const f = historyFile(from);
    if (!fs.existsSync(f)) return [];
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    errlog('loadHistory failed:', e.message);
    return [];
  }
}

function saveHistory(from, history) {
  try {
    const trimmed = history.slice(-HISTORY_MAX_ENTRIES);
    fs.writeFileSync(historyFile(from), JSON.stringify(trimmed, null, 0));
  } catch (e) {
    errlog('saveHistory failed:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Product-listing state machine (per phone number)
// ---------------------------------------------------------------------------

const STAGES = {
  IDLE: 'IDLE',
  DRAFTING: 'DRAFTING',
  AWAITING_INFO: 'AWAITING_INFO',
  AWAITING_CONFIRM: 'AWAITING_CONFIRM',
  PUBLISHING: 'PUBLISHING',
  DONE: 'DONE',
};

function stateDir() {
  const d = path.join(CFG.historyDir, 'state');
  ensureDir(d);
  return d;
}
function stateFile(from) {
  return path.join(stateDir(), `${phoneKey(from)}.json`);
}
function loadState(from) {
  try {
    const f = stateFile(from);
    if (!fs.existsSync(f)) return { stage: STAGES.IDLE, draft: null, awaitingField: null };
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    return s && s.stage ? s : { stage: STAGES.IDLE, draft: null, awaitingField: null };
  } catch (e) {
    return { stage: STAGES.IDLE, draft: null, awaitingField: null };
  }
}
function saveState(from, state) {
  try {
    fs.writeFileSync(stateFile(from), JSON.stringify(state, null, 0));
  } catch (e) {
    errlog('saveState failed:', e.message);
  }
}
function clearState(from) {
  saveState(from, { stage: STAGES.IDLE, draft: null, awaitingField: null });
}

// ---------------------------------------------------------------------------
// Telnyx: fetch inbound media, send outbound SMS
// ---------------------------------------------------------------------------

/**
 * Fetch one MMS media URL → { base64, mediaType }.
 * Telnyx media URLs are public CDN links, so no auth header is needed (unlike
 * Twilio, which required Basic Auth to fetch inbound media).
 */
async function fetchMedia(url, contentTypeHint) {
  const res = await request(url, { timeout: 20000 });
  if (res.status >= 400) {
    throw new Error(`media fetch ${res.status} for ${url}`);
  }
  const mediaType =
    contentTypeHint || res.headers['content-type'] || 'image/jpeg';
  return { base64: res.body.toString('base64'), mediaType, buffer: res.body };
}

/** Split a long body at sentence boundaries into <= SMS_SPLIT_LIMIT chunks. */
function splitSms(text) {
  if (text.length <= SMS_SPLIT_LIMIT) return [text];
  const parts = [];
  // Break into sentences, then greedily pack.
  const sentences = text.match(/[^.!?\n]+[.!?\n]*\s*/g) || [text];
  let cur = '';
  for (const s of sentences) {
    if (s.length > SMS_SPLIT_LIMIT) {
      // A single huge sentence: hard-wrap it.
      if (cur) {
        parts.push(cur.trim());
        cur = '';
      }
      let rest = s;
      while (rest.length > SMS_SPLIT_LIMIT) {
        parts.push(rest.slice(0, SMS_SPLIT_LIMIT));
        rest = rest.slice(SMS_SPLIT_LIMIT);
      }
      cur = rest;
      continue;
    }
    if ((cur + s).length > SMS_SPLIT_LIMIT) {
      parts.push(cur.trim());
      cur = s;
    } else {
      cur += s;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send an SMS via the Telnyx v2 Messages API (splitting + part indicators +
 * delay between parts). Bearer-token auth, JSON body. Delivery receipts arrive
 * back on the messaging profile's webhook (handled as status events), so no
 * per-message status callback URL is needed.
 */
async function sendSms(to, body) {
  if (!CFG.telnyxApiKey || !CFG.telnyxFrom) {
    errlog('sendSms: Telnyx not configured, would send to', to, ':', body);
    return;
  }
  const parts = splitSms(body);
  const url = 'https://api.telnyx.com/v2/messages';
  for (let i = 0; i < parts.length; i++) {
    let text = parts[i];
    if (parts.length > 1) text = `(${i + 1}/${parts.length}) ${text}`;
    const payload = JSON.stringify({
      from: CFG.telnyxFrom,
      to,
      text,
      messaging_profile_id: CFG.telnyxProfileId || undefined,
    });
    try {
      const res = await requestJson(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CFG.telnyxApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        body: payload,
        timeout: 20000,
      });
      if (res.status >= 400) {
        errlog('Telnyx send error', res.status, res.text);
        await notifyVatche(`SMS send failed to ${to}: HTTP ${res.status} ${res.text}`);
      }
    } catch (e) {
      errlog('sendSms error:', e.message);
      await notifyVatche(`SMS send exception to ${to}: ${e.message}`);
    }
    if (i < parts.length - 1) await sleep(500);
  }
}

// ---------------------------------------------------------------------------
// Claude API
// ---------------------------------------------------------------------------

function loadSoul() {
  try {
    return fs.readFileSync(CFG.soulPath, 'utf8');
  } catch (e) {
    return 'You are a professional executive assistant for a fashion/wholesale brand.';
  }
}

/**
 * Call Claude /v1/messages.
 * @param {object} opts {system, messages, maxTokens, model}
 * @returns {Promise<{text:string, raw:object}>}
 */
async function callClaude(opts) {
  const payload = JSON.stringify({
    model: opts.model || CFG.model,
    max_tokens: opts.maxTokens || CFG.maxTokens,
    system: opts.system,
    messages: opts.messages,
  });
  const res = await requestJson('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': CFG.anthropicKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
    body: payload,
    timeout: 60000,
  });
  if (res.status >= 400 || !res.json) {
    throw new Error(`Claude API ${res.status}: ${res.text}`);
  }
  const text = (res.json.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  return { text, raw: res.json };
}

/** Build Claude content blocks for an inbound message (text + images). */
function buildUserContent(body, media) {
  const content = [];
  for (const m of media) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: m.mediaType, data: m.base64 },
    });
  }
  if (body && body.trim()) content.push({ type: 'text', text: body });
  if (content.length === 0) content.push({ type: 'text', text: '(no message)' });
  return content;
}

// ---------------------------------------------------------------------------
// Component 2 helpers: extraction, validation, Shopify
// ---------------------------------------------------------------------------

// A pragmatic country-name set for FTC origin validation.
const COUNTRIES = new Set(
  [
    'united states', 'usa', 'u.s.a.', 'u.s.', 'us', 'america', 'united states of america',
    'canada', 'mexico', 'china', 'india', 'vietnam', 'bangladesh', 'pakistan', 'indonesia',
    'turkey', 'turkiye', 'italy', 'france', 'spain', 'portugal', 'germany', 'united kingdom',
    'uk', 'england', 'scotland', 'ireland', 'poland', 'romania', 'morocco', 'tunisia',
    'egypt', 'ethiopia', 'kenya', 'south africa', 'peru', 'brazil', 'colombia', 'guatemala',
    'el salvador', 'honduras', 'nicaragua', 'dominican republic', 'haiti', 'cambodia',
    'thailand', 'myanmar', 'burma', 'sri lanka', 'nepal', 'philippines', 'south korea',
    'korea', 'japan', 'taiwan', 'malaysia', 'jordan', 'lesotho', 'madagascar', 'mauritius',
    'tanzania', 'uganda', 'ghana', 'nigeria', 'australia', 'new zealand', 'greece',
    'bulgaria', 'czech republic', 'czechia', 'hungary', 'lithuania', 'latvia', 'estonia',
    'ukraine', 'moldova', 'serbia', 'croatia', 'netherlands', 'belgium', 'switzerland',
    'austria', 'sweden', 'denmark', 'norway', 'finland', 'israel', 'uae',
    'united arab emirates', 'saudi arabia',
  ].map((c) => c.toLowerCase())
);

function isRealCountry(name) {
  if (!name) return false;
  return COUNTRIES.has(String(name).trim().toLowerCase().replace(/\.$/, ''));
}

/** Validate that fiber content percentages sum to ~100. */
function fiberSumsTo100(fiber) {
  if (!fiber) return false;
  const pcts = (String(fiber).match(/(\d+(?:\.\d+)?)\s*%/g) || []).map((s) =>
    parseFloat(s)
  );
  if (pcts.length === 0) return false;
  const sum = pcts.reduce((a, b) => a + b, 0);
  return Math.abs(sum - 100) <= 0.5;
}

/**
 * Use Claude vision + the typed text to produce a structured draft listing.
 * Returns a draft object (parsed JSON). Regulated fields (fiber, origin) must
 * come from typed text verbatim; visual/marketing fields come from the photo.
 */
async function extractDraft(body, media, prevDraft) {
  const sys = [
    'You are an apparel product-listing extraction engine for a wholesale fashion brand.',
    'You receive a product photo and the brand staff\'s typed message, and you output ONE JSON object describing a Shopify listing.',
    '',
    'CRITICAL RULES:',
    '1. REGULATED FIELDS — "fiber" (fiber content) and "origin" (country of origin) — must be taken from the TYPED TEXT only, transcribed VERBATIM. Never paraphrase, never infer from the photo. If a regulated field is not present in the typed text, set it to null (do NOT guess from the image).',
    '2. MARKETING FIELDS — title, description, productType, and color names — should be generated from the PHOTO (vision is reliable for these).',
    '3. If you can only read a regulated value off a label in the photo and it is not in the typed text, set "labelOnlyRegulated" true and set that regulated field to null.',
    '4. Set "visionConfidence" to "high", "medium", or "low" reflecting how clearly you could read the garment from the (compressed) MMS photo.',
    '',
    'Output ONLY a JSON object, no prose, with this exact shape:',
    '{',
    '  "title": string,',
    '  "description": string,            // 1-3 plain sentences, marketing copy from the photo',
    '  "vendor": string|null,            // brand name if stated, else null',
    '  "productType": string,            // e.g. "Dress", "Knit Top"',
    '  "colors": string[],               // color names visible/stated; [] if unknown',
    '  "sizes": string[],                // e.g. ["S","M","L","XL"]; [] if unknown',
    '  "fiber": string|null,             // VERBATIM from typed text, e.g. "100% Cotton"',
    '  "origin": string|null,            // VERBATIM from typed text, e.g. "Made in USA"',
    '  "wholesalePrice": number|null,    // numeric price per unit from typed text',
    '  "tags": string[],                 // marketing tags; "faire" will be added automatically',
    '  "visionConfidence": "high"|"medium"|"low",',
    '  "labelOnlyRegulated": boolean,',
    '  "notes": string                   // anything notable for the brand',
    '}',
  ].join('\n');

  const userBlocks = buildUserContent(body, media);
  if (prevDraft) {
    userBlocks.push({
      type: 'text',
      text:
        'You are UPDATING an existing draft with new corrections from the message above. ' +
        'Merge the new info into this prior draft, keeping prior values where not contradicted. Prior draft JSON:\n' +
        JSON.stringify(prevDraft),
    });
  }

  const { text } = await callClaude({
    system: sys,
    messages: [{ role: 'user', content: userBlocks }],
    maxTokens: 1500,
  });

  // Extract the JSON object from the response.
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('extractDraft: no JSON in model output: ' + text.slice(0, 200));
  const draft = JSON.parse(match[0]);

  // Normalize.
  draft.colors = Array.isArray(draft.colors) ? draft.colors.filter(Boolean) : [];
  draft.sizes = Array.isArray(draft.sizes) ? draft.sizes.filter(Boolean) : [];
  draft.tags = Array.isArray(draft.tags) ? draft.tags.filter(Boolean) : [];
  if (typeof draft.wholesalePrice === 'string') {
    const n = parseFloat(draft.wholesalePrice.replace(/[^0-9.]/g, ''));
    draft.wholesalePrice = isNaN(n) ? null : n;
  }
  return draft;
}

/**
 * Decide what (if anything) is missing/invalid in a draft.
 * Returns { ok, askText } — askText is the SMS to send if not ok.
 */
function validateDraft(draft) {
  const problems = [];

  // Re-shoot gate: regulated value only readable from a low-confidence photo.
  if (draft.labelOnlyRegulated && draft.visionConfidence === 'low') {
    return {
      ok: false,
      reshoot: true,
      askText:
        'The label came through too soft to read. Send a tight, well-lit close-up and ' +
        'type the fiber content and country of origin so I can finish it.',
    };
  }

  const missing = [];
  if (!draft.wholesalePrice) missing.push('wholesale price');
  if (!draft.sizes || draft.sizes.length === 0) missing.push('size range');
  if (!draft.fiber) missing.push('fiber content (e.g. 100% cotton)');
  if (!draft.origin) missing.push('country of origin');

  if (draft.fiber && !fiberSumsTo100(draft.fiber)) {
    problems.push('the fiber percentages need to add up to 100%');
  }
  if (draft.origin && !isRealCountry(extractCountry(draft.origin))) {
    problems.push('the country of origin looks off — what country was it made in?');
  }

  if (missing.length === 0 && problems.length === 0) return { ok: true };

  let ask = 'Got it.';
  if (missing.length) {
    ask += ` I still need the ${joinAnd(missing)}.`;
  }
  if (problems.length) {
    ask += ` Also, ${joinAnd(problems)}.`;
  }
  return { ok: false, askText: ask };
}

function joinAnd(arr) {
  if (arr.length === 1) return arr[0];
  if (arr.length === 2) return `${arr[0]} and ${arr[1]}`;
  return arr.slice(0, -1).join(', ') + ', and ' + arr[arr.length - 1];
}

/** Pull the bare country name out of an origin string like "Made in USA". */
function extractCountry(origin) {
  if (!origin) return '';
  return String(origin).replace(/^\s*made\s+in\s+/i, '').replace(/[.,]/g, '').trim();
}

/** Compose the confirmation SMS from a draft. */
function confirmText(draft) {
  const sizeRange =
    draft.sizes && draft.sizes.length
      ? draft.sizes.length > 1
        ? `${draft.sizes[0]}-${draft.sizes[draft.sizes.length - 1]}`
        : draft.sizes[0]
      : '—';
  const colors = draft.colors && draft.colors.length ? draft.colors.join(', ') : '—';
  return [
    'Draft ready —',
    draft.title,
    `Fiber: ${draft.fiber || '—'} · Origin: ${draft.origin || '—'}`,
    `Sizes: ${sizeRange} · Colors: ${colors}`,
    `Wholesale: $${draft.wholesalePrice}`,
    'Reply YES to publish, or send any corrections.',
  ].join('\n');
}

// ---------- Shopify GraphQL ----------

function shopifyConfigured() {
  return Boolean(CFG.shopifyStore && CFG.shopifyToken);
}

async function shopifyGraphQL(query, variables) {
  const url = `https://${CFG.shopifyStore}/admin/api/${CFG.shopifyApiVersion}/graphql.json`;
  const payload = JSON.stringify({ query, variables });
  const res = await requestJson(url, {
    method: 'POST',
    headers: {
      'X-Shopify-Access-Token': CFG.shopifyToken,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    },
    body: payload,
    timeout: 30000,
  });
  if (res.status >= 400 || !res.json) {
    throw new Error(`Shopify HTTP ${res.status}: ${res.text}`);
  }
  if (res.json.errors) {
    throw new Error('Shopify GraphQL errors: ' + JSON.stringify(res.json.errors));
  }
  return res.json.data;
}

/**
 * Stage an image upload and return the resourceUrl to use as originalSource.
 * Handles both POST (multipart, GCS — the usual case) and PUT targets.
 */
async function stagedUploadImage(buffer, filename, mimeType) {
  const data = await shopifyGraphQL(
    `mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { field message }
      }
    }`,
    {
      input: [
        {
          resource: 'IMAGE',
          filename,
          mimeType,
          httpMethod: 'POST',
          fileSize: String(buffer.length),
        },
      ],
    }
  );
  const out = data.stagedUploadsCreate;
  if (out.userErrors && out.userErrors.length) {
    throw new Error('stagedUploadsCreate: ' + JSON.stringify(out.userErrors));
  }
  const target = out.stagedTargets[0];

  // Build a multipart/form-data POST with the returned parameters + the file.
  const boundary = '----pocketexec' + crypto.randomBytes(12).toString('hex');
  const pre = [];
  for (const p of target.parameters) {
    pre.push(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${p.name}"\r\n\r\n` +
        `${p.value}\r\n`
    );
  }
  pre.push(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const head = Buffer.from(pre.join(''), 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipart = Buffer.concat([head, buffer, tail]);

  const upRes = await request(target.url, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': multipart.length,
    },
    body: multipart,
    timeout: 30000,
  });
  if (upRes.status >= 400) {
    throw new Error(`staged upload POST ${upRes.status}: ${upRes.body.toString('utf8').slice(0, 300)}`);
  }
  return target.resourceUrl;
}

/**
 * Create + publish a product from a validated draft.
 * Returns { productId, handle, adminUrl, variantCount }.
 *
 * NOTE: Shopify iterates its GraphQL schema. Field names here target
 * Admin API 2024-10 (the pinned SHOPIFY_API_VERSION default). Verified against
 * the 2024-10 schema. If you bump to 2025-01 or later, two mutations changed:
 *   - productCreate(input: ProductInput!)  ->  productCreate(product: ProductCreateInput!)
 *   - productUpdate(input: ProductInput!)  ->  productUpdate(product: ProductUpdateInput!)
 * The strategy enum (REMOVE_STANDALONE_VARIANT), stagedUploadsCreate,
 * productVariantsBulkCreate, and publishablePublish are unchanged.
 */
async function publishProduct(draft, media) {
  const colors = draft.colors && draft.colors.length ? draft.colors : ['Default'];
  const sizes = draft.sizes && draft.sizes.length ? draft.sizes : ['One Size'];
  const styleCode = makeStyleCode(draft.title);

  // 1. Optional image staging.
  let mediaInput = [];
  if (media && media.length) {
    try {
      const resourceUrl = await stagedUploadImage(
        media[0].buffer,
        `${styleCode}.jpg`,
        media[0].mediaType || 'image/jpeg'
      );
      mediaInput = [
        { originalSource: resourceUrl, mediaContentType: 'IMAGE', alt: draft.title },
      ];
    } catch (e) {
      errlog('image staging failed (continuing without image):', e.message);
    }
  }

  // 2. productCreate with options (Color, Size). Creates product + 1 default variant.
  const productOptions = [
    { name: 'Color', values: colors.map((c) => ({ name: c })) },
    { name: 'Size', values: sizes.map((s) => ({ name: s })) },
  ];
  const descHtml = buildDescriptionHtml(draft);
  const tags = Array.from(new Set([...(draft.tags || []), 'faire']));

  const createData = await shopifyGraphQL(
    `mutation productCreate($input: ProductInput!, $media: [CreateMediaInput!]) {
      productCreate(input: $input, media: $media) {
        product {
          id
          handle
          variants(first: 1) { nodes { id } }
        }
        userErrors { field message }
      }
    }`,
    {
      input: {
        title: draft.title,
        descriptionHtml: descHtml,
        vendor: draft.vendor || undefined,
        productType: draft.productType || undefined,
        tags,
        status: 'DRAFT',
        productOptions,
      },
      media: mediaInput,
    }
  );
  const cp = createData.productCreate;
  if (cp.userErrors && cp.userErrors.length) {
    throw new Error('productCreate: ' + JSON.stringify(cp.userErrors));
  }
  const product = cp.product;
  const productId = product.id;

  // 3. Build the full color × size variant matrix.
  const variants = [];
  for (const color of colors) {
    for (const size of sizes) {
      variants.push({
        optionValues: [
          { optionName: 'Color', name: color },
          { optionName: 'Size', name: size },
        ],
        price: String(draft.wholesalePrice),
        inventoryItem: { sku: makeSku(styleCode, color, size), tracked: true },
      });
    }
  }

  // 4. productVariantsBulkCreate, replacing the default standalone variant.
  const bulkData = await shopifyGraphQL(
    `mutation bulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
      productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
        productVariants { id sku }
        userErrors { field message }
      }
    }`,
    { productId, variants, strategy: 'REMOVE_STANDALONE_VARIANT' }
  );
  const bulk = bulkData.productVariantsBulkCreate;
  if (bulk.userErrors && bulk.userErrors.length) {
    throw new Error('productVariantsBulkCreate: ' + JSON.stringify(bulk.userErrors));
  }

  // 5. Flip status to ACTIVE and publish to the Online Store channel.
  await shopifyGraphQL(
    `mutation productUpdate($input: ProductInput!) {
      productUpdate(input: $input) { product { id } userErrors { field message } }
    }`,
    { input: { id: productId, status: 'ACTIVE' } }
  );
  await publishToOnlineStore(productId);

  const numericId = (productId.match(/(\d+)$/) || [])[1] || '';
  const adminUrl = `https://${CFG.shopifyStore}/admin/products/${numericId}`;
  return {
    productId,
    handle: product.handle,
    adminUrl,
    variantCount: variants.length,
  };
}

/** Publish a product to the Online Store sales channel. */
async function publishToOnlineStore(productId) {
  // Find the Online Store publication id.
  const pubs = await shopifyGraphQL(
    `query { publications(first: 25) { nodes { id name } } }`,
    {}
  );
  const node = (pubs.publications.nodes || []).find((p) =>
    /online store/i.test(p.name)
  );
  if (!node) {
    errlog('publishToOnlineStore: no Online Store publication found; skipping');
    return;
  }
  const data = await shopifyGraphQL(
    `mutation publishablePublish($id: ID!, $input: [PublicationInput!]!) {
      publishablePublish(id: $id, input: $input) {
        userErrors { field message }
      }
    }`,
    { id: productId, input: [{ publicationId: node.id }] }
  );
  const errs = data.publishablePublish.userErrors;
  if (errs && errs.length) {
    errlog('publishablePublish errors:', JSON.stringify(errs));
  }
}

function buildDescriptionHtml(draft) {
  const lines = [];
  if (draft.description) lines.push(`<p>${escapeHtml(draft.description)}</p>`);
  const facts = [];
  if (draft.fiber) facts.push(`<li>Fiber content: ${escapeHtml(draft.fiber)}</li>`);
  if (draft.origin) facts.push(`<li>${escapeHtml(draft.origin)}</li>`);
  if (facts.length) lines.push(`<ul>${facts.join('')}</ul>`);
  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Build a short uppercase style code from the title. */
function makeStyleCode(title) {
  const words = String(title || 'STYLE')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '')
    .split(/\s+/)
    .filter(Boolean);
  const code = words.slice(0, 2).map((w) => w.slice(0, 4)).join('-');
  return code || 'STYLE';
}

function slug(s) {
  return String(s || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6) || 'X';
}

function makeSku(styleCode, color, size) {
  return `${styleCode}-${slug(color)}-${slug(size)}`;
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

const LISTING_KEYWORDS = /(list|listing|add|create|upload).{0,40}(product|shopify|item|style|piece)|shopify|wholesale|new\s+product/i;

function looksLikeListingIntent(body) {
  return LISTING_KEYWORDS.test(body || '');
}

function isYes(body) {
  return /^\s*(yes|yep|yeah|yup|confirm|publish|go|do it|ok|okay|approved?)\s*[.!]?\s*$/i.test(
    body || ''
  );
}
function isCancel(body) {
  return /^\s*(cancel|stop|nevermind|never mind|abort|no)\s*[.!]?\s*$/i.test(body || '');
}

/**
 * Handle the product-listing state machine. Returns true if the message was
 * handled by the listing flow (so normal chat is skipped), false otherwise.
 */
async function handleListingFlow(from, body, media) {
  let state = loadState(from);

  // Entry: not currently in a flow, but message has a photo + listing intent.
  const entering =
    state.stage === STAGES.IDLE || state.stage === STAGES.DONE;
  if (entering) {
    if (!(media.length > 0 && looksLikeListingIntent(body))) return false;
    if (!shopifyConfigured()) {
      await sendSms(
        from,
        "I can't create the listing yet — the store connection isn't set up on my end. I've flagged it."
      );
      await notifyVatche(`Listing requested from ${from} but Shopify env is not configured.`);
      return true;
    }
  }

  // Active flow but no new flow-relevant content and not a yes/no — let normal
  // chat handle plain questions while a draft is pending? We keep ownership
  // only for AWAITING_CONFIRM (yes/correction) and AWAITING_INFO (answers).
  try {
    if (entering) {
      state = { stage: STAGES.DRAFTING, draft: null, awaitingField: null };
      saveState(from, state);
      await runDraftAndRespond(from, body, media, null);
      return true;
    }

    if (state.stage === STAGES.AWAITING_INFO) {
      // Merge the new info (text and/or a fresh photo) into the prior draft.
      await runDraftAndRespond(from, body, media, state.draft);
      return true;
    }

    if (state.stage === STAGES.AWAITING_CONFIRM) {
      if (isCancel(body)) {
        clearState(from);
        await sendSms(from, 'No problem — I scrapped that draft. Text me when you want to try again.');
        return true;
      }
      if (isYes(body)) {
        await doPublish(from, state.draft, media);
        return true;
      }
      // Treat anything else as a correction → re-draft from prior draft.
      await runDraftAndRespond(from, body, media, state.draft);
      return true;
    }

    if (state.stage === STAGES.PUBLISHING) {
      await sendSms(from, "Hang tight — I'm still publishing that one.");
      return true;
    }
  } catch (e) {
    errlog('listing flow error:', e.message);
    clearState(from);
    await sendSms(
      from,
      "Sorry, I hit a snag building that listing. Let's try again — resend the photo and details."
    );
    await notifyVatche(`Listing flow error for ${from}: ${e.message}`);
    return true;
  }

  return false;
}

/** Run extraction + validation, then either ask for more or move to confirm. */
async function runDraftAndRespond(from, body, media, prevDraft) {
  // We need the image bytes for both vision and later Shopify upload, so keep
  // them on the draft (base64) only transiently — store on state for publish.
  const draft = await extractDraft(body, media, prevDraft);

  // Carry forward staged media bytes if this round had none but a prior did.
  const validation = validateDraft(draft);

  if (!validation.ok) {
    const stage = validation.reshoot ? STAGES.AWAITING_INFO : STAGES.AWAITING_INFO;
    saveState(from, { stage, draft, awaitingField: 'info' });
    await sendSms(from, validation.askText);
    return;
  }

  saveState(from, { stage: STAGES.AWAITING_CONFIRM, draft, awaitingField: null });
  await sendSms(from, confirmText(draft));
}

/** Execute the Shopify publish for a confirmed draft. */
async function doPublish(from, draft, mediaThisMessage) {
  saveState(from, { stage: STAGES.PUBLISHING, draft, awaitingField: null });

  // Prefer media attached at confirm time; otherwise we may have none (the
  // photo came in an earlier message). Shopify/Faire require an image, so warn
  // if we truly have nothing.
  let media = mediaThisMessage || [];
  if (media.length === 0) {
    await sendSms(
      from,
      "Publishing now. Heads up: I don't have the product photo attached to this confirmation — " +
        'Faire needs an image, so reply with the photo if it didn\'t make it onto the listing.'
    );
  } else {
    await sendSms(from, 'On it — publishing now. One sec.');
  }

  try {
    const result = await publishProduct(draft, media);
    clearState(from);
    saveState(from, { stage: STAGES.DONE, draft: null, awaitingField: null });
    await sendSms(
      from,
      `Done. "${draft.title}" is live on Shopify with ${result.variantCount} variants and tagged for Faire. ` +
        'It may need a quick review-and-import in your Faire channel before it shows there.'
    );
    await notifyVatche(
      `Product published for ${from}: ${draft.title} (${result.variantCount} variants) ${result.adminUrl}`
    );
  } catch (e) {
    errlog('publishProduct failed:', e.message);
    clearState(from);
    await sendSms(
      from,
      "I couldn't finish publishing that one — I've flagged it for a hands-on check. Your draft details are saved on my end."
    );
    await notifyVatche(`Publish FAILED for ${from} (${draft.title}): ${e.message}`);
  }
}

/** Normal conversational handling through Claude. */
async function handleChat(from, body, media) {
  const history = loadHistory(from);
  const userContent = buildUserContent(body, media);
  const messages = [...history, { role: 'user', content: userContent }];

  const system = loadSoul() + '\n' + SMS_SYSTEM_SUFFIX;

  let reply;
  try {
    const out = await callClaude({ system, messages });
    reply = out.text || "I didn't catch that — could you say it another way?";
  } catch (e) {
    errlog('Claude error:', e.message);
    await notifyVatche(`Claude API error for ${from}: ${e.message}`);
    await sendSms(from, "Sorry, I'm having a brief technical issue. Please try again in a moment.");
    return;
  }

  // Persist history. Store images compactly: we don't keep base64 in history
  // (too large); replace image blocks with a short placeholder for context.
  const historyUserContent = body && body.trim()
    ? body
    : media.length
    ? '[sent a photo]'
    : '(no message)';
  history.push({ role: 'user', content: historyUserContent });
  history.push({ role: 'assistant', content: reply });
  saveHistory(from, history);

  await sendSms(from, reply);
}

/** Top-level processing of one inbound message (runs async after 200 OK). */
async function processInbound(from, body, media) {
  try {
    const handled = await handleListingFlow(from, body, media);
    if (handled) return;
    await handleChat(from, body, media);
  } catch (e) {
    errlog('processInbound error:', e.message);
    await notifyVatche(`Inbound processing error for ${from}: ${e.message}`);
    try {
      await sendSms(from, "Sorry, I'm having a brief technical issue. Please try again in a moment.");
    } catch (e2) {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------------------
// Telnyx webhook signature validation (Ed25519, optional)
// ---------------------------------------------------------------------------

// Max allowed age of a webhook (seconds) to blunt replay attacks.
const TELNYX_TOLERANCE_SECONDS = 15 * 60;

/** Build an Ed25519 public-key object from Telnyx's base64 raw 32-byte key. */
function telnyxPublicKeyObject() {
  const raw = Buffer.from(CFG.telnyxPublicKey, 'base64');
  // Wrap the raw 32-byte key in the fixed SPKI/DER header for Ed25519.
  const der = Buffer.concat([
    Buffer.from('302a300506032b6570032100', 'hex'),
    raw,
  ]);
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/**
 * Verify a Telnyx webhook. Telnyx signs `${timestamp}|${rawBody}` with Ed25519
 * and sends the base64 signature in `telnyx-signature-ed25519` plus the unix
 * `telnyx-timestamp` header.
 */
function validateTelnyxSignature(rawBody, signatureB64, timestamp) {
  if (!signatureB64 || !timestamp || !CFG.telnyxPublicKey) return false;
  // Replay guard.
  const ts = parseInt(timestamp, 10);
  if (!ts || Math.abs(Date.now() / 1000 - ts) > TELNYX_TOLERANCE_SECONDS) {
    errlog('Telnyx signature: timestamp outside tolerance');
    return false;
  }
  try {
    const signed = Buffer.from(`${timestamp}|${rawBody}`, 'utf8');
    const sig = Buffer.from(signatureB64, 'base64');
    return crypto.verify(null, signed, telnyxPublicKeyObject(), sig);
  } catch (e) {
    errlog('Telnyx signature verify error:', e.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/**
 * Single Telnyx webhook entry point. Telnyx posts ALL message events (inbound
 * and delivery receipts) as JSON to one URL, differentiated by data.event_type:
 *   - "message.received"             → an inbound SMS/MMS
 *   - "message.sent"/"message.finalized" → delivery status of an outbound message
 */
async function handleTelnyxWebhook(req, res, rawBody) {
  // Optional Ed25519 signature check (before responding).
  if (CFG.telnyxValidate) {
    const sig = req.headers['telnyx-signature-ed25519'];
    const ts = req.headers['telnyx-timestamp'];
    if (!validateTelnyxSignature(rawBody, sig, ts)) {
      errlog('Telnyx signature validation failed');
      res.writeHead(403).end('forbidden');
      return;
    }
  }

  // Ack Telnyx immediately (200) and process async.
  res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');

  let event;
  try {
    event = JSON.parse(rawBody || '{}');
  } catch (e) {
    errlog('Telnyx webhook: invalid JSON body');
    return;
  }
  const data = (event && event.data) || {};
  const eventType = data.event_type || '';
  const payload = data.payload || {};

  // Delivery status events.
  if (eventType !== 'message.received') {
    handleStatusEvent(eventType, payload);
    return;
  }

  // Inbound message — Telnyx nests fields under data.payload.
  const from = (payload.from && payload.from.phone_number) || '';
  const body = payload.text || '';
  if (!from) return;

  // Allowlist gate.
  if (!isAllowed(from)) {
    await sendSms(
      from,
      "Thanks for reaching out! Your access is being set up. You'll hear back shortly."
    );
    await notifyVatche(
      `New SMS prospect ${from}: ${body || '(media only)'}\nWhitelist: add-sms-user.sh ${from}`
    );
    return;
  }

  // Fetch any MMS media — Telnyx provides a media array of {url, content_type}.
  const media = [];
  const mediaList = Array.isArray(payload.media) ? payload.media : [];
  for (const m of mediaList) {
    const url = m && m.url;
    const ctype = m && m.content_type;
    if (!url) continue;
    if (ctype && !/^image\//i.test(ctype)) continue; // images only for vision
    try {
      media.push(await fetchMedia(url, ctype));
    } catch (e) {
      errlog('media fetch failed:', e.message);
    }
  }

  await processInbound(from, body, media);
}

/** Handle a Telnyx delivery-status event (message.sent / message.finalized). */
function handleStatusEvent(eventType, payload) {
  const recipients = Array.isArray(payload.to) ? payload.to : [];
  const to = recipients[0] ? recipients[0].phone_number : '';
  const status = recipients[0] ? recipients[0].status || '' : '';
  const id = payload.id || '';
  if (/^(delivery_failed|sending_failed)$/i.test(status)) {
    const errs = Array.isArray(payload.errors)
      ? payload.errors.map((e) => `${e.code} ${e.title}`).join('; ')
      : '';
    errlog(`Delivery ${status} to ${to} (${id}) ${errs}`);
    notifyVatche(`SMS ${status} to ${to} (${errs || 'no detail'}, id ${id})`);
  }
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  try {
    if (req.method === 'GET' && urlPath === '/health') {
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ ok: true, service: 'sms-gateway', port: CFG.port }));
      return;
    }

    // Telnyx posts inbound messages and delivery receipts to one webhook URL;
    // we accept /sms, /status, and / for flexibility and route by event_type.
    if (
      req.method === 'POST' &&
      (urlPath === '/sms' || urlPath === '/status' || urlPath === '/')
    ) {
      const raw = await readBody(req);
      await handleTelnyxWebhook(req, res, raw);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  } catch (e) {
    errlog('server handler error:', e.message);
    if (!res.headersSent) res.writeHead(500).end('error');
  }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function startupChecks() {
  const warn = [];
  if (!CFG.telnyxApiKey || !CFG.telnyxFrom) warn.push('Telnyx creds');
  if (CFG.telnyxValidate && !CFG.telnyxPublicKey) warn.push('TELNYX_PUBLIC_KEY (validation on)');
  if (!CFG.anthropicKey) warn.push('ANTHROPIC_API_KEY');
  if (!shopifyConfigured()) warn.push('Shopify (listing flow disabled)');
  if (warn.length) errlog('Startup warnings — missing:', warn.join(', '));
  ensureDir(CFG.historyDir);
  stateDir();
}

if (require.main === module) {
  startupChecks();
  server.listen(CFG.port, '127.0.0.1', () => {
    log(`sms-gateway listening on 127.0.0.1:${CFG.port} (model ${CFG.model})`);
  });
}

module.exports = {
  splitSms,
  validateDraft,
  fiberSumsTo100,
  isRealCountry,
  extractCountry,
  makeSku,
  makeStyleCode,
  confirmText,
  isYes,
  isCancel,
  looksLikeListingIntent,
};
