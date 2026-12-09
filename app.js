'use strict';
/*
 * Cómo funciona sin internet:
 * Quien reparte arma la ronda (categoría, palabra, impostores) y la empaqueta en un código de 7 letras.
 * Cada celular decodifica el mismo código y calcula, de forma determinística, quiénes son los impostores.
 * Cada celular solo muestra el rol de SU número de jugador.
 */

// ---------- utilidades ----------
const $ = (s) => document.querySelector(s);
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 símbolos, sin I/O/0/1
const MASK30 = 0x3fffffff;
const MUL = 0x2545f491 | 1;
const ADD = 0x15a4e35;
let MUL_INV = MUL;
for (let i = 0; i < 5; i++) MUL_INV = Math.imul(MUL_INV, 2 - Math.imul(MUL, MUL_INV));

function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function rand(n) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; }
const store = {
  get(k, d) { try { const v = localStorage.getItem('imp.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('imp.' + k, JSON.stringify(v)); } catch {} },
};

// ---------- datos ----------
const CATS = window.CATEGORIAS.map((c) => {
  const seen = new Set();
  const words = [];
  for (const raw of c.palabras.split('\n')) {
    const w = raw.trim();
    if (!w || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    words.push(w);
  }
  return { id: c.id, name: c.nombre, emoji: c.emoji, adult: !!c.adulto, words };
});
const DATA_HASH = fnv(CATS.map((c) => c.id + ':' + c.words.join('|')).join('#'));
const DATA_VER = [0, 5, 10, 15].map((s) => ALPHA[(DATA_HASH >>> s) & 31]).join('');

// ---------- código de ronda ----------
// payload (30 bits): seed 8 | palabra 10 | categoría 6 | pista 1 | impostores-1 2 | jugadores-3 3
function encodeRound(r) {
  const p = (r.seed | (r.word << 8) | (r.cat << 18) | ((r.hint ? 1 : 0) << 24) | ((r.impostors - 1) << 25) | ((r.players - 3) << 27)) >>> 0;
  const x = ((Math.imul(p, MUL) & MASK30) + ADD) & MASK30;
  const chk = fnv(p + ':' + DATA_HASH) & 31;
  let n = x * 32 + chk;
  let s = '';
  for (let i = 0; i < 7; i++) { s = ALPHA[n % 32] + s; n = Math.floor(n / 32); }
  return s;
}
function normalizeCode(s) {
  return s.toUpperCase().replace(/[\s\-_.·]/g, '');
}
function decodeRound(input) {
  const s = normalizeCode(input);
  if (s.length !== 7) return { error: 'El código tiene 7 caracteres (letras y números).' };
  let n = 0;
  for (const ch of s) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) return { error: `“${ch}” no va en un código. Revisalo (no se usan 0, 1, I ni O).` };
    n = n * 32 + v;
  }
  const chk = n % 32;
  const x = Math.floor(n / 32);
  const p = (Math.imul((x - ADD) & MASK30, MUL_INV) & MASK30) >>> 0;
  if ((fnv(p + ':' + DATA_HASH) & 31) !== chk) {
    return { error: `Código inválido. Revisá que esté bien escrito. Si está bien, puede que tengan versiones distintas de la app: comparen la versión de palabras (la tuya es ${DATA_VER}).` };
  }
  const r = {
    seed: p & 255, word: (p >>> 8) & 1023, cat: (p >>> 18) & 63, hint: !!((p >>> 24) & 1),
    impostors: ((p >>> 25) & 3) + 1, players: ((p >>> 27) & 7) + 3, payload: p,
  };
  if (!CATS[r.cat] || r.word >= CATS[r.cat].words.length || r.impostors >= r.players) return { error: 'Código inválido.' };
  return r;
}
function deriveRound(r) {
  const rng = mulberry32(fnv('ronda:' + r.payload));
  const order = Array.from({ length: r.players }, (_, i) => i + 1);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
  const impostors = order.slice(0, r.impostors).sort((a, b) => a - b);
  const starter = 1 + Math.floor(rng() * r.players);
  const cat = CATS[r.cat];
  return { ...r, impostorSet: impostors, starter, catName: cat.name, catEmoji: cat.emoji, secret: cat.words[r.word] };
}
function withPayload(r) {
  const code = encodeRound(r);
  return { code, round: decodeRound(code) };
}

// ---------- estado ----------
const defaults = { players: 4, impostors: 1, hint: true, adult: false, cats: CATS.filter((c) => !c.adult).map((c) => c.id) };
let settings = Object.assign({}, defaults, store.get('settings', {}));
let seat = store.get('seat', 1);
let mode = 'multi';
let current = null; // ronda derivada actual
let currentCode = store.get('code', null);

function markUsed(r) {
  const used = store.get('used', {});
  const id = CATS[r.cat].id;
  const list = used[id] || [];
  if (!list.includes(r.word)) list.push(r.word);
  used[id] = list;
  store.set('used', used);
}
function pickRound() {
  const pool = CATS.map((c, i) => ({ c, i })).filter(({ c }) => settings.cats.includes(c.id) && (!c.adult || settings.adult));
  if (!pool.length) return null;
  const { c, i } = pool[rand(pool.length)];
  const used = store.get('used', {});
  let free = c.words.map((_, k) => k).filter((k) => !(used[c.id] || []).includes(k));
  if (!free.length) { used[c.id] = []; store.set('used', used); free = c.words.map((_, k) => k); }
  return { players: settings.players, impostors: settings.impostors, hint: settings.hint, cat: i, word: free[rand(free.length)], seed: rand(256) };
}

// ---------- navegación ----------
function go(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.id === 's-' + name));
  window.scrollTo(0, 0);
  if (name === 'home') renderHome();
  if (name === 'setup') renderSetup();
  if (name === 'join') { $('#join-seat').textContent = seat; $('#join-err').classList.remove('on'); setTimeout(() => $('#code-in').focus(), 50); }
  if (name === 'help') renderHelp();
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-go]');
  if (!t) return;
  if (t.dataset.mode) mode = t.dataset.mode;
  go(t.dataset.go);
});

