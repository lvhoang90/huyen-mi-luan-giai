import { clientIp } from './ip.js';
import { runReminders } from './reminders.js';
import { sendMail } from './auth.js';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { normalizeProfile, buildChart } from '../src/engine/index.js';
import { buildSystemBlocks, PHASE_LIST, LENSES } from './persona.js';
import { demoReply } from './demo.js';
import { openDb } from './db.js';
import { createApi } from './routes.js';
import { safeZaloUrl } from './zalo.js';
import { upgradePrices } from './upgrade.js';

try { process.loadEnvFile(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env')); } catch {}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +process.env.PORT || 5173;
// Đếm token mỗi lượt để theo dõi bộ nhớ đệm: đọc từ đệm (rẻ) so với ghi đệm và tính đủ giá. Chỉ ghi con số, không ghi nội dung.
const logUsage = (u, phase) => { try { if (u) console.log(`[usage] ${phase} in=${u.input_tokens} cache_read=${u.cache_read_input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens}`); } catch {} };
const MODEL = process.env.HUYENMY_MODEL || 'claude-sonnet-5-5';
const isProd = process.env.NODE_ENV === 'production';
const hasKey = !!process.env.ANTHROPIC_API_KEY;
const client = hasKey ? new Anthropic() : null;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const db = openDb(process.env.DATABASE_FILE || path.join(DATA_DIR, 'huyenmy.db'));
const api = createApi({ db });
const ZALO_URL = safeZaloUrl(process.env.ZALO_URL);
const ACCESS_CODE = (process.env.HUYENMY_ACCESS_CODE || '').trim();   // để trống = ai cũng vào được

// ---- mã truy cập: so sánh hằng thời gian, đếm lần nhập sai theo IP ----
const norm = (v) => String(v ?? '').trim().toLowerCase(); // không phân biệt hoa thường: điện thoại hay tự viết hoa chữ đầu
const sha = (v) => crypto.createHash('sha256').update(norm(v)).digest();
const codeOk = (v) => !ACCESS_CODE || crypto.timingSafeEqual(sha(v ?? ''), sha(ACCESS_CODE));
const fails = new Map();
const lockedOut = (ip) => (fails.get(ip) ?? []).filter((t) => Date.now() - t < 10 * 60_000).length >= 8;
const noteFail = (ip) => fails.set(ip, [...(fails.get(ip) ?? []).filter((t) => Date.now() - t < 10 * 60_000), Date.now()]);

// ---- giới hạn tần suất đơn giản theo IP ----
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 20;
}
// Giới hạn chung cho mọi API theo IP (chống cạo dữ liệu hàng loạt); rộng hơn giới hạn riêng của buổi trò chuyện.
const apiHits = new Map();
function apiLimited(ip) {
  const now = Date.now(), arr = (apiHits.get(ip) ?? []).filter((t) => now - t < 60_000);
  arr.push(now); apiHits.set(ip, arr);
  return arr.length > 240;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of apiHits) if (!v.some((t) => now - t < 60_000)) apiHits.delete(k); }, 60_000).unref();
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k); }, 60_000).unref();

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > max) { reject(new Error('Nội dung quá lớn')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('JSON không hợp lệ')); } });
    req.on('error', reject);
  });
}

