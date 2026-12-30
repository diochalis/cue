'use strict';
const API = 'https://api.spotify.com/v1';
const ACCOUNTS = 'https://accounts.spotify.com';
const SCOPES = 'user-library-read user-follow-read playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-read-playback-state';
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');
const SYNC_MS = 3 * 60e3;

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ς/g, 'σ');
const mmss = ms => { const s = Math.floor(ms / 1000); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const songs = n => n === 1 ? '1 τραγούδι' : `${n} τραγούδια`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem('cue.' + k)); } catch { return null; } },
  set(k, v) { v == null ? localStorage.removeItem('cue.' + k) : localStorage.setItem('cue.' + k, JSON.stringify(v)); }
};

/* ---------- Τοπική αποθήκη (IndexedDB) ---------- */
let dbp;
const db = () => dbp ??= new Promise((ok, no) => {
  const r = indexedDB.open('cue', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
async function kv(mode, fn) {
  try {
    const d = await db();
    return await new Promise((ok, no) => {
      const q = fn(d.transaction('kv', mode).objectStore('kv'));
      q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error);
    });
  } catch { return undefined; } // χωρίς αποθήκη το app απλώς ξαναφορτώνει από το Spotify
}
const load = k => kv('readonly', s => s.get(k));
const save = (k, v) => kv('readwrite', s => s.put(v, k));

/* ---------- Σύνδεση (OAuth PKCE, χωρίς μυστικό κλειδί) ---------- */
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = n => b64(crypto.getRandomValues(new Uint8Array(n)));

async function login() {
  const verifier = rand(64), state = rand(16);
  ls.set('pkce', { verifier, state });
  const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  location.assign(`${ACCOUNTS}/authorize?` + new URLSearchParams({
    client_id: ls.get('client'), response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES,
    state, code_challenge_method: 'S256', code_challenge: challenge
  }));
}
async function tokenCall(params) {
  const r = await fetch(`${ACCOUNTS}/api/token`, { method: 'POST', body: new URLSearchParams({ client_id: ls.get('client'), ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error_description || j.error || 'token'), { code: j.error, status: r.status });
  const old = ls.get('token');
  ls.set('token', { access: j.access_token, refresh: j.refresh_token || old?.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 });
}
let refreshing;
async function accessToken(force) {
  const t = ls.get('token');
  if (!t) throw new Error('signed-out');
  if (!force && Date.now() < t.exp) return t.access;
  refreshing ??= tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh })
    .catch(e => { if (e.code === 'invalid_grant') { ls.set('token', null); showSetup('Η σύνδεση έληξε. Το Spotify ζητά νέα σύνδεση κάθε 6 μήνες.'); } throw e; })
    .finally(() => refreshing = null);
  await refreshing;
  return ls.get('token').access;
}
function logout() {
  ls.set('token', null); ls.set('target', null);
  kv('readwrite', s => s.clear()).then(() => location.replace(REDIRECT));
}

/* ---------- Κλήσεις Web API ---------- */
let blockedUntil = 0;
async function api(path, { method = 'GET', body } = {}, retry = true) {
  if (Date.now() < blockedUntil) throw Object.assign(new Error('rate'), { status: 429 });
  const token = await accessToken();
  const r = await fetch(path.startsWith('http') ? path : API + path, {
    method, headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body)
  });
  if (r.status === 401 && retry) { await accessToken(true); return api(path, { method, body }, false); }
  if (r.status === 429) {
    const wait = (Number(r.headers.get('Retry-After')) || 5) * 1000;
    if (wait <= 5000 && retry) { await sleep(wait); return api(path, { method, body }, false); }
    blockedUntil = Date.now() + wait;
  }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw Object.assign(new Error(j.error?.message || r.statusText), { status: r.status });
  }
  return r.status === 204 ? null : r.json().catch(() => null);
}
function explain(e) {
  if (e.status === 429) return 'Το Spotify ζητά να περιμένουμε λίγο. Δοκίμασε ξανά σε λίγο.';
  if (e.status === 403) return 'Το Spotify δεν δίνει πρόσβαση σε αυτό.';
  if (e.status === 404) return 'Δεν βρέθηκε στο Spotify.';
  if (e instanceof TypeError) return 'Δεν υπάρχει σύνδεση στο internet.';
  return 'Κάτι πήγε στραβά: ' + e.message;
}
async function pages(path, max = 50) {
  const out = []; let total = Infinity;
  while (out.length < total) {
    const p = await api(`${path}${path.includes('?') ? '&' : '?'}limit=${max}&offset=${out.length}`);
    total = p.total; if (!p.items.length) break;
    out.push(...p.items);
  }
  return out;
}