// ---------- inicio ----------
function renderHome() {
  const seats = $('#seats');
  seats.innerHTML = '';
  for (let i = 1; i <= 10; i++) {
    const b = document.createElement('button');
    b.className = 'seat' + (i === seat ? ' on' : '');
    b.textContent = i;
    b.onclick = () => { seat = i; store.set('seat', i); renderHome(); };
    seats.appendChild(b);
  }
  const resume = $('#btn-resume');
  resume.hidden = !currentCode;
  if (currentCode) $('#resume-code').textContent = '· ' + fmtCode(currentCode);
}
$('#btn-resume').onclick = () => openRole(currentCode);
$('#dver').textContent = DATA_VER;
$('#nwords').textContent = CATS.reduce((a, c) => a + c.words.length, 0).toLocaleString('es-AR');

function fmtCode(c) { return c.slice(0, 3) + ' ' + c.slice(3); }

// ---------- opciones ----------
function clampSettings() {
  settings.players = Math.min(10, Math.max(3, settings.players));
  const maxImp = Math.max(1, Math.min(3, settings.players - 2));
  settings.impostors = Math.min(maxImp, Math.max(1, settings.impostors));
  return maxImp;
}
function renderSetup() {
  $('#setup-title').textContent = mode === 'solo' ? 'Un solo celular' : 'Nueva ronda';
  $('#btn-generate').textContent = mode === 'solo' ? 'Empezar' : 'Generar código';
  $('#setup-err').classList.remove('on');
  const maxImp = clampSettings();
  $('#o-players').textContent = settings.players;
  $('#o-impostors').textContent = settings.impostors;
  document.querySelector('[data-step="players"][data-d="-1"]').disabled = settings.players <= 3;
  document.querySelector('[data-step="players"][data-d="1"]').disabled = settings.players >= 10;
  document.querySelector('[data-step="impostors"][data-d="-1"]').disabled = settings.impostors <= 1;
  document.querySelector('[data-step="impostors"][data-d="1"]').disabled = settings.impostors >= maxImp;
  $('#o-hint').checked = settings.hint;
  $('#o-adult').checked = settings.adult;
  const box = $('#cats');
  box.innerHTML = '';
  const visible = CATS.filter((c) => !c.adult || settings.adult);
  for (const c of visible) {
    const b = document.createElement('button');
    const on = settings.cats.includes(c.id);
    b.className = 'cat' + (on ? ' on' : '') + (c.adult ? ' adult' : '');
    b.innerHTML = `<span class="e">${c.emoji}</span><span><span class="n"></span><span class="c">${c.words.length} palabras</span></span>`;
    b.querySelector('.n').textContent = c.name;
    b.onclick = () => {
      settings.cats = on ? settings.cats.filter((x) => x !== c.id) : [...settings.cats, c.id];
      saveSettings(); renderSetup();
    };
    box.appendChild(b);
  }
  const n = visible.filter((c) => settings.cats.includes(c.id)).length;
  $('#cat-count').textContent = `· ${n} elegida${n === 1 ? '' : 's'}`;
}
function saveSettings() { store.set('settings', settings); }
document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
  settings[b.dataset.step] += Number(b.dataset.d);
  clampSettings(); saveSettings(); renderSetup();
}));
$('#o-hint').onchange = (e) => { settings.hint = e.target.checked; saveSettings(); };
$('#o-adult').onchange = (e) => {
  settings.adult = e.target.checked;
  const adultIds = CATS.filter((c) => c.adult).map((c) => c.id);
  settings.cats = settings.adult ? [...new Set([...settings.cats, ...adultIds])] : settings.cats.filter((id) => !adultIds.includes(id));
  saveSettings(); renderSetup();
};
$('#cats-all').onclick = () => { settings.cats = CATS.filter((c) => !c.adult || settings.adult).map((c) => c.id); saveSettings(); renderSetup(); };
$('#cats-none').onclick = () => { settings.cats = []; saveSettings(); renderSetup(); };

