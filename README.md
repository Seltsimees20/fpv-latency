# FPV Latency Meter

A static website that measures FPV glass-to-glass video latency with a phone's 240 fps slow-motion camera.

* **1 · Test**: flashes the browser window white (no fullscreen, random gaps). Point the FPV camera at it and film both the screen and the goggles/monitor at 240 fps.
* **2 · Calculator**: upload the video, drag one box over the computer screen (reference) and one over the goggles/monitor screen. The page decodes every frame and reports:
  * **First pixel change**: reference starts → first part of the FPV screen turns white
  * **Whole image changed**: reference starts → ~95 % of the FPV screen is white
  * fill/scan-out time, per-flash table, frame filmstrip, scan-out map, CSV export

Everything runs in the browser. The video is never uploaded. It uses WebCodecs + [mp4box.js](https://github.com/gpac/mp4box.js) (BSD-3, vendored in `public/vendor/`) for frame-exact decoding, and falls back to frame-by-frame seeking where WebCodecs can't decode the file.

## Install as an app

In Chrome or Edge, an **⤓ Install app** button appears in the header (or use the install icon in the address bar).
The installed app opens in its own window and works offline. Updates arrive on their own the next time it opens online.

## Deploy (GitHub + Cloudflare Pages, with API token)

The workflow in `.github/workflows/deploy.yml` deploys `public/` to Cloudflare Pages on every push to `main`.
The site will be at **https://fpv-latency.pages.dev** (change `PROJECT` in the workflow for another name).

1. Push this folder to a GitHub repository.
2. In Cloudflare: **My Profile → API Tokens → Create Token → Custom token**, permission **Account → Cloudflare Pages → Edit**. Copy the token.
3. Copy your **Account ID** (Workers & Pages overview, right side).
4. In GitHub: repo **Settings → Secrets and variables → Actions → New repository secret**:
   * `CLOUDFLARE_API_TOKEN`: the token
   * `CLOUDFLARE_ACCOUNT_ID`: the account ID
5. Go to **Actions → Deploy to Cloudflare Pages → Run workflow** (or just push a change).

Local preview: `python3 -m http.server -d public`, or `npx wrangler pages dev public`.

## Tips for good measurements

* Record 20+ flashes. The random gaps mean averaging gives sub-frame accuracy (1 frame at 240 fps = 4.17 ms).
* Lock exposure/focus on the phone. Make sure neither screen is blown out or too dark.
* Keep each box inside the screen's picture area. Bezels are ignored automatically, but less background is better.
* iPhone slow-mo is HEVC by default. Chrome/Edge on Windows/Mac and Safari decode it. If your browser can't, set Camera → Formats → *Most Compatible* (H.264).
* If the file was exported at 30 fps (retimed slow-mo), leave **Recorded at** = 240. Timing is frame count ÷ capture fps.