/* ---------- Δεδομένα ---------- */
const pic = im => im?.length ? (im.length > 1 ? im[1] : im[0]).url : '';
const slim = (t, album) => t && {
  id: t.id || t.uri, uri: t.uri, t: t.name, d: t.duration_ms, img: pic((album || t.album || t).images),
  a: (t.artists || []).map(a => a.name).join(', ') || t.show?.name || '', local: !!t.is_local
};
// Κρατάει τη θέση του στη λίστα, γιατί το Spotify μετακινεί με βάση τη θέση.
const GONE = { id: '', uri: '', t: 'Μη διαθέσιμο', a: '', d: 0, img: '', local: true };
const S = {
  me: null, liked: null, playlists: [], albums: null, artists: null,
  lists: {},            // περιεχόμενα ανά playlist: {snap, tracks} ή {snap, blocked}
  target: ls.get('target'), cand: null, sel: null, player: null, tab: 'playlists', q: '', err: null
};
const targetList = () => S.lists[S.target?.id]?.tracks;
const last = () => targetList()?.at(-1) || null;

// Οι σελίδες έρχονται με τα νεότερα πρώτα. Σταματάμε μόλις το υπόλοιπο ταιριάζει με όσα ήδη έχουμε.
async function syncLiked() {
  const old = S.liked || [], fresh = [];
  for (;;) {
    const p = await api(`/me/tracks?limit=50&offset=${fresh.length}`);
    fresh.push(...p.items.map(i => slim(i.track || i.item)));
    if (!p.items.length || fresh.length >= p.total) { S.liked = fresh; break; }
    const at = old.findIndex(t => t && t.id === fresh.at(-1)?.id);
    if (at >= 0 && fresh.length + old.length - at - 1 === p.total) { S.liked = fresh.concat(old.slice(at + 1)); break; }
  }
  save('liked', S.liked);
}
const edits = {}; // αλλαγές που κάναμε εμείς όσο κατέβαινε η λίστα
async function loadList(id, force) {
  const meta = S.playlists.find(p => p.id === id), have = S.lists[id] ??= await load('list2:' + id);
  if (!force && have && meta && have.snap === meta.snap) return;
  const mark = edits[id];
  let rec;
  try {
    const items = await pages(`/playlists/${id}/items`);
    rec = { snap: meta?.snap, tracks: items.map(i => slim(i.item || i.track) || GONE) };
  } catch (e) {
    if (e.status !== 403 && e.status !== 404) throw e;
    rec = { snap: meta?.snap, blocked: true };
  }
  if (edits[id] !== mark || queue.length || running) return; // στείλαμε τραγούδι στο μεταξύ: το πιάνει ο επόμενος συγχρονισμός
  S.lists[id] = rec; save('list2:' + id, rec);
}
async function syncPlaylists() {
  const raw = (await pages('/me/playlists')).filter(Boolean);
  S.playlists = raw.map(p => ({
    id: p.id, uri: p.uri, name: p.name, snap: p.snapshot_id, img: pic(p.images), n: (p.items || p.tracks)?.total,
    mine: p.owner?.id === S.me || p.collaborative, by: p.owner?.id === S.me ? '' : p.owner?.display_name || ''
  }));
  save('playlists', S.playlists);
  const t = S.playlists.find(p => p.id === S.target?.id);
  if (t) setTarget(t, true);
}
async function syncAlbums() {
  S.albums = (await pages('/me/albums')).map(({ album: a }) => ({ id: a.id, name: a.name, img: pic(a.images), sub: a.artists.map(x => x.name).join(', ') }));
  save('albums', S.albums);
}
async function syncArtists() {
  const out = []; let after = '';
  do {
    const { artists: p } = await api(`/me/following?type=artist&limit=50${after && '&after=' + after}`);
    out.push(...p.items.map(a => ({ id: a.id, name: a.name, img: pic(a.images), sub: 'Καλλιτέχνης' })));
    after = p.next ? p.cursors?.after : '';
  } while (after);
  S.artists = out; save('artists', out);
}
let syncing, lastSync = 0;
function sync() {
  return syncing ??= (async () => {
    try {
      S.err = null;
      if (!S.me) { S.me = (await api('/me')).id; save('me', S.me); }
      await syncPlaylists(); render();
      if (S.target) { await loadList(S.target.id); render(); }
      await syncLiked(); render();
      const r = await Promise.allSettled([syncAlbums(), syncArtists()]);
      const bad = r.find(x => x.status === 'rejected'); if (bad) throw bad.reason;
      render();
      lastSync = Date.now();
      prefetch();
    } catch (e) {
      if (ls.get('token')) { S.err = explain(e); render(); }
      throw e;
    } finally { syncing = null; }
  })();
}
// Κατεβάζει ήσυχα τα playlists που άλλαξαν, ώστε να ανοίγουν αμέσως και να τα βρίσκει η αναζήτηση.
let fetching = false;
async function prefetch() {
  if (fetching) return; fetching = true;
  try {
    for (const p of [...S.playlists]) {
      if (document.hidden) break;
      const h = S.lists[p.id] ??= await load('list2:' + p.id);
      if (h?.snap === p.snap) continue;
      await loadList(p.id); await sleep(300);
    }
    if (S.q) render();
  } catch { /* θα ξαναπροσπαθήσει στον επόμενο συγχρονισμό */ } finally { fetching = false; }
}

