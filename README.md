# Upstairs Jukebox

A shared music queue. People add YouTube / YouTube Music links (or just type a
song name) on a web page; a Raspberry Pi 4 on the guest Wi-Fi plays them through
the good speakers. Radio fills in whenever the queue is empty.

- `public/index.html` – the page (served by the Worker)
- `src/index.js` – Cloudflare Worker API, stores everything in D1
- `public/player.html` – browser player (laptop alternative to the Pi), at `/player`
- `pi/` – the player that runs on the Pi (mpv + yt-dlp)

## 1. Deploy the Worker

```bash
npm install
npx wrangler login
npx wrangler d1 create upstairs-jukebox      # copy the database_id it prints into wrangler.toml
npx wrangler secret put PLAYER_TOKEN         # any long random string, e.g. from: openssl rand -hex 24
npx wrangler secret put ROOM_PIN             # optional: a PIN the page asks for once per device
npx wrangler deploy
```

Tables create themselves on the first request, and six ABC stations are pre-loaded.
Other stations (Mix 102.3, Nova, Triple M…) are added from the page with
"Find another station", which searches radio-browser.info.

`SKIP_VOTES` in `wrangler.toml` sets how many votes skip a song (default 2).
Whoever queued the song can always skip it straight away.

## 2. Set up the Pi 4

1. Flash **Raspberry Pi OS Lite (64-bit)** with Raspberry Pi Imager. In the Imager
   settings set the guest Wi-Fi, a username, and turn on SSH.
2. Plug the speakers into the Pi's 3.5 mm jack (or USB).
3. If the guest Wi-Fi has a "click to accept" login page, the Pi can't press it.
   Ask IT to whitelist the Pi's MAC address (`ip link show wlan0`).
4. Copy the `pi` folder over and install:

```bash
scp -r pi <user>@<pi-ip>:~/jukebox
ssh <user>@<pi-ip>
cd ~/jukebox && chmod +x install.sh
sudo ./install.sh https://upstairs-jukebox.<your-subdomain>.workers.dev <PLAYER_TOKEN>
journalctl -u jukebox -f
```

Using USB speakers instead of the jack: run `mpv --audio-device=help`, put the
`alsa/...` name into `AUDIO_DEVICE` in `/etc/jukebox.env`, then
`sudo systemctl restart jukebox`.

## Or: play from a laptop instead of the Pi

Open `https://upstairs-jukebox.<your-subdomain>.workers.dev/player` on the laptop
with the good speakers, paste the `PLAYER_TOKEN` once, and click **Start playing**.
Leave the tab open. It uses YouTube's embedded player, so:

- songs whose owners block embedding are skipped automatically
- only YouTube links and typed song names play (other links are skipped)
- ads show unless that browser is signed into YouTube Premium
- radio streams are relayed through the Worker, so `http://` stations still work

Run one player at a time: the Pi or the browser tab, not both.

## Cloudflare free-plan usage

The Pi polls every 3 s (about 29k requests a day) and each open page polls every
3 s only while it's visible. That stays under the free 100k Worker requests a day,
but keep in mind it shares that allowance with your other Workers. Raise
`POLL_SECONDS` in `/etc/jukebox.env` to cut it down.

## Troubleshooting

- **Songs skip straight away:** YouTube changed something. `sudo systemctl restart jukebox`
  updates yt-dlp; check `journalctl -u jukebox -n 50`.
- **"Player offline" on the page:** the Pi hasn't checked in for 15 s. Check power and Wi-Fi.
- **No sound but the page shows progress:** wrong `AUDIO_DEVICE`, or run `alsamixer` and turn the card up.
