"use strict";

const CACHE_PREFIX = "meta-cleaner-shell-";
const CACHE_NAME = CACHE_PREFIX + "v2-audit-2026-11-30";
const SHELL = [
  "./", "./index.html", "./style.css?v=20261130.1", "./audit.js?v=20261130.1", "./script.js?v=20261130.1", "./pwa.js", "./manifest.webmanifest",
  "./assets/nav-photo.png", "./assets/nav-clean.png", "./assets/nav-date.png", "./assets/nav-save.png",
  "./assets/icons/icon-192.png", "./assets/icons/icon-512.png", "./assets/icons/icon-maskable-512.png",
  "./assets/icons/apple-touch-icon.png", "./assets/icons/favicon-32.png", "./assets/icons/favicon-16.png"
];
const SHELL_URLS = new Set(SHELL.map(path => new URL(path, self.registration.scope).href));

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(SHELL)));
  // Updates wait until existing windows close, preserving in-memory photo edits.
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", event => {
  const request = event.request;
  // Only known app files are cached. Never intercept blob URLs or photo data.
  if (request.method !== "GET" || !SHELL_URLS.has(request.url)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request);
      if (response.ok && response.type === "basic") await cache.put(request, response.clone());
      return response;
    } catch (error) {
      const cached = await cache.match(request);
      if (cached) return cached;
      throw error;
    }
  })());
});