function cleanMessages(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('Thiếu tin nhắn');
  const out = [];
  for (const m of raw.slice(-40)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = String(m.content ?? '').slice(0, 4000).trim();
    if (!content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content += '\n\n' + content; else out.push({ role: m.role, content });
  }
  if (!out.length || out[out.length - 1].role !== 'user') throw new Error('Tin nhắn cuối phải của người dùng');
  if (out[0].role === 'assistant') out.unshift({ role: 'user', content: '(Cuộc trò chuyện bắt đầu.)' });
  return out;
}

function handleUnlock(req, res) {
  const ip = clientIp(req);
  if (lockedOut(ip)) return json(res, 429, { error: 'Bạn nhập sai nhiều lần. Hãy thử lại sau ít phút nhé.' });
  return readBody(req, 1024).then((b) => {
    if (codeOk(b.code)) return json(res, 200, { ok: true });
    noteFail(ip); return json(res, 401, { error: 'Mã chưa đúng, bạn kiểm tra lại giúp My nhé.' });
  }).catch((e) => json(res, 400, { error: e.message }));
}

async function handleChat(req, res) {
  const ip = clientIp(req);
  if (ACCESS_CODE) {
    if (lockedOut(ip)) return json(res, 429, { error: 'Bạn nhập sai nhiều lần. Hãy thử lại sau ít phút nhé.' });
    if (!codeOk(req.headers['x-access-code'])) { noteFail(ip); return json(res, 401, { error: 'Cần mã truy cập để trò chuyện với My.', locked: true }); }
  }
  if (limited(ip)) return json(res, 429, { error: 'My cần thở một chút - bạn đợi một lát rồi nói tiếp nhé.' });
  const who = api.chatGate(req, res); if (!who) return;
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, 400, { error: e.message }); }
  let profile, messages, chart;
  const phase = PHASE_LIST.includes(body.phase) ? body.phase : 'companion';
  try { profile = normalizeProfile(body.profile); messages = cleanMessages(body.messages); chart = buildChart(profile); }
  catch (e) { return json(res, 400, { error: e.message }); }

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const t0 = Date.now(); let ttft = null, reply = '';
  const lastUser = messages[messages.length - 1]?.content ?? '', prevReplies = messages.filter((m) => m.role === 'assistant').map((m) => m.content), userHistory = messages.filter((m) => m.role === 'user').map((m) => m.content).join(' ');
  const minute = Number.isFinite(+body.minute) ? Math.min(60, Math.max(0, +body.minute)) : null;
  const record = (ok, usage = null) => { try { api.recordTurn({ actor: who.actor, sid: body.sid, phase, minute, ms: Date.now() - t0, ttft, reply, userMsg: lastUser, userHistory, prevReplies, ok, usage, ut: messages.filter((m) => m.role === 'user').length }); } catch (e) { console.error('[turn]', e.message); } };

  if (!client) {
    send({ demo: true });
    const text = demoReply({ phase, profile, chart, messages });
    reply = text;
    for (const part of text.match(/.{1,24}/gs)) { send({ t: part }); await new Promise((r) => setTimeout(r, 15)); }
    record(true); send({ done: true }); return res.end();
  }

  const system = buildSystemBlocks(phase, profile, chart, messages, { minute, tz: body.tz, lens: Object.hasOwn(LENSES, body.lens) ? body.lens : null, resumeGreet: typeof body.resumeGreet === 'string' ? body.resumeGreet : null, resumeLast: typeof body.resumeLast === 'string' ? body.resumeLast : null, tarot: Array.isArray(body.tarot) ? body.tarot.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 77).slice(0, 7) : null, tarotTopic: typeof body.tarotTopic === 'string' ? body.tarotTopic.slice(0, 20) : null });
  const stream = client.messages.stream({ model: MODEL, max_tokens: phase === 'reading' ? 1400 : 1000, thinking: { type: 'between_tools' }, system, messages });
  res.on('close', () => { try { stream.abort(); } catch {} });
  stream.on('text', (t) => { if (ttft == null) ttft = Date.now() - t0; reply += t; send({ t }); });
  try { const fin = await stream.finalMessage(); logUsage(fin.usage, phase); record(true, fin.usage); send({ done: true }); }
  catch (e) {
    record(false);
    console.error('[anthropic]', e?.status ?? '', e?.message);
    send({ error: 'Đường truyền tới My đang chập chờn. Bạn thử nói lại giúp My nhé.' });
  }
  res.end();
}

