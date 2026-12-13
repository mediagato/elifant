#!/usr/bin/env node
'use strict';
// Measure three ways of embedding one long text with the bundled nomic model: the whole text in one pass (today),
// the whole text with the onnx CPU memory arena off, and about 1,000-token chunks mean-pooled. Built for
// mrmags#30 (a long memory takes up to 6.5 GB). Nothing real goes in: the texts are made up from word lists below.
//
//   node scripts/measure-embed-modes.js all [--sizes 332,1130,...]   the whole report, as markdown, on stdout
//   node scripts/measure-embed-modes.js size <whole|noarena|chunks> <tokens>   one process, one JSON line
//   node scripts/measure-embed-modes.js corpus <whole|noarena|chunks> <out.json>   one process, vectors for the made-up corpus
//
// Peak RSS is per process (process.resourceUsage().maxRSS), so every size and every mode is its own process; a figure
// from a process that also did other work would not be the cost of that embed. Needs the model: `npm run fetch-model`.
// Run it on a machine with 16 GB free: the largest size holds gigabytes.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODES = ['whole', 'noarena', 'chunks'];
const CHUNK_TOKENS = 1000;
const DIM = 768;
const DOC_PREFIX = 'search_document: ';
const QUERY_PREFIX = 'search_query: ';
const ISSUE_SIZES = [332, 1130, 2328, 4904, 7532]; // the issue's table

// ---- made-up text ---------------------------------------------------------------------------------------------------
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const COMMON = 'the and of to in was it for with on as at by an be this that from or are had not but they which their said about after when then some into over also been more most would could should while because between during before again another still'.split(' ');
const TOPICS = {
  garden: 'garden tomato compost soil seedling mulch prune harvest trellis watering rainfall weeds fence shed greenhouse raised bed bulbs perennial herbs basil frost'.split(' '),
  renewal: 'licence renewal invoice vendor contract terms quote payment deadline signature discount tier seats annual quarterly purchase order approval budget procurement'.split(' '),
  travel: 'flight airport passport hotel itinerary luggage train ticket museum harbour booking visa rental coastline hostel boarding layover currency customs souvenir'.split(' '),
  kitchen: 'recipe oven simmer garlic onion flour dough butter skillet marinade roast sauce pantry whisk broth seasoning casserole knife cutting board spice'.split(' '),
  fitness: 'training run mileage squat deadlift stretching recovery protein sleep heart pace interval bike stamina warmup injury knee marathon rowing yoga'.split(' '),
  music: 'guitar album chorus melody setlist concert vinyl tempo rehearsal drummer bassline lyrics encore tuning amplifier chord record label festival acoustic'.split(' '),
  network: 'router switch firewall subnet latency gateway bandwidth packet uplink wireless cable rack server patch outage monitoring failover address port tunnel'.split(' '),
  weather: 'forecast humidity pressure rainfall wind gust front storm drought frost thaw sunrise barometer radar season temperature cloud fog hail tide'.split(' '),
  health: 'doctor appointment prescription symptoms allergy dentist checkup vaccine insurance clinic referral blood pressure therapy diagnosis refill nurse recovery'.split(' '),
  finance: 'mortgage savings interest deposit statement taxes refund ledger retirement account balance audit deduction receipt credit transfer payroll expense reserve'.split(' '),
  school: 'homework teacher exam grade lecture semester essay library tutor syllabus campus project deadline reading seminar lab notes quiz scholarship dorm'.split(' '),
  car: 'engine brake tire oil filter mileage service dealer warranty battery transmission inspection alignment coolant wiper registration insurance fuel garage dashboard'.split(' '),
};
const TOPIC_NAMES = Object.keys(TOPICS);

function sentence(r, primary, secondary) {
  const n = 8 + Math.floor(r() * 7);
  const words = [];
  for (let i = 0; i < n; i++) {
    const x = r();
    const pool = x < 0.3 ? COMMON : x < 0.85 ? TOPICS[primary] : TOPICS[secondary];
    words.push(pool[Math.floor(r() * pool.length)]);
  }
  return words.join(' ') + '.';
}

// text of about `words` words, mostly `primary`, partly `secondary`
function makeText(seed, primary, secondary, words) {
  const r = rng(seed);
  const out = [];
  let n = 0;
  while (n < words) { const s = sentence(r, primary, secondary); out.push(s); n += s.split(' ').length; }
  return out.join(' ');
}

function sizedText(tokenize, seed, tokens) {
  let words = Math.round(tokens * 1.0);
  for (let i = 0; i < 6; i++) {
    const text = makeText(seed, 'garden', 'renewal', words);
    const got = tokenize(DOC_PREFIX + text, { maxLength: 100000 }).ids.length;
    if (Math.abs(got - tokens) <= Math.max(3, tokens * 0.01)) return { text, tokens: got };
    words = Math.max(5, Math.round(words * tokens / got));
  }
  const text = makeText(seed, 'garden', 'renewal', words);
  return { text, tokens: tokenize(DOC_PREFIX + text, { maxLength: 100000 }).ids.length };
}