/* ---------- Τι παίζει στο ηχείο ---------- */
let playerTimer;
async function pollPlayer() {
  clearTimeout(playerTimer);
  if (document.hidden || !ls.get('token')) return;
  let next = 60e3;
  try {
    const p = await api('/me/player');
    S.player = p && { uri: p.item?.uri, ctx: p.context?.uri, shuffle: p.shuffle_state, on: p.is_playing };
    if (p?.is_playing && p.item) next = Math.min(next, Math.max(5e3, p.item.duration_ms - p.progress_ms + 1500));
    if (route().kind === 'target') render();
  } catch { /* δεν εμποδίζει τη χρήση */ }
  clearTimeout(playerTimer);
  playerTimer = setTimeout(pollPlayer, next);
}

/* ---------- Προακρόαση (επίσημος ενσωματωμένος player) ---------- */
const P = { ctl: null, api: null, slot: null, uri: null, on: false, timer: 0 };
window.onSpotifyIframeApiReady = a => { P.api = a; };
function loadEmbedScript() {
  const s = document.createElement('script');
  s.src = 'https://open.spotify.com/embed/iframe-api/v1'; s.async = true;
  s.onerror = () => { s.remove(); };
  document.head.append(s);
}
function withController(uri, cb) {
  if (P.ctl) { P.ctl.loadUri(uri); return cb(); }
  if (!P.api) { if (!$('script[src*="iframe-api"]')) loadEmbedScript(); return toast('Ο player του Spotify φορτώνει ακόμα. Πάτα ξανά ▶ σε λίγο.'), stopPreview(); }
  P.api.createController($('#embedHost'), { uri, width: '100%', height: 80 }, c => {
    P.ctl = c;
    c.addListener('playback_update', e => {
      const d = e.data || {};
      if (!P.slot || (d.playingURI && d.playingURI !== P.uri)) return;
      const was = P.on; P.on = !d.isPaused;
      if (P.on) clearTimeout(P.timer);
      const lab = document.querySelector(`.lab.${P.slot === 'cand' ? 'cand' : 'last'} .time`);
      lab.textContent = d.duration ? `${mmss(d.position)} / ${mmss(d.duration)}` : '';
      if (was !== P.on) paintState();
    });
    c.addListener('ready', () => { if (P.want) { P.want = false; c.play(); } });
    if (P.uri !== uri) c.loadUri(P.uri); // πατήθηκε άλλο τραγούδι όσο φόρτωνε
    cb();
  });
}
function preview(track, slot) {
  if (track.local) return;
  if (P.uri === track.uri && P.slot === slot && P.ctl) { P.on ? P.ctl.pause() : P.ctl.resume(); return; }
  Object.assign(P, { uri: track.uri, slot, on: false, want: true });
  if (slot === 'cand') S.cand = track;
  clearTimeout(P.timer);
  document.querySelectorAll('.time').forEach(n => n.textContent = '');
  paintDeck();
  withController(track.uri, () => {
    P.ctl.play();
    P.timer = setTimeout(() => { if (!P.on && P.uri === track.uri) toast('Αν δεν ακούς κάτι, πάτα ▶ στον player του Spotify κάτω.'); }, 3500);
  });
}
function stopPreview() { if (P.on) P.ctl?.pause(); clearTimeout(P.timer); P.slot = null; P.uri = null; P.on = false; paintDeck(); }

/* ---------- Αποστολή ---------- */
let sending = false;
async function send() {
  const t = S.cand, target = S.target;
  if (!t || !target || sending) return;
  sending = true; paintDeck();
  try {
    if (running) await running; // πρώτα οι αλλαγές που εκκρεμούν
    await api(`/playlists/${target.id}/items`, { method: 'POST', body: { uris: [t.uri] } });
    bump(target.id);
    const l = S.lists[target.id];
    if (l?.tracks) { l.tracks.push(t); l.snap = null; save('list2:' + target.id, l); }
    if (S.cand === t) S.cand = null;
    if (P.uri === t.uri && P.slot === 'cand' && S.target.id === target.id) {
      const time = $('.lab.cand .time'); $('.lab.last .time').textContent = time.textContent; time.textContent = '';
      P.slot = 'last';
    }
    toast(`Στάλθηκε: ${t.t}`);
    if (!l?.tracks) loadList(target.id, true).then(render, () => {});
  } catch (e) {
    toast(e instanceof TypeError ? 'Χάθηκε η σύνδεση. Δες στο Playlist αν μπήκε πριν το ξαναστείλεις.' : 'Δεν στάλθηκε. ' + explain(e));
    if (e instanceof TypeError) loadList(target.id, true).then(render, () => {});
  } finally { sending = false; render(); }
}

/* ---------- Αλλαγές στο playlist: σβήσιμο και μετακίνηση ----------
   Η οθόνη αλλάζει αμέσως και οι κλήσεις φεύγουν μία μία με τη σειρά.
   Το base είναι η λίστα όπως την ξέρει το Spotify, για να μην πειράξουμε λάθος θέση. */
