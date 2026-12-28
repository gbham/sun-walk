# Deploying Sun Walk on Vercel

Sun Walk deploys as a static Vite site on Vercel's Hobby (free) tier. `vercel.json` configures the build command, static output directory, cache headers, and security headers.

## 1. Connect `gbham/sun-walk` to Vercel

1. Sign in to [vercel.com](https://vercel.com) with GitHub and select **Add New → Project**.
2. Import the `gbham/sun-walk` repository.
3. Confirm Vercel detects `vercel.json` settings:
   - **Framework Preset**: Vite
   - **Build Command**: `npm run build`
   - **Output Directory**: `dist`
4. Click **Deploy**. Vercel builds every pull request as a preview URL and deploys `main` to production.

## 2. Publish versioned Lisbon City Pack and basemap assets

Compile a versioned *Concelho de Lisboa* release bundle by following [docs/building-lisbon-pack.md](building-lisbon-pack.md):

```bash
.venv/bin/python -m city_pack_builder \
  --osm-pbf data/raw/osm/portugal-latest.osm.pbf \
  --dgt-mdt-dir data/raw/dgt/mdt \
  --dgt-mds-dir data/raw/dgt/mds \
  --basemap-pmtiles data/cache/lisbon-muted.pmtiles \
  --version 2025.03 \
  --release-dir dist/release
```

The builder writes hashed, immutable filenames and an updated manifest under `dist/release/`:

- `dist/release/assets/packs/lisbon-<version>-<sha8>.swpk` (<= 6 MB)
- `dist/release/assets/basemaps/lisbon-muted-<version>-<sha8>.pmtiles` (<= 15 MB)
- `dist/release/city-pack-manifest.json`

Copy those files into `public/` before you commit and push so Vite bundles them into `dist/`:

```bash
mkdir -p public/assets/packs public/assets/basemaps
cp dist/release/assets/packs/*.swpk public/assets/packs/
cp dist/release/assets/basemaps/*.pmtiles public/assets/basemaps/
cp dist/release/city-pack-manifest.json public/city-pack-manifest.json
```

Remove superseded `.swpk` and `.pmtiles` files from `public/assets/` once clients no longer need them. Keep each filename content-hashed so browsers and Vercel's CDN can cache it for one year (`immutable`) while `/city-pack-manifest.json` revalidates on every load (`no-cache`).

## 3. Verify headers, `Range`/`206`, and offline Service Worker caching

Replace `<LIVE_URL>` with your Vercel deployment URL (for example, `https://sun-walk.vercel.app`) and run these checks.

### Security and revalidation headers

```bash
curl -sI "<LIVE_URL>/" | grep -iE '^(http/|x-content-type-options|referrer-policy|permissions-policy):'
curl -sI "<LIVE_URL>/city-pack-manifest.json" | grep -iE '^(http/|cache-control|content-type):'
curl -sI "<LIVE_URL>/sw.js" | grep -iE '^(http/|cache-control|content-type):'
```

Expect:

- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: geolocation=(self)`
- `Cache-Control: no-cache` on both `/city-pack-manifest.json` and `/sw.js`

### Immutable caching and HTTP byte-range (`206`) on PMTiles

Read the live pack and basemap URLs from `/city-pack-manifest.json`, then test `Range` support on the `.pmtiles` archive:

```bash
PACK_URL=$(curl -s "<LIVE_URL>/city-pack-manifest.json" | node -e "const m = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(m.pack.url);")
PMTILES_URL=$(curl -s "<LIVE_URL>/city-pack-manifest.json" | node -e "const m = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(m.basemap.pmtilesUrl || '');")

curl -sI "<LIVE_URL>${PACK_URL}" | grep -iE '^(http/|cache-control|content-type):'
test -n "${PMTILES_URL}" || { echo "No basemap.pmtilesUrl configured in city-pack-manifest.json" >&2; exit 1; }
curl -sD - -o /dev/null -H "Range: bytes=0-127" "<LIVE_URL>${PMTILES_URL}" | grep -iE '^(http/|accept-ranges|content-range|content-length|cache-control):'
```

Expect:

- `Cache-Control: public, max-age=31536000, immutable` on the `.swpk` and `.pmtiles` URLs
- `HTTP/2 206` (or `HTTP/1.1 206`), `Accept-Ranges: bytes`, `Content-Range: bytes 0-127/...`, and `Content-Length: 128` on the `.pmtiles` request

### Offline Service Worker caching

1. Open `<LIVE_URL>` in Chrome DevTools → **Application → Service Workers** and confirm `/sw.js` registers and reaches **activated and is running**.
2. Open **Application → Cache Storage → `sun-walk-pwa-v1`** and confirm it holds `/`, `/city-pack-manifest.json`, the hashed Vite JS/CSS bundles, and the `.swpk` City Pack (plus `.pmtiles` when configured).
3. Enable **Offline** in the **Network** panel and reload the page.
4. Confirm the app loads, renders the Lisbon map, and plans a Sun Loop or Sunny Route with zero failed same-origin requests.
