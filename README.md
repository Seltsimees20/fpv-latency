# FPV Latency Meter

A static website that measures FPV glass-to-glass video latency with a phone's 240 fps slow-motion camera.

* **1 · Test**: flashes the screen white (fullscreen, random gaps). Point the FPV camera at it and film both the screen and the goggles/monitor at 240 fps.
* **2 · Calculator**: upload the video, drag one box over the computer screen (reference) and one over the goggles/monitor screen. The page decodes every frame and reports:
  * **First pixel change**: reference starts → first part of the FPV screen turns white
  * **Whole image changed**: reference starts → ~95 % of the FPV screen is white
  * fill/scan-out time, per-flash table, frame filmstrip, scan-out map, CSV export

Everything runs in the browser. The video is never uploaded. It uses WebCodecs + [mp4box.js](https://github.com/gpac/mp4box.js) (BSD-3, vendored in `public/vendor/`) for frame-exact decoding, and falls back to frame-by-frame seeking where WebCodecs can't decode the file.

## Deploy (GitHub + Cloudflare)

1. Create a new GitHub repository (e.g. `fpv-latency`) and push this folder to it:
   ```bash
   git init && git add . && git commit -m "FPV latency meter"
   git branch -M main
   git remote add origin https://github.com/<you>/fpv-latency.git
   git push -u origin main
   ```
2. In the Cloudflare dashboard go to **Workers & Pages → Create → Import a repository**, pick the repo and deploy.
   The included `wrangler.jsonc` tells Cloudflare to serve the `public/` folder. There is no build step.
   *Using Cloudflare Pages instead?* Build command: *(empty)*, build output directory: `public`.
3. Every `git push` to `main` redeploys automatically. Add a custom domain under the project's **Settings → Domains & Routes**.

Local preview: `npx wrangler dev`, or any static server, e.g. `python3 -m http.server -d public`.

## Tips for good measurements

* Record 20+ flashes. The random gaps mean averaging gives sub-frame accuracy (1 frame at 240 fps = 4.17 ms).
* Lock exposure/focus on the phone. Make sure neither screen is blown out or too dark.
* Keep each box inside the screen's picture area. Bezels are ignored automatically, but less background is better.
* iPhone slow-mo is HEVC by default. Chrome/Edge on Windows/Mac and Safari decode it. If your browser can't, set Camera → Formats → *Most Compatible* (H.264).
* If the file was exported at 30 fps (retimed slow-mo), leave **Recorded at** = 240. Timing is frame count ÷ capture fps.
