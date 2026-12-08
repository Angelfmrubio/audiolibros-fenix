const C="vozfenix-v4",F=["./","index.html","style.css","app.js","manifest.json","icon.svg","icon-192.png","icon-512.png","logo-angelstudi07.png"];
self.addEventListener("install",e=>{self.skipWaiting();e.waitUntil(caches.open(C).then(c=>c.addAll(F)))});
self.addEventListener("activate",e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener("fetch",e=>{
  if(e.request.method!=="GET")return;
  const u=new URL(e.request.url);
  const cdn=/cdn\.jsdelivr\.net$/.test(u.hostname);
  if(u.origin!==location.origin&&!cdn)return;
  e.respondWith(fetch(e.request).then(r=>{const cl=r.clone();caches.open(C).then(x=>x.put(e.request,cl));return r}).catch(()=>caches.match(e.request)));
});
