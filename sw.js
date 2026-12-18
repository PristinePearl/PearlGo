/* Pearl Go service worker: offline shell + notifications (+ background check where the browser allows) */
const VER = 'pearlgo-v2', SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

/* network-first for the page, cache fallback offline. API (script.google.com) and other origins are never touched. */
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin) return;
  e.respondWith(fetch(r).then(res => { if (res.ok) { const cp = res.clone(); caches.open(VER).then(c => c.put(r, cp)); } return res; })
    .catch(() => caches.match(r).then(m => m || (r.mode === 'navigate' ? caches.match('./index.html') : Response.error()))));
});

/* ---------- tiny IndexedDB key/value store (page writes session + last counts, worker reads) ---------- */
const db = () => new Promise((ok, no) => { const q = indexedDB.open('pearlgo', 1); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); });
const kvGet = async k => { const d = await db(); return new Promise(ok => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => ok(q.result); q.onerror = () => ok(undefined); }); };
const kvSet = async (k, v) => { const d = await db(); return new Promise(ok => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => ok(); t.onerror = () => ok(); }); };

/* what to say for a change in the counts. Same rule as the page: notify only when a count goes UP. */
function diff(prev, cur) {
  const out = [], up = k => (cur[k] || 0) > (prev[k] || 0);
  if (up('approvals')) out.push({ tag: 'approvals', go: 'approvals', title: 'Approval pending', body: cur.approvals + ' request' + (cur.approvals > 1 ? 's' : '') + ' waiting for your approval' });
  if (up('booking')) out.push({ tag: 'booking', go: 'booking', title: 'Booking desk', body: cur.booking + ' request' + (cur.booking > 1 ? 's' : '') + ' pending booking' });
  if (up('attention')) out.push({ tag: 'attention', go: 'mine', title: 'Needs your attention', body: 'A request of yours needs your action (clarification / draft)' });
  return out;
}

async function check() {
  const s = await kvGet('session'); if (!s || !s.api || !s.token || s.notify === false) return;
  if (self.Notification && Notification.permission !== 'granted') return;
  const post = (action, p, token) => fetch(s.api, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, token, p: p || {} }) }).then(r => r.json());
  let r = await post('dashboard', {}, s.token);
  if (r && r.auth && s.cred) { const l = await post('login', { empId: s.cred.id, password: s.cred.pw }, null); if (l && l.ok) { s.token = l.data.token; await kvSet('session', s); r = await post('dashboard', {}, s.token); } }
  if (!r || !r.ok) return;
  const d = r.data, cur = { approvals: d.approvals || 0, booking: d.booking || 0, attention: (d.mine && d.mine.attention) || 0 };
  const prev = await kvGet('counts'); await kvSet('counts', cur);
  if (!prev) return;
  /* if a page is open and visible it raises its own alerts */
  const cl = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (cl.some(c => c.visibilityState === 'visible')) return;
  for (const n of diff(prev, cur)) await self.registration.showNotification(n.title, { body: n.body, tag: n.tag, renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', data: { go: n.go } });
  if (self.navigator && navigator.setAppBadge) { const t = cur.approvals + cur.booking + cur.attention; try { t ? navigator.setAppBadge(t) : navigator.clearAppBadge(); } catch (e) {} }
}

self.addEventListener('periodicsync', e => { if (e.tag === 'pearlgo-check') e.waitUntil(check().catch(() => {})); });
self.addEventListener('message', e => { if (e.data === 'check') e.waitUntil(check().catch(() => {})); });

/* Web Push: the push only wakes the worker; the text is fetched from the server with the user's own session */
const post_ = (s, action, p) => fetch(s.api, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, token: s.token, p: p || {} }) }).then(r => r.json());
async function onPush(e) {
  const cl = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (cl.some(c => c.visibilityState === 'visible')) { cl.forEach(c => c.postMessage({ poll: 1 })); return; }   /* app is on screen: it refreshes itself */
  let shown = 0, d = {}; try { d = e.data ? e.data.json() : {}; } catch (x) { }
  if (d.title) { await self.registration.showNotification(d.title, { body: d.body || '', tag: d.tag, icon: 'icon-192.png', badge: 'icon-192.png', data: { go: d.go || '' } }); shown++; }
  const s = await kvGet('session');
  if (s && s.api && s.token) {
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await post_(s, 'pushInbox', { endpoint: sub ? sub.endpoint : '' });
      for (const n of (r.ok ? r.data.items : [])) { await self.registration.showNotification(n.title, { body: n.body, tag: n.tag || n.go, renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', data: { go: n.go, id: n.id } }); shown++; }
      const q = await post_(s, 'dashboard');                  /* remember the counts so the 60-second check does not alert twice */
      if (q.ok) { const c = { approvals: q.data.approvals || 0, booking: q.data.booking || 0, attention: (q.data.mine && q.data.mine.attention) || 0 }; await kvSet('counts', c); const t = c.approvals + c.booking + c.attention; try { t ? navigator.setAppBadge(t) : navigator.clearAppBadge(); } catch (x) { } }
    } catch (x) { }
  }
  if (!shown) await self.registration.showNotification('Pearl Go', { body: 'You have new activity. Tap to open.', tag: 'generic', icon: 'icon-192.png', badge: 'icon-192.png', data: { go: '' } });   /* a visible alert is always required */
}
self.addEventListener('push', e => e.waitUntil(onPush(e)));
/* the browser rotated the subscription: tell the server the new address */
self.addEventListener('pushsubscriptionchange', e => e.waitUntil((async () => {
  const s = await kvGet('session'); if (!s || !s.vapid) return;
  const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: s.vapid });
  await post_(s, 'pushSubscribe', { endpoint: sub.endpoint, ua: 'renewed' });
})()));

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const go = (e.notification.data && e.notification.data.go) || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cl => {
    const c = cl[0];
    if (c) { c.postMessage({ go }); return c.focus(); }
    return self.clients.openWindow('./' + (go ? '?go=' + go : ''));
  }));
});