const queue = [];
let running = null, base = null;
const bump = id => { edits[id] = (edits[id] || 0) + 1; };
const uris = l => l.map(t => t.uri);
function applyOp(l, o) {
  if (o.type === 'move') l.splice(o.to, 0, l.splice(o.from, 1)[0]);
  else if (o.type === 'del') l.splice(o.at, 1);
  else l.splice(o.at, 0, o.track || o.uri);
}
function edit(op) {
  const id = S.target.id, l = S.lists[id];
  if (!l?.tracks || sending) return false;
  if (!running) base = { id, snap: l.snap, uris: uris(l.tracks) };
  const tail = queue.at(-1);
  if (op.type === 'move' && tail?.type === 'move' && tail.to === op.from) tail.to = op.to;
  else queue.push({ ...op });
  applyOp(l.tracks, op); bump(id);
  running ??= drain(id).finally(() => { running = null; bump(id); });
  return true;
}
async function drain(id) {
  const root = `/playlists/${id}`, l = S.lists[id], b = base;
  let first = true;
  try {
    while (queue.length) {
      // περιμένουμε να τελειώσουν τα συνεχόμενα πατήματα, ώστε να φύγει μία μόνο μετακίνηση
      while (queue[0].type === 'move' && queue.length === 1) { const to = queue[0].to; await sleep(500); if (queue[0].to === to && !holding) break; }
      const o = queue.shift();
      if (o.type === 'move' && o.from === o.to) continue;
      if (first) {
        const now = (await api(`${root}?fields=snapshot_id`)).snapshot_id;
        if (now !== b.snap) {
          const real = (await pages(`${root}/items`)).map(i => slim(i.item || i.track)?.uri || '');
          if (real.join() !== b.uris.join()) throw Object.assign(new Error('changed'), { changed: true });
        }
        b.snap = now; first = false;
      }
      let r;
      if (o.type === 'move') {
        r = await api(`${root}/items`, { method: 'PUT', body: { range_start: o.from, range_length: 1, insert_before: o.to > o.from ? o.to + 1 : o.to, snapshot_id: b.snap } });
      } else if (o.type === 'del') {
        const uri = b.uris[o.at], again = b.uris.flatMap((u, i) => u === uri && i !== o.at ? [i > o.at ? i - 1 : i] : []);
        r = await api(`${root}/items`, { method: 'DELETE', body: { items: [{ uri }], snapshot_id: b.snap } });
        // το Spotify σβήνει όλα τα αντίγραφα: ξαναβάζουμε τα υπόλοιπα στη θέση τους
        for (const position of again) r = await api(`${root}/items`, { method: 'POST', body: { uris: [uri], position } });
      } else r = await api(`${root}/items`, { method: 'POST', body: { uris: [o.track.uri], position: o.at } });
      applyOp(b.uris, { ...o, track: null, uri: o.track?.uri });
      b.snap = r?.snapshot_id || null;
    }
    l.snap = b.snap; save('list2:' + id, l);
  } catch (e) {
    queue.length = 0; S.sel = null; l.snap = null;
    toast(e.changed ? 'Το playlist είχε αλλάξει στο Spotify. Το ξαναφόρτωσα, δοκίμασε πάλι.' : 'Η αλλαγή δεν ολοκληρώθηκε. ' + explain(e));
    setTimeout(() => loadList(id, true).then(render, () => {}));
  }
}
const selected = () => { const t = S.sel && targetList()?.[S.sel.i]; return t && t.uri === S.sel.uri ? t : S.sel = null; };
function moveSel(dir) {
  const t = selected(); if (!t) return false;
  const from = S.sel.i, to = from + dir;
  if (to < 0 || to >= targetList().length || !edit({ type: 'move', from, to })) return false;
  S.sel.i = to; render();
  document.querySelector('.r.sel')?.scrollIntoView({ block: 'nearest' });
  return true;
}
function deleteSel() {
  const t = selected(); if (!t) return;
  const at = S.sel.i, id = S.target.id;
  if (!t.uri || !edit({ type: 'del', at })) return;
  S.sel = null; render();
  toast(`Σβήστηκε: ${t.t}`, t.local ? null : () => {
    if (S.target?.id !== id) return toast('Άλλαξες playlist, η αναίρεση δεν γίνεται πια.');
    if (edit({ type: 'ins', at: Math.min(at, targetList().length), track: t })) render();
  });
}
// Κρατώντας πατημένο το βελάκι, το τραγούδι συνεχίζει να ανεβαίνει ή να κατεβαίνει.
let holding = false, holdTimer;
function stopHold() { holding = false; clearTimeout(holdTimer); }
$('#tools').addEventListener('pointerdown', e => {
  const b = e.target.closest('[data-move]'); if (!b) return;
  stopHold(); holding = true;
  const dir = +b.dataset.move;
  const step = wait => { if (moveSel(dir)) holdTimer = setTimeout(step, wait, 110); else stopHold(); };
  step(450);
});
for (const ev of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(ev, stopHold);
document.addEventListener('visibilitychange', stopHold);
$('#tools').addEventListener('contextmenu', e => e.preventDefault());

/* ---------- Οθόνες ---------- */
const PLAY = '<svg class="pl" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z" fill="currentColor"/></svg><svg class="pa" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h3.5v12H3zM9.5 2H13v12H9.5z" fill="currentColor"/></svg>';
const art = src => src ? `<img class="art" src="${esc(src)}" alt="" loading="lazy">` : '<div class="art"></div>';
const HEART = '<div class="art"><svg width="26" height="26" viewBox="0 0 24 24"><path d="M12 21C3 14 2 10 2 7.500A5 5 0 0 1 12 6a5 5 0 0 1 10 1.500C22 10 21 14 12 21z" fill="currentColor"/></svg></div>';
const playBtn = (t, attr) => `<button class="pb" ${attr} data-uri="${esc(t.uri)}" ${t.local ? 'disabled' : ''} aria-label="Προακρόαση: ${esc(t.t)}">${PLAY}</button>`;
const songRow = (t, i) => `<div class="r song" data-uri="${esc(t.uri)}">${art(t.img)}<div class="t"><b>${esc(t.t)}</b><span>${esc(t.a)} · ${mmss(t.d)}</span><em>✓ Στο playlist</em></div>${playBtn(t, `data-i="${i}"`)}</div>`;
const openRow = (href, x, sub, pict) => `<a class="r" style="text-decoration:none" href="${href}">${pict || art(x.img)}<div class="t"><b>${esc(x.name)}</b><span>${esc(sub)}</span></div><svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="#b5a999" stroke-width="2" stroke-linecap="round"/></svg></a>`;
const note = s => `<p class="note">${esc(s)}</p>`;

function route() {
  const [, a, id] = location.hash.split('/');
  if (a === 'playlist') return { kind: 'target' };
  if (a === 'liked') return { kind: 'liked' };
  if (id && ['p', 'album', 'artist'].includes(a)) return { kind: a, id };
  return { kind: 'home' };
}
let shown = [];      // τα τραγούδια της οθόνης, για τα κουμπιά ▶
const extra = {};    // άλμπουμ και καλλιτέχνες που ανοίχτηκαν
const scrolls = {};
let viewKey = '';

function render() {
  if ($('#app').hidden) return;
  const r = route(), key = location.hash || '#/', main = $('#main');
  const keep = key === viewKey ? main.scrollTop : scrolls[key] || 0;
  $('#targetName').textContent = S.target?.name || 'Διάλεξε playlist';
  $('#navLib').toggleAttribute('aria-current', r.kind !== 'target');
  $('#navPl').toggleAttribute('aria-current', r.kind === 'target');
  shown = [];
  if (r.kind !== 'target') { S.sel = null; if (P.slot === 'list') stopPreview(); }
  let html;
  if (r.kind === 'home') html = home(key !== viewKey);
  else if (r.kind === 'target') html = targetView();
  else html = collection(r);
  if (S.err) html = `<p class="warn" style="padding:8px 16px">${esc(S.err)}</p>` + html;
  $('#view').innerHTML = html;
  const pick = r.kind === 'target' && selected();
  $('#tools').hidden = !pick;
  if (pick) { $('#toolsName').textContent = pick.t; $('#tools [data-del]').disabled = !pick.uri; }
  viewKey = key; main.scrollTop = keep;
  paintDeck();
}
function listSongs(list) {
  shown = list.filter(Boolean);
  return shown.map(songRow).join('');
}
function home(fresh) {
  if (fresh || !$('#q')) {
    $('#sub').innerHTML = `<input class="search" id="q" type="search" placeholder="Αναζήτηση στη βιβλιοθήκη μου" aria-label="Αναζήτηση στη βιβλιοθήκη μου"><div class="tabs">${[['playlists', 'Playlists'], ['albums', 'Άλμπουμ'], ['artists', 'Καλλιτέχνες']].map(([k, n]) => `<button data-tab="${k}">${n}</button>`).join('')}</div>`;
    $('#q').value = S.q;
  }
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tab === S.tab));
  $('.tabs').hidden = !!S.q;
  if (S.q) return searchView();
  const plRow = p => openRow('#/p/' + p.id, p, ['Playlist', p.by, p.n != null && songs(p.n)].filter(Boolean).join(' · '));
  if (S.tab === 'playlists') return openRow('#/liked', { name: 'Τραγούδια που σου αρέσουν' }, S.liked ? songs(S.liked.length) : 'Φορτώνει…', HEART) + S.playlists.map(plRow).join('');
  const l = S[S.tab];
  if (!l) return note('Φορτώνει…');
  if (!l.length) return note(S.tab === 'albums' ? 'Δεν έχεις αποθηκευμένα άλμπουμ.' : 'Δεν ακολουθείς καλλιτέχνες.');
  return l.map(x => openRow(`#/${S.tab === 'albums' ? 'album' : 'artist'}/${x.id}`, x, x.sub)).join('');
}
function searchView() {
  const words = norm(S.q).split(/\s+/).filter(Boolean), hit = s => { const n = norm(s); return words.every(w => n.includes(w)); };
  const cols = [...S.playlists.map(x => ['p', x, 'Playlist']), ...(S.albums || []).map(x => ['album', x, x.sub]), ...(S.artists || []).map(x => ['artist', x, x.sub])]
    .filter(([, x]) => hit(x.name)).slice(0, 8);
  const seen = new Set(), found = [];
  for (const l of [S.liked, ...S.playlists.map(p => S.lists[p.id]?.tracks)]) for (const t of l || []) {
    if (!t || seen.has(t.uri)) continue; seen.add(t.uri);
    if (found.length < 100 && hit(t.t + ' ' + t.a)) found.push(t);
  }
  if (!cols.length && !found.length) return note('Δεν βρέθηκε κάτι στη βιβλιοθήκη σου.');
  return (found.length ? '<div class="h">Τραγούδια</div>' + listSongs(found) : '') + (cols.length ? '<div class="h">Playlists, άλμπουμ, καλλιτέχνες</div>' + cols.map(([k, x, s]) => openRow(`#/${k}/${x.id}`, x, s)).join('') : '');
}
function crumb(name, info) {
  $('#sub').innerHTML = `<div class="crumb"><button data-back aria-label="Πίσω"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button><b>${esc(name)}</b><span>${esc(info || '')}</span></div>`;
}
function collection({ kind, id }) {
  if (kind === 'liked') {
    crumb('Τραγούδια που σου αρέσουν', S.liked ? songs(S.liked.length) : '');
    return !S.liked ? note('Φορτώνει…') : S.liked.length ? listSongs(S.liked) : note('Δεν έχεις τραγούδια εδώ ακόμα.');
  }
  if (kind === 'p') {
    const p = S.playlists.find(x => x.id === id), l = S.lists[id];
    crumb(p?.name || 'Playlist', l?.tracks ? songs(l.tracks.length) : '');
    if (l?.blocked) return note('Το Spotify δεν δίνει τα τραγούδια αυτού του playlist σε άλλα apps. Αντίγραψέ τα σε δικό σου playlist για να τα δεις εδώ.');
    if (l?.tracks) return l.tracks.length ? listSongs(l.tracks) : note('Αυτό το playlist είναι άδειο.');
    return note('Φορτώνει…');
  }
  const x = extra[id], base = [...(S.albums || []), ...(S.artists || [])].find(a => a.id === id);
  crumb(x?.name || base?.name || '', x?.tracks ? songs(x.tracks.length) : '');
  if (!x) return note('Φορτώνει…');
  return x.tracks ? listSongs(x.tracks) : x.albums.map(a => openRow('#/album/' + a.id, a, a.sub)).join('') || note('Δεν βρέθηκαν άλμπουμ.');
}
function nowIndex(list) {
  if (!S.player?.uri || S.player.ctx !== S.target?.uri) return -1;
  return list.findIndex(t => t.uri === S.player.uri);
}
function targetView() {
  const l = targetList();
  if (!S.target) { $('#sub').innerHTML = ''; return note('Διάλεξε πρώτα σε ποιο playlist στέλνεις, από το όνομα πάνω.'); }
  if (!l) { $('#sub').innerHTML = ''; return note('Φορτώνει…'); }
  const at = nowIndex(l), left = l.length - at - 1, sh = at >= 0 && S.player.shuffle;
  $('#sub').innerHTML = `<div class="sum">${songs(l.length)}${at >= 0 && !sh ? ` · ${left === 1 ? 'απομένει 1' : 'απομένουν ' + left} μετά από αυτό` : ''}</div>` +
    (l.length && !selected() ? '<div class="sum">Πάτα ένα τραγούδι για να το μετακινήσεις ή να το σβήσεις.</div>' : '') +
    (sh ? '<div class="warn">Η τυχαία αναπαραγωγή είναι ανοιχτή. Κλείσε την στο Spotify για να παίζουν με τη σειρά.</div>' : '');
  if (!l.length) return note('Το playlist είναι άδειο. Στείλε το πρώτο τραγούδι.');
  const sel = selected() ? S.sel.i : -1;
  return l.map((t, i) => `<div class="r pick ${!sh && i < at ? 'done' : ''} ${i === sel ? 'sel' : ''}"><button class="hit" data-sel="${i}" aria-pressed="${i === sel}"><span class="n">${i + 1}</span>${art(t.img)}<div class="t"><b>${esc(t.t)}</b><span>${esc(t.a)}</span>${i === at ? '<em class="nowp">Παίζει τώρα</em>' : i === l.length - 1 ? '<em>Τελευταίο</em>' : ''}</div></button>${playBtn(t, `data-slot="list" data-at="${i}"`)}</div>`).join('');
}