$('#btn-generate').onclick = () => {
  const r = pickRound();
  if (!r) { const e = $('#setup-err'); e.textContent = 'Elegí al menos una categoría.'; e.classList.add('on'); return; }
  const { code, round } = withPayload(r);
  markUsed(round);
  if (mode === 'solo') return startSolo(round);
  setCurrent(code);
  $('#host-code').innerHTML = `${code.slice(0, 3)}<span class="sep">·</span>${code.slice(3)}`;
  go('host');
};
$('#btn-host-role').onclick = () => openRole(currentCode);

// ---------- unirse ----------
const codeIn = $('#code-in');
codeIn.addEventListener('input', () => {
  const raw = normalizeCode(codeIn.value).slice(0, 7);
  codeIn.value = raw.length > 3 ? raw.slice(0, 3) + ' ' + raw.slice(3) : raw;
  $('#join-err').classList.remove('on');
});
codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-join').onclick = () => {
  const r = decodeRound(codeIn.value);
  const err = $('#join-err');
  if (r.error) { err.textContent = r.error; err.classList.add('on'); return; }
  if (seat > r.players) {
    err.textContent = `Esta ronda es de ${r.players} jugadores y vos sos el ${seat}. Cambiá tu número en el inicio.`;
    err.classList.add('on'); return;
  }
  markUsed(r);
  const code = normalizeCode(codeIn.value);
  setCurrent(code);
  codeIn.value = '';
  openRole(code);
};
function setCurrent(code) {
  currentCode = code;
  store.set('code', code);
  store.set('revealed', false);
}

// ---------- rol ----------
function openRole(code) {
  const r = decodeRound(code);
  if (r.error) { currentCode = null; store.set('code', null); go('home'); return; }
  current = deriveRound(r);
  if (seat > current.players) { alertInline(`Esta ronda es de ${current.players} jugadores y vos sos el ${seat}.`); return; }
  $('#role-meta').innerHTML = `<span>Código <b>${fmtCode(code)}</b></span><span>Sos el <b>jugador ${seat}</b></span><span><b>${current.players}</b> jugadores · <b>${current.impostors}</b> impostor${current.impostors > 1 ? 'es' : ''}</span>`;
  $('#starter-num').textContent = current.starter;
  $('#starter-txt').textContent = current.starter === seat ? 'Empezás a hablar vos' : `Empieza a hablar el jugador ${current.starter}`;
  setCard(false);
  renderResult(store.get('revealed', false));
  go('role');
}
function alertInline(msg) { go('join'); const e = $('#join-err'); e.textContent = msg; e.classList.add('on'); }

function cardHTML(round, player) {
  const imp = round.impostorSet.includes(player);
  if (imp) {
    const others = round.impostors > 1 ? `<div class="catl">Hay ${round.impostors} impostores. No sabés quiénes son los otros.</div>` : '';
    const hint = round.hint ? `<div class="catl">Categoría: ${round.catEmoji} ${esc(round.catName)}</div>` : `<div class="catl">Sin pistas. Escuchá y disimulá.</div>`;
    return { imp, html: `<div class="lab">Tu rol</div><div class="word">SOS EL IMPOSTOR</div>${hint}${others}<div class="hidehint">Tocá para ocultar</div>` };
  }
  return { imp, html: `<div class="lab">La palabra es</div><div class="word">${esc(round.secret)}</div><div class="catl">${round.catEmoji} ${esc(round.catName)}</div><div class="hidehint">Tocá para ocultar</div>` };
}
function hiddenHTML(label) { return `<div class="tap"><span class="big">🫣</span>${label || 'Tocá para ver tu rol'}</div><div class="hidehint">Que nadie más mire la pantalla</div>`; }
function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

