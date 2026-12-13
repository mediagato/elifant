'use strict';
// The built-in Doctor page, served by the daemon at GET /doctor.
//
// Nobody should need devtools to know if their own tool is working. Same-origin (served by the daemon itself), so it
// reaches the API with zero CORS drama on every install. A read-only watcher that surfaces what it sees in plain language.
const theme = require('./doctor-theme');

const tokens = Object.entries(theme).map(([k, v]) => `--${k}:${v};`).join(' ');
const asHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const asScript = (s) => JSON.stringify(String(s)).replace(/</g, '\\u003c');

module.exports = ({ name = 'elifantd' } = {}) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${asHtml(name)} &middot; Doctor</title>
<style>
  :root { ${tokens} }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif; padding:28px; }
  h1 { font:600 18px/1 ui-monospace,"JetBrains Mono",monospace; margin:0 0 4px; letter-spacing:.02em; }
  .sub { color:var(--dim); font-size:13px; margin-bottom:22px; }
  .big { display:flex; align-items:center; gap:14px; padding:18px 20px; background:var(--panel); border:1px solid var(--line); border-radius:14px; margin-bottom:18px; }
  .dot { width:14px; height:14px; border-radius:50%; background:var(--dim); flex:none; }
  .dot.ok { background:var(--ok); box-shadow:0 0 16px var(--ok); }
  .dot.bad { background:var(--bad); box-shadow:0 0 16px var(--bad); }
  .big .state { font:600 17px ui-monospace,monospace; }
  .big .meta { color:var(--dim); font-size:13px; margin-left:auto; text-align:right; word-break:break-all; max-width:50%; }
  .counts { display:flex; gap:14px; margin-bottom:18px; }
  .card { flex:1; background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:16px 18px; transition:background .4s; }
  .card.flash { background:var(--new); }
  .card .n { font:700 30px ui-monospace,monospace; }
  .card .lbl { color:var(--dim); font-size:12px; text-transform:uppercase; letter-spacing:.08em; }
  .card .delta { color:var(--ok); font-size:12px; height:14px; }
  .feeds { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  .feed { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:14px 16px; min-width:0; }
  .feed h2 { font:600 13px ui-monospace,monospace; color:var(--dim); text-transform:uppercase; letter-spacing:.08em; margin:0 0 10px; }
  .row { padding:8px 0; border-top:1px solid var(--line); font-size:13px; }
  .row:first-of-type { border-top:none; }
  .row.fresh { animation:pop 2s ease; }
  @keyframes pop { 0%{background:var(--new);} 100%{background:transparent;} }
  .row .t { color:var(--dim); font-size:11px; }
  .mono { font-family:ui-monospace,monospace; word-break:break-all; }
  .hint { margin-top:18px; color:var(--dim); font-size:13px; border-top:1px solid var(--line); padding-top:14px; }
  .pulse { display:inline-block; width:8px; height:8px; border-radius:50%; background:var(--ok); margin-right:7px; animation:blink 1.4s infinite; }
  @keyframes blink { 50%{opacity:.25;} }
  code { background:var(--code); padding:1px 6px; border-radius:5px; font-size:12px; }
</style>
</head>
<body>
  <h1>${asHtml(name)} &middot; Doctor</h1>
  <div class="sub">A live window into your memory. What you save shows up here within 2s. No devtools required.</div>

  <div class="big">
    <span class="dot" id="dot"></span>
    <span class="state" id="state">connecting&hellip;</span>
    <span class="meta" id="meta"></span>
  </div>

  <div class="counts">
    <div class="card" id="card-mem"><div class="lbl">Memories</div><div class="n" id="n-mem">&ndash;</div><div class="delta" id="d-mem"></div></div>
    <div class="card" id="card-cap"><div class="lbl">Captures</div><div class="n" id="n-cap">&ndash;</div><div class="delta" id="d-cap"></div></div>
  </div>

  <div class="feeds">
    <div class="feed"><h2><span class="pulse"></span>Newest memories</h2><div id="feed-mem"></div></div>
    <div class="feed"><h2><span class="pulse"></span>Newest captures</h2><div id="feed-cap"></div></div>
  </div>

  <div class="hint">
    Tip: save a memory through the API. It should appear on the left within 2s.
  </div>

<script>
const BASE = '';
const NAME = ${asScript(name)};
let prevMem = null, prevCap = null, seenMem = new Set(), seenCap = new Set(), firstPass = true;
async function j(p){ const r = await fetch(BASE+p); if(!r.ok) throw new Error(p+' '+r.status); return r.json(); }
function ago(ts){ if(!ts) return ''; const s=Math.max(0,(Date.now()-new Date(ts).getTime())/1000); if(s<60)return Math.round(s)+'s ago'; if(s<3600)return Math.round(s/60)+'m ago'; return Math.round(s/3600)+'h ago'; }
function rows(arr){ return Array.isArray(arr)?arr:(arr&&arr.memories)||[]; }
function flash(id){ const c=document.getElementById(id); c.classList.add('flash'); setTimeout(()=>c.classList.remove('flash'),700); }
async function tick(){
  try {
    const h = await j('/health');
    // reachable-but-unreadable is its own state: /health reports ok:false +
    // memory_read_error when the daemon is up but reads fail, and that must not
    // render as a green dot with zero counts.
    if (h.ok === false) {
      document.getElementById('dot').className = 'dot bad';
      document.getElementById('state').textContent = 'Brain reachable but reads are FAILING \\u00b7 v'+h.version;
      document.getElementById('meta').textContent = h.memory_read_error || h.dbPath || '';
    } else {
      document.getElementById('dot').className = 'dot ok';
      document.getElementById('state').textContent = 'Brain reachable \\u00b7 v'+h.version;
      document.getElementById('meta').textContent = h.dbPath||'';
    }
    const mem = h.memory_count;
    // ONE explicit bounded fetch serves both the count card and the feed (was:
    // two fetches of the ENTIRE event stream every tick, a read a flooded
    // stream makes fatal). null (fetch failed) renders as '–'
    // via setCount, never as 0.
    let caps = null; try { caps = rows(await j('/captures?limit=1000')); } catch {}
    const cap = caps == null ? null : caps.length;
    setCount('n-mem','d-mem','card-mem', mem, prevMem); prevMem = mem;
    setCount('n-cap','d-cap','card-cap', cap, prevCap); prevCap = cap;
    const mems = rows(await j('/memories')).slice().sort((a,b)=>String(b.updated_at||'').localeCompare(String(a.updated_at||''))).slice(0,7);
    renderFeed('feed-mem', mems.map(m=>({key:m.filename, main:m.filename, t:ago(m.updated_at||m.created_at)})), seenMem);
    const capFeed = (caps || []).slice().sort((a,b)=>String(b.ts||b.timestamp||'').localeCompare(String(a.ts||a.timestamp||''))).slice(0,7);
    renderFeed('feed-cap', capFeed.map(c=>({key:String(c.id), main:(c.type||'?')+' \\u00b7 '+shortData(c.data), t:ago(c.ts||c.timestamp)})), seenCap);
    firstPass = false;
  } catch(e){
    document.getElementById('dot').className = 'dot bad';
    document.getElementById('state').textContent = 'Brain unreachable \\u2014 is ' + NAME + ' running?';
    document.getElementById('meta').textContent = String(e.message||e);
  }
}
function setCount(nId,dId,cardId,val,prev){
  document.getElementById(nId).textContent = (val==null?'\\u2013':val);
  if(prev!=null && val>prev){ document.getElementById(dId).textContent='\\u2191 '+(val-prev)+' new'; flash(cardId); setTimeout(()=>document.getElementById(dId).textContent='',4000); }
}
function shortData(d){ if(d==null)return ''; const s=typeof d==='string'?d:JSON.stringify(d); const m=s.match(/site['"]?\\s*[:=]\\s*['"]?([^'",}]+)/); return (m?m[1]+' \\u00b7 ':'')+s.slice(0,46); }
function renderFeed(id, items, seen){
  const el=document.getElementById(id);
  el.innerHTML = items.map(it=>{
    const fresh = !firstPass && !seen.has(it.key);
    return '<div class="row '+(fresh?'fresh':'')+'"><div class="mono">'+esc(it.main)+'</div><div class="t">'+(it.t||'')+'</div></div>';
  }).join('') || '<div class="row" style="color:var(--dim)">nothing yet</div>';
  items.forEach(it=>seen.add(it.key));
}
function esc(s){ return String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }
tick(); setInterval(tick, 2000);
</script>
</body>
</html>`;