function slotHtml(t, slot, empty) {
  return t ? `${art(t.img)}<div class="t"><b>${esc(t.t)}</b><span>${esc(t.a)}</span></div>${playBtn(t, `data-slot="${slot}"`)}` : `<p>${empty}</p>`;
}
function paintDeck() {
  const l = last();
  if ((P.slot === 'last' && P.uri !== l?.uri) || (P.slot === 'list' && targetList() && !targetList().some(t => t.uri === P.uri))) {
    P.ctl?.pause(); clearTimeout(P.timer); P.slot = P.uri = null; P.on = false; $('.lab.last .time').textContent = '';
  }
  $('#lastLabel').textContent = P.slot === 'list' ? 'Ακούς από το playlist' : 'Τελευταίο στη λίστα';
  $('#slotLast').innerHTML = slotHtml(l, 'last', !S.target ? 'Διάλεξε playlist πάνω.' : targetList() ? 'Το playlist είναι άδειο.' : S.lists[S.target.id]?.blocked ? 'Δεν διαβάζεται αυτό το playlist.' : 'Φορτώνει…');
  $('#slotCand').innerHTML = slotHtml(S.cand, 'cand', 'Πάτα ▶ σε ένα τραγούδι της βιβλιοθήκης.');
  $('#deck').dataset.slot = P.slot || '';
  const dup = S.cand && targetList()?.some(t => t.uri === S.cand.uri), b = $('#send');
  b.disabled = !S.cand || !S.target || sending;
  b.textContent = sending ? 'Στέλνεται…' : dup ? 'Υπάρχει ήδη. Στείλε το ξανά' : 'Στείλε στο playlist';
  paintState();
}
function paintState() {
  const inSet = new Set((targetList() || []).map(t => t.uri));
  document.querySelectorAll('.song').forEach(n => {
    n.classList.toggle('in', inSet.has(n.dataset.uri));
    n.classList.toggle('cur', S.cand?.uri === n.dataset.uri);
  });
  document.querySelectorAll('.pb').forEach(n => n.classList.toggle('on', P.on && (P.slot === (n.dataset.slot || 'cand') || (P.slot === 'last' && n.dataset.slot === 'list')) && P.uri === n.dataset.uri));
}