// ---- the embedder, three ways ---------------------------------------------------------------------------------------
async function open(mode) {
  const ort = require('onnxruntime-node');
  const { MODEL_PATH } = require('../src/embed/model-meta');
  const { tokenize } = require('../src/embed/tokenizer');
  if (!fs.existsSync(MODEL_PATH)) throw new Error(`no model at ${MODEL_PATH}: run npm run fetch-model`);
  const opts = { executionProviders: ['cpu'], graphOptimizationLevel: 'all' };
  if (mode === 'noarena') { opts.enableCpuMemArena = false; opts.enableMemPattern = false; }
  const session = await ort.InferenceSession.create(MODEL_PATH, opts);

  // the sum of the hidden states over one run, and its token count
  async function run(ids) {
    const n = ids.length;
    const feeds = {
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, (v) => BigInt(v)), [1, n]),
      attention_mask: new ort.Tensor('int64', new BigInt64Array(n).fill(1n), [1, n]),
      token_type_ids: new ort.Tensor('int64', new BigInt64Array(n), [1, n]),
    };
    const out = await session.run(feeds);
    const data = (out.last_hidden_state || out[session.outputNames[0]]).data;
    if (data.length !== n * DIM) throw new Error(`expected ${n * DIM} floats, got ${data.length}`);
    const sum = new Float64Array(DIM);
    for (let i = 0; i < n; i++) for (let j = 0; j < DIM; j++) sum[j] += data[i * DIM + j];
    return { sum, n };
  }
  const unit = (sum, n) => { const v = Array.from(sum, (x) => x / n); const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)); return v.map((x) => x / norm); };

  async function embed(text, prefix = DOC_PREFIX) {
    if (mode !== 'chunks') {
      const { ids } = tokenize(prefix + text, { maxLength: 100000 });
      const { sum, n } = await run(ids);
      return { vec: unit(sum, n), tokens: ids.length, chunks: 1 };
    }
    const all = tokenize(prefix + text, { maxLength: 100000 }).ids;
    const pre = tokenize(prefix, { maxLength: 100000 }).ids.slice(1, -1);
    const cls = all[0]; const sep = all[all.length - 1];
    const body = all.slice(1 + pre.length, -1);
    const total = new Float64Array(DIM); let count = 0; let chunks = 0;
    for (let at = 0; at === 0 || at < body.length; at += CHUNK_TOKENS) {
      const ids = [cls, ...pre, ...body.slice(at, at + CHUNK_TOKENS), sep];
      const { sum, n } = await run(ids);
      for (let j = 0; j < DIM; j++) total[j] += sum[j];
      count += n; chunks++;
    }
    return { vec: unit(total, count), tokens: all.length, chunks };
  }
  return { embed, tokenize };
}

const mb = (kb) => Math.round(kb / 1024);

async function sizeOne(mode, tokens) {
  const m = await open(mode);
  const { text, tokens: got } = sizedText(m.tokenize, 7, tokens);
  const t0 = Date.now();
  const r = await m.embed(text);
  const secs = (Date.now() - t0) / 1000;
  const usage = process.resourceUsage();
  const rssNow = process.memoryUsage().rss;
  console.log(JSON.stringify({ mode, asked: tokens, tokens: got, chunks: r.chunks, seconds: Math.round(secs * 10) / 10, peak_rss_mb: mb(usage.maxRSS), rss_after_mb: Math.round(rssNow / 1048576), finite: r.vec.every(Number.isFinite) }));
}

// ---- the made-up corpus ---------------------------------------------------------------------------------------------
function corpus(n) {
  const r = rng(2026);
  const docs = [];
  for (let i = 0; i < n; i++) {
    const p = TOPIC_NAMES[i % TOPIC_NAMES.length];
    let s = TOPIC_NAMES[Math.floor(r() * TOPIC_NAMES.length)];
    if (s === p) s = TOPIC_NAMES[(TOPIC_NAMES.indexOf(p) + 5) % TOPIC_NAMES.length];
    const x = r();
    const words = x < 0.5 ? 80 + Math.floor(r() * 300) : x < 0.8 ? 400 + Math.floor(r() * 1100) : x < 0.95 ? 1500 + Math.floor(r() * 2000) : 3500 + Math.floor(r() * 800);
    docs.push({ id: `doc${i}`, primary: p, secondary: s, text: makeText(1000 + i, p, s, words) });
  }
  const queries = [];
  for (let i = 0; i < 40; i++) {
    const a = TOPIC_NAMES[Math.floor(r() * TOPIC_NAMES.length)];
    const b = TOPIC_NAMES[Math.floor(r() * TOPIC_NAMES.length)];
    const pick = (t) => TOPICS[t][Math.floor(r() * TOPICS[t].length)];
    queries.push({ id: `q${i}`, text: `${pick(a)} ${pick(a)} ${pick(b)}` });
  }
  return { docs, queries };
}