let shown = false;
function setCard(show) {
  shown = show;
  const card = $('#card');
  if (!show || !current) { card.className = 'reveal'; card.innerHTML = hiddenHTML(); return; }
  const { imp, html } = cardHTML(current, seat);
  card.className = 'reveal shown' + (imp ? ' imp' : '');
  card.innerHTML = html;
  if (navigator.vibrate) navigator.vibrate(imp ? [60, 40, 60] : 30);
}
$('#card').onclick = () => setCard(!shown);
document.addEventListener('visibilitychange', () => { if (document.hidden && shown) setCard(false); });

let confirmTimer;
$('#btn-reveal').onclick = () => {
  const b = $('#btn-reveal');
  if (!b.dataset.armed) {
    b.dataset.armed = '1'; b.textContent = '¿Seguro? Tocá de nuevo para revelar';
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => { delete b.dataset.armed; b.textContent = 'Revelar quién era el impostor'; }, 3500);
    return;
  }
  delete b.dataset.armed; clearTimeout(confirmTimer);
  store.set('revealed', true);
  renderResult(true);
};
function resultHTML(round) {
  const who = round.impostorSet.map((n) => `jugador ${n}`).join(' y ');
  return `<div class="small muted">${round.impostors > 1 ? 'Los impostores eran' : 'El impostor era'}</div>
    <div class="big" style="color:var(--red)">${who.charAt(0).toUpperCase() + who.slice(1)}</div>
    <div class="small muted" style="margin-top:10px">La palabra era</div>
    <div class="big">${esc(round.secret)}</div>
    <div class="small muted">${round.catEmoji} ${esc(round.catName)}</div>`;
}
function renderResult(on) {
  const box = $('#result');
  box.classList.toggle('on', on);
  $('#btn-reveal').hidden = on;
  if (on && current) box.innerHTML = resultHTML(current);
}

// ---------- un solo celular ----------
let solo = null;
function startSolo(round) {
  solo = { round: deriveRound(round), i: 1, showing: false };
  go('solo');
  renderSolo();
}
function renderSolo() {
  const body = $('#solo-body');
  const s = solo;
  if (s.i > s.round.players) {
    body.innerHTML = `<h2>¡Listo, todos vieron!</h2>
      <div class="starter"><div class="num">${s.round.starter}</div><div><b>Empieza a hablar el jugador ${s.round.starter}</b><div class="small muted">y sigue en el sentido de las agujas del reloj</div></div></div>
      <div class="panel result" id="solo-result"></div>
      <button class="btn danger" id="solo-reveal">Revelar quién era el impostor</button>
      <button class="btn primary" id="solo-again">Otra ronda</button>`;
    $('#solo-reveal').onclick = (e) => {
      const b = e.currentTarget;
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = '¿Seguro? Tocá de nuevo para revelar'; return; }
      const box = $('#solo-result'); box.innerHTML = resultHTML(s.round); box.classList.add('on'); b.hidden = true;
    };
    $('#solo-again').onclick = () => { mode = 'solo'; $('#btn-generate').click(); };
    return;
  }
  body.innerHTML = `<p class="muted" style="margin-top:6px">Pasale el celu al</p>
    <div class="who">Jugador ${s.i}</div>
    <p class="muted">de ${s.round.players}</p>
    <div class="reveal" id="solo-card"></div>
    <button class="btn primary" id="solo-next" ${s.showing ? '' : 'disabled style="opacity:.4"'}>${s.i === s.round.players ? 'Ocultar y terminar' : `Ocultar y pasar al jugador ${s.i + 1}`}</button>`;
  const card = $('#solo-card');
  if (s.showing) {
    const { imp, html } = cardHTML(s.round, s.i);
    card.className = 'reveal shown' + (imp ? ' imp' : '');
    card.innerHTML = html.replace('Tocá para ocultar', '');
  } else {
    card.innerHTML = hiddenHTML(`Jugador ${s.i}: tocá para ver`);
    card.onclick = () => { s.showing = true; renderSolo(); };
  }
  $('#solo-next').onclick = () => { if (!s.showing) return; s.i++; s.showing = false; renderSolo(); };
}

// ---------- ayuda / offline ----------
function renderHelp() {
  const el = $('#offline-status');
  if (!('serviceWorker' in navigator)) { el.textContent = 'Este navegador no permite guardar la app para usar sin internet.'; return; }
  navigator.serviceWorker.getRegistration().then((reg) => {
    el.textContent = reg && reg.active ? '✓ Este celu ya tiene la app guardada para usar sin internet.' : 'Todavía guardándose para usar sin internet… abrila con internet un ratito.';
  });
}
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

go('home');