async function openRoute() {
  const r = route();
  render();
  try {
    if (r.kind === 'p') await loadList(r.id);
    else if (r.kind === 'target') { pollPlayer(); if (S.target) await loadList(S.target.id); }
    else if (r.kind === 'album' && !extra[r.id]) {
      const a = await api('/albums/' + r.id);
      const items = a.tracks.total > a.tracks.items.length ? await pages(`/albums/${r.id}/tracks`) : a.tracks.items;
      extra[r.id] = { name: a.name, tracks: items.map(t => slim(t, a)) };
    } else if (r.kind === 'artist' && !extra[r.id]) {
      const name = S.artists?.find(a => a.id === r.id)?.name;
      const l = await pages(`/artists/${r.id}/albums?include_groups=album,single`, 10);
      extra[r.id] = { name, albums: l.map(a => ({ id: a.id, name: a.name, img: pic(a.images), sub: (a.release_date || '').slice(0, 4) })) };
    } else return;
    render();
  } catch (e) { if (ls.get('token')) { toast(explain(e)); if (location.hash.includes(r.id)) $('#view').innerHTML = note(explain(e)); } }
}
async function setTarget(p, quiet) {
  if (!quiet && running) await running;
  if (!quiet) { S.sel = null; if (P.slot !== 'cand') stopPreview(); }
  S.target = { id: p.id, uri: p.uri, name: p.name }; ls.set('target', S.target);
  if (!quiet) { render(); loadList(p.id).then(render, e => toast(explain(e))); }
}
function openPicker() {
  const own = S.playlists.filter(p => p.mine);
  $('#picker').innerHTML = '<h2>Σε ποιο playlist στέλνεις;</h2>' +
    (own.map(p => `<button class="r" data-pick="${esc(p.id)}">${art(p.img)}<div class="t"><b>${esc(p.name)}</b><span>${p.n != null ? songs(p.n) : ''}</span></div>${p.id === S.target?.id ? '<span class="tag z">Επιλεγμένο</span>' : ''}</button>`).join('') || note(lastSync ? 'Δεν έχεις δικό σου playlist. Φτιάξε ένα στο Spotify και πάτα Ανανέωση.' : 'Φορτώνει…')) +
    '<div class="row"><button class="btn" data-sync>Ανανέωση</button><button class="btn" data-logout>Αποσύνδεση</button></div>';
  if (!$('#picker').open) $('#picker').showModal();
}
let toastTimer, undo = null;
function hideToast() { undo = null; $('#toast').classList.remove('show', 'act'); }
function toast(s, onUndo) {
  const t = $('#toast'); undo = onUndo || null;
  t.innerHTML = `<span>${esc(s)}</span>${undo ? '<button id="undo">Αναίρεση</button>' : ''}`;
  t.classList.add('show'); t.classList.toggle('act', !!undo);
  clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, undo ? 7000 : 3500);
}
function showSetup(msg) {
  $('#app').hidden = true; const s = $('#setup'); s.hidden = false;
  s.innerHTML = `<h1>Cue</h1><p>Άκου πρώτα στα ακουστικά, μετά στείλε στο playlist.</p>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}
  <form><label for="cid">Client ID από το Spotify</label><input class="search" id="cid" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(ls.get('client') || '')}">
  <button class="btn go">Σύνδεση με Spotify</button></form>
  <h2 style="font-size:18px;margin-top:32px">Πώς βρίσκω το Client ID</h2>
  <ol><li>Άνοιξε το <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a> και συνδέσου με τον Premium λογαριασμό.</li>
  <li>Πάτα <b>Create app</b>. Όνομα και περιγραφή βάλε ό,τι θέλεις.</li>
  <li>Στο <b>Redirect URIs</b> βάλε ακριβώς αυτό και πάτα Add:<code>${esc(REDIRECT)}</code></li>
  <li>Διάλεξε <b>Web API</b>, αποδέξου τους όρους και πάτα <b>Save</b>.</li>
  <li>Αντίγραψε το <b>Client ID</b> και βάλε το πάνω. Το Client Secret δεν χρειάζεται, μην το βάλεις πουθενά.</li></ol>`;
  s.querySelector('form').onsubmit = e => {
    e.preventDefault(); const v = $('#cid').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(v)) return toast('Το Client ID έχει 32 χαρακτήρες (γράμματα a-f και αριθμούς). Έλεγξέ το.');
    ls.set('client', v); login();
  };
}