// ---- static / vite ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8' };
let vite = null;
if (!isProd) {
  const { createServer } = await import('vite');
  vite = await createServer({ root, server: { middlewareMode: true }, appType: 'spa' });
}
// Nén sẵn (brotli, gzip) và nhớ trong bộ nhớ: tệp tĩnh chỉ đổi khi dựng lại. Nginx của bản cài cũ không nén tệp .js nên máy chủ tự nén, trình duyệt yếu hoặc mạng chậm (như khi mở trong Zalo) tải nhẹ hơn nhiều.
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest']), zcache = new Map();
function compressed(file, ext, acceptEncoding) {
  if (!COMPRESSIBLE.has(ext)) return null;
  const enc = /\bbr\b/.test(acceptEncoding) ? 'br' : /\bgzip\b/.test(acceptEncoding) ? 'gzip' : null; if (!enc) return null;
  const key = `${file}|${fs.statSync(file).mtimeMs}|${enc}`; let buf = zcache.get(key);
  if (!buf) { const raw = fs.readFileSync(file); buf = enc === 'br' ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }) : zlib.gzipSync(raw, { level: 6 }); zcache.set(key, buf); }
  return { enc, buf };
}
function serveStatic(req, res) {
  const dist = path.join(root, 'dist');
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = path.normalize(path.join(dist, p));
  if (!file.startsWith(dist)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  const ext = path.extname(file);
  const headers = { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': ext === '.html' || /^\/(sw\.js|manifest\.webmanifest|robots\.txt|sitemap\.xml)$/.test(p) ? 'no-cache' : /^\/(icons|art)\//.test(p) ? 'public, max-age=86400' : 'public, max-age=31536000, immutable' };
  const z = compressed(file, ext, String(req.headers['accept-encoding'] ?? ''));
  if (z) { res.writeHead(200, { ...headers, 'Content-Encoding': z.enc, 'Content-Length': z.buf.length, Vary: 'Accept-Encoding' }); return res.end(req.method === 'HEAD' ? undefined : z.buf); }
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

http.createServer(async (req, res) => {
  let { pathname } = new URL(req.url, 'http://x');
  // Tiêu đề bảo vệ chung: không cho trang khác nhúng vào khung, khóa thẻ base và object; HSTS khi đi qua HTTPS.
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
  if (String(req.headers['x-forwarded-proto'] ?? '') === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  if (pathname.startsWith('/api/') && apiLimited(clientIp(req))) return json(res, 429, { error: 'Bạn thao tác hơi nhanh, đợi một chút rồi thử lại nhé.' });
  if (pathname.startsWith('/api/') && await api.handle(req, res, pathname)) return;
  if (pathname === '/admin' || pathname === '/admin/') { req.url = '/admin.html'; pathname = '/admin.html'; }
  if (pathname === '/kham-pha' || pathname === '/kham-pha/') { req.url = '/kham-pha.html'; pathname = '/kham-pha.html'; }
  if (pathname === '/tarot' || pathname === '/tarot/') { req.url = '/tarot.html'; pathname = '/tarot.html'; }
  if (pathname === '/goc-cua-toi' || pathname === '/goc-cua-toi/') { req.url = '/goc-cua-toi.html'; pathname = '/goc-cua-toi.html'; }
  if (pathname === '/.well-known/assetlinks.json') { // liên kết tài sản số để ứng dụng Android (TWA) mở trang này toàn màn hình, không thanh địa chỉ
    const pkg = (process.env.ANDROID_PACKAGE ?? '').trim(), fps = (process.env.ANDROID_SHA256 ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const body = pkg && fps.length ? [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: fps } }] : [];
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' }); return res.end(JSON.stringify(body));
  }
  if (pathname === '/api/status' && req.method === 'GET') return json(res, 200, { ai: hasKey, model: hasKey ? MODEL : null, locked: !!ACCESS_CODE, accounts: api.accountsOn, zalo: ZALO_URL, upgrade: upgradePrices() });
  if (pathname === '/api/unlock' && req.method === 'POST') return handleUnlock(req, res);
  if (pathname === '/api/chat' && req.method === 'POST') return handleChat(req, res).catch((e) => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'Lỗi máy chủ' }); else res.end(); });
  if (vite) return vite.middlewares(req, res);
  serveStatic(req, res);
}).listen(PORT, () => console.log(`Huyền My Luận Giải - http://localhost:${PORT}  (AI: ${hasKey ? MODEL : 'DEMO, chưa có ANTHROPIC_API_KEY'}; mã truy cập: ${ACCESS_CODE ? 'BẬT' : 'tắt'}; tài khoản: ${api.accountsOn ? 'BẬT' : 'tắt'}; quản trị: ${api.adminConfigured ? 'có' : 'chưa đặt ADMIN_EMAILS'})`));

// Email nhắc quay lại (chỉ gửi cho người đã tự chọn nhận): bật bằng HUYENMY_REMINDERS=on và PUBLIC_URL=https://tên-miền
if (process.env.HUYENMY_REMINDERS === 'on' && api.accountsOn && process.env.PUBLIC_URL && process.env.RESEND_API_KEY) {
  const tick = () => runReminders({ db, mail: (m) => sendMail(m, process.env), now: Date.now(), baseUrl: process.env.PUBLIC_URL.replace(/\/$/, ''), zaloUrl: ZALO_URL, log: (m) => console.error(m) })
    .then((n) => n && console.log(`[reminder] đã gửi ${n} thư nhắc`)).catch((e) => console.error('[reminder]', e.message));
  setTimeout(tick, 2 * 60_000); setInterval(tick, 60 * 60_000);
  console.log('Email nhắc quay lại: BẬT');
}