async function corpusOne(mode, out, n) {
  const m = await open(mode);
  const { docs, queries } = corpus(n);
  const res = { mode, docs: [], queries: [], t0: Date.now() };
  for (const d of docs) { const e = await m.embed(d.text); res.docs.push({ id: d.id, tokens: e.tokens, vec: e.vec }); }
  const q = await open('whole'); // queries are short and always read whole
  for (const x of queries) res.queries.push({ id: x.id, vec: (await q.embed(x.text, QUERY_PREFIX)).vec });
  res.seconds = Math.round((Date.now() - res.t0) / 1000);
  res.peak_rss_mb = mb(process.resourceUsage().maxRSS);
  fs.writeFileSync(out, JSON.stringify(res));
  console.log(JSON.stringify({ mode, docs: res.docs.length, seconds: res.seconds, peak_rss_mb: res.peak_rss_mb }));
}

function top5(res) {
  return res.queries.map((q) => res.docs
    .map((d) => ({ id: d.id, s: d.vec.reduce((a, x, i) => a + x * q.vec[i], 0) }))
    .sort((a, b) => b.s - a.s || (a.id < b.id ? -1 : 1)).slice(0, 5).map((x) => x.id));
}

// ---- the report -----------------------------------------------------------------------------------------------------
function child(args) {
  const r = spawnSync(process.execPath, [__filename, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) return { error: `exit ${r.status}${r.signal ? ` signal ${r.signal}` : ''}: ${(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}` };
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

function sizes(list) {
  console.log('| tokens asked | tokens got | mode | seconds | peak RSS MB | RSS after MB | chunks |\n|---|---|---|---|---|---|---|');
  for (const n of list) for (const mode of MODES) {
    const r = child(['size', mode, String(n)]);
    console.log(r.error ? `| ${n} | - | ${mode} | UNKNOWN: ${r.error} | | | |` : `| ${n} | ${r.tokens} | ${mode} | ${r.seconds} | ${r.peak_rss_mb} | ${r.rss_after_mb} | ${r.chunks} |`);
  }
}

function agree(docs, withNoarena) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'embed-modes-'));
  const res = {};
  for (const mode of (withNoarena ? MODES : MODES.filter((m) => m !== 'noarena'))) {
    const f = path.join(dir, `${mode}.json`);
    const r = child(['corpus', mode, f, String(docs)]);
    if (r.error) { console.log(`\ncorpus ${mode}: UNKNOWN: ${r.error}`); continue; }
    res[mode] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  if (res.whole) {
    const base = top5(res.whole);
    const cnt = res.whole.docs.map((d) => d.tokens);
    const long = (id) => res.whole.docs.find((d) => d.id === id).tokens > CHUNK_TOKENS;
    console.log(`\ncorpus: ${res.whole.docs.length} made-up documents, ${res.whole.queries.length} queries; documents over ${CHUNK_TOKENS} tokens: ${cnt.filter((t) => t > CHUNK_TOKENS).length}, longest ${Math.max(...cnt)} tokens`);
    console.log('\n| mode | top-5 agreement with whole | queries with identical top 5 | queries whose top 5 hold a long document (whole) | agreement on those |', '\n|---|---|---|---|---|');
    for (const mode of MODES.filter((x) => x !== 'whole' && res[x])) {
      const t = top5(res[mode]);
      let agree = 0; let same = 0; let la = 0; let ln = 0;
      t.forEach((row, i) => {
        const a = row.filter((id) => base[i].includes(id)).length;
        agree += a; if (a === 5 && row.join() === base[i].join()) same++;
        if (base[i].some(long)) { la += a; ln++; }
      });
      console.log(`| ${mode} | ${(100 * agree / (5 * t.length)).toFixed(1)}% | ${same} of ${t.length} | ${ln} | ${ln ? (100 * la / (5 * ln)).toFixed(1) + '%' : 'n/a'} |`);
    }
    for (const mode of MODES) if (res[mode]) console.log(`\ncorpus run ${mode}: ${res[mode].seconds} s, peak RSS ${res[mode].peak_rss_mb} MB`);
  }
}

(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'size') return sizeOne(a, Number(b));
  if (cmd === 'corpus') return corpusOne(a, b, Number(process.argv[5] || 60));
  if (cmd === 'sizes' || cmd === 'agree' || cmd === 'all') {
    const flag = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
    if (cmd !== 'agree') sizes(flag('--sizes') ? flag('--sizes').split(',').map(Number) : ISSUE_SIZES);
    if (cmd !== 'sizes') agree(Number(flag('--docs') || 60), process.argv.includes('--with-noarena'));
    return;
  }
  console.error('usage: measure-embed-modes.js sizes [--sizes a,b,c] | agree [--docs N] [--with-noarena] | all | size <mode> <tokens> | corpus <mode> <out.json> [docs]');
  process.exit(2);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