/* ---------- Χειρισμοί ---------- */
document.addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const d = b.dataset;
  if (d.slot === 'list') { const t = targetList()[d.at]; preview(t, t.uri === last()?.uri ? 'last' : 'list'); }
  else if (d.slot) preview(d.slot === 'last' ? last() : S.cand, d.slot);
  else if (d.i) preview(shown[d.i], 'cand');
  else if (d.sel) { const i = +d.sel, t = targetList()[i]; S.sel = S.sel?.i === i ? null : { i, uri: t.uri }; render(); }
  else if (d.move) { if (e.detail === 0) moveSel(+d.move); } // πληκτρολόγιο· η αφή περνά από το pointerdown
  else if ('del' in d) deleteSel();
  else if ('unsel' in d) { S.sel = null; render(); }
  else if (b.id === 'undo') { const f = undo; hideToast(); f?.(); }
  else if (d.tab) { S.tab = d.tab; $('#main').scrollTop = 0; render(); }
  else if ('back' in d) history.length > 1 ? history.back() : location.hash = '#/';
  else if (b.id === 'target') openPicker();
  else if (b.id === 'send') send();
  else if (d.pick) { $('#picker').close(); setTarget(S.playlists.find(p => p.id === d.pick)); }
  else if ('sync' in d) { $('#picker').close(); refresh(); }
  else if ('logout' in d) logout();
});
$('#picker').addEventListener('click', e => { if (e.target.id === 'picker') e.target.close(); });
let qTimer;
document.addEventListener('input', e => { if (e.target.id === 'q') { clearTimeout(qTimer); qTimer = setTimeout(() => { S.q = e.target.value.trim(); $('#main').scrollTop = 0; render(); }, 150); } });
$('#main').addEventListener('scroll', () => { scrolls[viewKey] = $('#main').scrollTop; }, { passive: true });
window.addEventListener('hashchange', openRoute);
async function refresh() {
  toast('Ανανέωση…'); pollPlayer();
  try { await sync(); const r = route(); if (r.kind === 'p') { await loadList(r.id); render(); } toast('Η βιβλιοθήκη ενημερώθηκε.'); } catch (e) { if (ls.get('token')) toast(explain(e)); }
}
{ // τράβηγμα προς τα κάτω για ανανέωση
  const m = $('#main'), p = $('#ptr'); let y0 = null, dy = 0;
  m.addEventListener('touchstart', e => { y0 = m.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  m.addEventListener('touchmove', e => { if (y0 == null) return; dy = m.scrollTop > 0 ? 0 : Math.max(0, e.touches[0].clientY - y0); p.style.height = Math.min(64, dy / 2) + 'px'; p.textContent = dy > 120 ? 'Άφησε για ανανέωση' : 'Τράβα για ανανέωση'; }, { passive: true });
  const end = () => { p.style.height = 0; if (y0 != null && dy > 120) refresh(); y0 = null; };
  m.addEventListener('touchend', end); m.addEventListener('touchcancel', () => { dy = 0; end(); });
}
const tick = () => { if (!document.hidden && ls.get('token') && Date.now() - lastSync > SYNC_MS - 5000) sync().catch(() => {}); };
setInterval(tick, 30e3);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !ls.get('token')) return;
  pollPlayer(); if (Date.now() - lastSync > 10e3) sync().catch(() => {});
});

async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const q = new URLSearchParams(location.search), saved = ls.get('pkce');
  if (q.has('code') || q.has('error')) {
    history.replaceState(null, '', REDIRECT); ls.set('pkce', null);
    if (q.has('error')) return showSetup('Η σύνδεση ακυρώθηκε. Δοκίμασε ξανά.');
    if (!saved || saved.state !== q.get('state')) return showSetup('Η σύνδεση δεν ολοκληρώθηκε. Δοκίμασε ξανά.');
    try { await tokenCall({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT, code_verifier: saved.verifier }); }
    catch (e) { return showSetup('Η σύνδεση απέτυχε: ' + e.message); }
  }
  if (!ls.get('token')) return showSetup();
  $('#app').hidden = false;
  loadEmbedScript();
  const [me, liked, pl, al, ar, tl] = await Promise.all(['me', 'liked', 'playlists', 'albums', 'artists', 'list2:' + S.target?.id].map(load));
  Object.assign(S, { me, liked, playlists: pl || [], albums: al, artists: ar });
  if (tl) S.lists[S.target.id] = tl;
  render();
  pollPlayer();
  sync().then(() => { if (!S.target) openPicker(); }, () => {});
  if (route().kind !== 'home') openRoute();
}
start();
