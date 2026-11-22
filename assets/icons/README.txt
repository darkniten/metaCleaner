Meta app icon

Source: meta-icon.svg, a native vector extension of the existing m/sparkle brand.
New AI image generation was unavailable because the image usage limit was reached.
PNG files are technical exports of this SVG, not generated artwork.

icon-192.png: standard PWA icon, 192x192.
icon-512.png: standard PWA icon, 512x512.
icon-maskable-512.png: opaque icon with safe margins for launcher masks, 512x512.
apple-touch-icon.png: iPhone/iPad home-screen icon, 180x180.
favicon-32.png and favicon-16.png: browser tab icons.

The manifest and all URLs use relative paths to support subdirectory hosting.
Installation/service workers require HTTPS or localhost, not file:// URLs.
On iPhone use Safari > Share > Add to Home Screen.
An already-installed shortcut may retain its old icon; remove that shortcut
and add the website again if needed.

sw.js caches only the known app shell and static assets for offline opening.
Photos remain in memory and are never written to this cache.
Online requests refresh the app shell cache. For a future incompatible release,
bump CACHE_NAME in sw.js. Updates activate after old app windows close.

References:
https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable
https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
