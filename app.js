'use strict';
/*
 * Cómo funciona sin internet:
 * Quien crea la partida elige opciones y categorías; eso + una semilla al azar se empaqueta en un código de 12 caracteres.
 * Cada celular decodifica el mismo código y calcula, de forma determinística, la ronda 1, 2, 3...:
 * la palabra (recorriendo una mezcla de todas las palabras, sin repetir) y quiénes son los impostores.
 * Cada celular solo muestra el rol de SU número de jugador.
 */

// ---------- utilidades ----------
const $ = (s) => document.querySelector(s);
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 símbolos, sin I/O/0/1
const CODE_LEN = 12; // 60 bits = 54 de datos + 6 de control
const BITS = 54n;
const MASK = (1n << BITS) - 1n;
const MUL = (0x2545f4914f6cdd1dn & MASK) | 1n;
const ADD = 0x1b873593a5e1n;
const MUL_INV = (() => { let x = MUL; for (let i = 0; i < 6; i++) x = (x * (2n - MUL * x)) & MASK; return x; })();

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
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
function rand(n) { const a = new Uint32Array(1); crypto.getRandomValues(a); return a[0] % n; }
const store = {
  get(k, d) { try { const v = localStorage.getItem('imp.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('imp.' + k, JSON.stringify(v)); } catch {} },
};
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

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
if (CATS.length > 32) throw new Error('Máximo 32 categorías');
const DATA_HASH = fnv(CATS.map((c) => c.id + ':' + c.words.join('|')).join('#'));
const DATA_VER = [0, 5, 10, 15].map((s) => ALPHA[(DATA_HASH >>> s) & 31]).join('');

// ---------- código de partida ----------
// payload (54 bits): semilla 16 | categorías 32 (una por bit) | pista 1 | impostores-1 2 | jugadores-3 3
function encodeGame(g) {
  const p = BigInt(g.seed) | (BigInt(g.mask >>> 0) << 16n) | (BigInt(g.hint ? 1 : 0) << 48n) | (BigInt(g.impostors - 1) << 49n) | (BigInt(g.players - 3) << 51n);
  const x = (p * MUL + ADD) & MASK;
  const chk = BigInt(fnv(p.toString(36) + ':' + DATA_HASH) & 63);
  let n = (x << 6n) | chk;
  let s = '';
  for (let i = 0; i < CODE_LEN; i++) { s = ALPHA[Number(n & 31n)] + s; n >>= 5n; }
  return s;
}
function normalizeCode(s) { return s.toUpperCase().replace(/[\s\-_.·]/g, ''); }
function decodeGame(input) {
  const s = normalizeCode(input);
  if (s.length !== CODE_LEN) return { error: `El código de la partida tiene ${CODE_LEN} caracteres (pusiste ${s.length}).` };
  let n = 0n;
  for (const ch of s) {
    const v = ALPHA.indexOf(ch);
    if (v < 0) return { error: `“${ch}” no va en un código. Revisalo (no se usan 0, 1, I ni O).` };
    n = (n << 5n) | BigInt(v);
  }
  const chk = Number(n & 63n);
  const x = n >> 6n;
  const p = (((x - ADD) & MASK) * MUL_INV) & MASK;
  if ((fnv(p.toString(36) + ':' + DATA_HASH) & 63) !== chk) {
    return { error: `Código inválido. Revisá que esté bien escrito. Si está bien, puede que tengan versiones distintas de la app: comparen la versión de palabras (la tuya es ${DATA_VER}).` };
  }
  const g = {
    seed: Number(p & 0xffffn), mask: Number((p >> 16n) & 0xffffffffn) >>> 0, hint: ((p >> 48n) & 1n) === 1n,
    impostors: Number((p >> 49n) & 3n) + 1, players: Number((p >> 51n) & 7n) + 3, key: p.toString(36),
  };
  const cats = CATS.map((_, i) => i).filter((i) => (g.mask >>> i) & 1);
  const outOfRange = CATS.length < 32 && (g.mask >>> CATS.length) !== 0;
  if (!cats.length || outOfRange || g.impostors >= g.players) return { error: 'Código inválido.' };
  g.cats = cats;
  return g;
}

// Orden de palabras de la partida: todas las palabras de las categorías elegidas, mezcladas con la semilla.
// Se recorre una por ronda (no se repiten); si se terminan, se vuelve a mezclar.
const poolCache = new Map();
function poolFor(g, epoch) {
  const k = g.key + ':' + epoch;
  if (!poolCache.has(k)) {
    const pool = [];
    for (const ci of g.cats) for (let wi = 0; wi < CATS[ci].words.length; wi++) pool.push([ci, wi]);
    poolCache.set(k, shuffle(pool, mulberry32(fnv('mazo:' + k))));
  }
  return poolCache.get(k);
}
function poolSize(g) { return g.cats.reduce((a, ci) => a + CATS[ci].words.length, 0); }
function deriveRound(g, n) {
  const size = poolSize(g);
  const [ci, wi] = poolFor(g, Math.floor((n - 1) / size))[(n - 1) % size];
  const rng = mulberry32(fnv('ronda:' + g.key + ':' + n));
  const order = shuffle(Array.from({ length: g.players }, (_, i) => i + 1), rng);
  return {
    n, players: g.players, impostors: g.impostors, hint: g.hint,
    impostorSet: order.slice(0, g.impostors).sort((a, b) => a - b),
    starter: 1 + Math.floor(rng() * g.players),
    catName: CATS[ci].name, catEmoji: CATS[ci].emoji, secret: CATS[ci].words[wi],
  };
}

// ---------- estado ----------
const defaults = { players: 4, impostors: 1, hint: true, adult: false, cats: CATS.filter((c) => !c.adult).map((c) => c.id) };
let settings = Object.assign({}, defaults, store.get('settings', {}));
let seat = store.get('seat', 1);
let mode = 'multi';
let game = store.get('game', null); // { code, round }
if (game && (!game.code || decodeGame(game.code).error)) game = null;
let gameData = null;
let current = null;

function saveGame() { store.set('game', game); }
function selectedCatIdx() {
  return CATS.map((c, i) => ({ c, i })).filter(({ c }) => settings.cats.includes(c.id) && (!c.adult || settings.adult)).map(({ i }) => i);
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
function fmtCode(c) { return (c.match(/.{1,4}/g) || []).join(' '); }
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
  $('#btn-resume').hidden = !game;
  $('#btn-new').classList.toggle('primary', !game);
  if (game) $('#resume-code').textContent = `Ronda ${game.round} · código ${fmtCode(game.code)}`;
}
$('#btn-resume').onclick = () => openRole();
$('#dver').textContent = DATA_VER;
$('#nwords').textContent = CATS.reduce((a, c) => a + c.words.length, 0).toLocaleString('es-AR');

// ---------- opciones ----------
function clampSettings() {
  settings.players = Math.min(10, Math.max(3, settings.players));
  const maxImp = Math.max(1, Math.min(3, settings.players - 2));
  settings.impostors = Math.min(maxImp, Math.max(1, settings.impostors));
  return maxImp;
}
function renderSetup() {
  $('#setup-title').textContent = mode === 'solo' ? 'Un solo celular' : 'Nueva partida';
  $('#btn-generate').textContent = mode === 'solo' ? 'Empezar' : 'Crear partida';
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
  const idx = selectedCatIdx();
  if (!idx.length) { const e = $('#setup-err'); e.textContent = 'Elegí al menos una categoría.'; e.classList.add('on'); return; }
  const g = { seed: rand(65536), mask: idx.reduce((m, i) => (m | (1 << i)) >>> 0, 0), hint: settings.hint, impostors: settings.impostors, players: settings.players };
  const code = encodeGame(g);
  if (mode === 'solo') return startSolo(decodeGame(code));
  game = { code, round: 1 };
  store.set('revealed', {});
  saveGame();
  $('#host-code').textContent = fmtCode(code);
  go('host');
};
$('#btn-host-role').onclick = () => openRole();

// ---------- unirse ----------
const codeIn = $('#code-in');
codeIn.addEventListener('input', () => {
  codeIn.value = fmtCode(normalizeCode(codeIn.value).slice(0, CODE_LEN));
  $('#join-err').classList.remove('on');
});
codeIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-join').click(); });
$('#btn-join').onclick = () => {
  const g = decodeGame(codeIn.value);
  const err = $('#join-err');
  if (g.error) { err.textContent = g.error; err.classList.add('on'); return; }
  if (seat > g.players) {
    err.textContent = `Esta partida es de ${g.players} jugadores y vos sos el ${seat}. Cambiá tu número en el inicio.`;
    err.classList.add('on'); return;
  }
  const code = normalizeCode(codeIn.value);
  if (!game || game.code !== code) { game = { code, round: 1 }; store.set('revealed', {}); saveGame(); }
  codeIn.value = '';
  openRole();
};

// ---------- rol ----------
function openRole() {
  if (!game) return go('home');
  gameData = decodeGame(game.code);
  if (gameData.error) { game = null; saveGame(); return go('home'); }
  if (seat > gameData.players) {
    go('join');
    const e = $('#join-err');
    e.textContent = `Esta partida es de ${gameData.players} jugadores y vos sos el ${seat}. Cambiá tu número en el inicio.`;
    e.classList.add('on');
    return;
  }
  renderRound();
  go('role');
}
function renderRound() {
  current = deriveRound(gameData, game.round);
  const g = gameData;
  $('#round-num').textContent = game.round;
  $('#round-prev').disabled = game.round <= 1;
  const catsTxt = g.cats.length === 1 ? `${CATS[g.cats[0]].emoji} ${esc(CATS[g.cats[0]].name)}` : `${g.cats.length} categorías mezcladas`;
  $('#role-meta').innerHTML = `<span>Sos el <b>jugador ${seat}</b></span><span><b>${g.players}</b> jugadores · <b>${g.impostors}</b> impostor${g.impostors > 1 ? 'es' : ''}</span><span>${catsTxt}</span><span>Código <b>${fmtCode(game.code)}</b></span>`;
  $('#starter-num').textContent = current.starter;
  $('#starter-txt').textContent = current.starter === seat ? 'Empezás a hablar vos' : `Empieza a hablar el jugador ${current.starter}`;
  setCard(false);
  renderResult(!!store.get('revealed', {})[game.round]);
}
function changeRound(d) {
  game.round = Math.max(1, game.round + d);
  saveGame();
  renderRound();
  window.scrollTo(0, 0);
}
$('#btn-next').onclick = () => changeRound(1);
$('#round-next-small').onclick = () => changeRound(1);
$('#round-prev').onclick = () => changeRound(-1);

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
function resetRevealBtn() { const b = $('#btn-reveal'); delete b.dataset.armed; b.textContent = 'Revelar quién era el impostor'; clearTimeout(confirmTimer); }
$('#btn-reveal').onclick = () => {
  const b = $('#btn-reveal');
  if (!b.dataset.armed) {
    b.dataset.armed = '1'; b.textContent = '¿Seguro? Tocá de nuevo para revelar';
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(resetRevealBtn, 3500);
    return;
  }
  const rev = store.get('revealed', {}); rev[game.round] = true; store.set('revealed', rev);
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
  resetRevealBtn();
  const box = $('#result');
  box.classList.toggle('on', on);
  $('#btn-reveal').hidden = on;
  if (on && current) box.innerHTML = resultHTML(current);
}

// ---------- un solo celular ----------
let solo = null;
function startSolo(g) {
  solo = { g, n: 1, i: 1, showing: false };
  go('solo');
  renderSolo();
}
function renderSolo() {
  const body = $('#solo-body');
  const s = solo;
  const round = deriveRound(s.g, s.n);
  if (s.i > round.players) {
    body.innerHTML = `<h2>¡Listo, todos vieron! <span class="muted small">Ronda ${s.n}</span></h2>
      <div class="starter"><div class="num">${round.starter}</div><div><b>Empieza a hablar el jugador ${round.starter}</b><div class="small muted">y sigue en el sentido de las agujas del reloj</div></div></div>
      <div class="panel result" id="solo-result"></div>
      <button class="btn danger" id="solo-reveal">Revelar quién era el impostor</button>
      <button class="btn primary" id="solo-again">Siguiente ronda →</button>
      <button class="btn ghost" data-go="setup" data-mode="solo">Cambiar opciones</button>`;
    $('#solo-reveal').onclick = (e) => {
      const b = e.currentTarget;
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = '¿Seguro? Tocá de nuevo para revelar'; return; }
      const box = $('#solo-result'); box.innerHTML = resultHTML(round); box.classList.add('on'); b.hidden = true;
    };
    $('#solo-again').onclick = () => { s.n++; s.i = 1; s.showing = false; renderSolo(); window.scrollTo(0, 0); };
    return;
  }
  body.innerHTML = `<p class="muted" style="margin-top:6px">Ronda ${s.n} · Pasale el celu al</p>
    <div class="who">Jugador ${s.i}</div>
    <p class="muted">de ${round.players}</p>
    <div class="reveal" id="solo-card"></div>
    <button class="btn primary" id="solo-next" ${s.showing ? '' : 'disabled style="opacity:.4"'}>${s.i === round.players ? 'Ocultar y terminar' : `Ocultar y pasar al jugador ${s.i + 1}`}</button>`;
  const card = $('#solo-card');
  if (s.showing) {
    const { imp, html } = cardHTML(round, s.i);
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
