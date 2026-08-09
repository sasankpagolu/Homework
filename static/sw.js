// Caches the app shell so the icon opens instantly with no network at all.
// Data never passes through here -- IndexedDB owns that.
// Requires a secure context, so this only activates once Tailscale HTTPS is in
// front of the app; over plain http:// registration fails and nothing breaks.

const CACHE = 'homework-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/db.js',
  '/sync.js',
  '/manifest.json',
  '/icons/icon-180.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;   // sync.js handles its own failures

  const fromCache = () => caches.match(request)
    .then((hit) => hit || caches.match('/index.html'));

  // Network-first so a redeploy is picked up as soon as the Mac is reachable,
  // falling back to the cached shell the rest of the time.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
          return response;
        }
        // A failed status is NOT a rejected fetch. Tailscale answers with 502
        // whenever the Mac is asleep or away, so without this the phone would
        // render that error page instead of the app it already has cached.
        return fromCache().then((hit) => hit || response);
      })
      .catch(fromCache),
  );
});
