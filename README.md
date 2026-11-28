# 🔁 247loop

**A free, open-source alternative to Gyre.** Loop your videos 24/7 as a livestream on YouTube, Twitch, Kick, Facebook, or any RTMP server.

No subscriptions, no accounts, no watermarks, no limits. You run it yourself, so it costs nothing. It's MIT licensed: anyone can use, change, or share it.

- 📤 Upload videos from a web dashboard (drag and drop)
- 📺 Run several streams at once, each with its own playlist and platform
- 🔀 Ordered or shuffled playlists that loop forever
- 🔌 Reconnects automatically if the connection drops or the platform hiccups
- ♻️ Streams resume by themselves after a reboot or restart
- 🪶 Very light: videos are converted **once** on upload, then streamed with no re-encoding, so a live stream uses about 1–3% CPU. A free cloud VM or an old laptop is plenty.
- 🔒 One account only: you create it on your first visit, then sign-up closes. Brute-force lockout included.

## Quick start (your own computer)

1. Install [Node.js](https://nodejs.org) (v18 or newer) and [ffmpeg](https://ffmpeg.org/download.html). Check that `ffmpeg -version` works in a terminal.
2. Download this folder, then run:
   ```
   node server.js
   ```
   On Windows you can double-click `start.bat` instead.
3. Open **http://localhost:8247**
4. Upload videos, click **+ New stream**, paste your stream key, then click **▶ Go live**.

The stream only runs while your computer is on and awake. For a true 24/7 stream, host it on a server (see below).

### Where to find your stream key

| Platform | Where |
|---|---|
| YouTube | [studio.youtube.com](https://studio.youtube.com) → Create → Go live → Stream. Turn on **Auto-start** and **Auto-stop off** in stream settings. |
| Twitch | Creator Dashboard → Settings → Stream → Primary Stream key |
| Kick | Dashboard → Settings → Stream URL & Key (copy the server URL too) |
| Facebook | Live Producer → Streaming software |

The server URL is filled in for you when you pick a platform.

## Running it 24/7 for free (cloud)

Any always-on Linux machine works: a Raspberry Pi, an old PC, or a free cloud VM. **Oracle Cloud's Always Free tier** is a good option. It includes ARM VMs with up to 4 CPUs and 24 GB RAM, plus 10 TB/month of outbound traffic. A 720p stream uses about 1 TB/month.

On an Ubuntu/Debian server:

```bash
sudo apt update && sudo apt install -y ffmpeg nodejs git
git clone <your copy of this repo> 247loop && cd 247loop
HOST=0.0.0.0 node server.js
```

The log prints a **setup code**. Open `http://YOUR_SERVER_IP:8247` (open port 8247 in your cloud firewall / security list), enter the code, and pick your username and password. That's the only account there will ever be: sign-up closes as soon as it's created. (Behind CloudPanel, nginx or Caddy, use `HOST=127.0.0.1` and your domain instead.)

### Who can get in

- **Before the account exists:** a browser on the same computer can use the dashboard. Anyone else (another device, or through a reverse proxy) only sees the setup page, and needs the setup code from the server log to create the account. 5 wrong codes block that IP for 15 minutes.
- **After the account exists:** everyone, including this computer, must log in with that username and password. After 5 wrong tries, that visitor's IP is blocked for 15 minutes. Behind a reverse proxy on the same machine, the real visitor IP is read from `X-Real-IP` / `X-Forwarded-For`.
- **Forgot the password?** Stop 247loop, delete `login.json` in the data folder, and start it again to get a new setup code. Your videos and streams are kept.
- Passwords must be 12+ characters and are stored as a salted scrypt hash. HTTPS (e.g. Let's Encrypt via your panel or Caddy) is strongly recommended so the password isn't sent in plain text.
- Prefer config over a setup page? Set `PASSWORD` (and optionally `LOGIN_USER`) and the account comes from those instead.

### Keep it running after you log out (systemd)

```bash
sudo tee /etc/systemd/system/247loop.service >/dev/null <<EOF
[Unit]
Description=247loop
After=network-online.target

[Service]
WorkingDirectory=$PWD
Environment=HOST=0.0.0.0
ExecStart=$(which node) server.js
Restart=always
User=$USER

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl enable --now 247loop
journalctl -u 247loop | grep "Setup code"   # the code for your first visit
```

### Docker

```bash
docker build -t 247loop .
docker run -d --restart unless-stopped -p 8247:8247 -v 247loop-data:/data --name 247loop 247loop
docker logs 247loop   # shows the setup code for your first visit
```

### CloudPanel / pm2

Create a Node.js site in CloudPanel with App Port `8247`, upload the files into the site's `htdocs` folder, then as the site user:

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
pm2 logs 247loop   # shows the setup code for your first visit
```

`ecosystem.config.js` binds the app to `127.0.0.1:8247`, so it's only reachable through CloudPanel's HTTPS address. Add a `@reboot pm2 resurrect` cron job so it comes back after a reboot, and raise `client_max_body_size` in the site's vhost so large videos can be uploaded.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PASSWORD` | *(none)* | Optional. Sets the login password from config instead of the first-visit setup page. |
| `LOGIN_USER` | `admin` | Username to go with `PASSWORD` |
| `PORT` | `8247` | Web dashboard port |
| `HOST` | `127.0.0.1` until a login exists, then `0.0.0.0` | Address to listen on. Set `0.0.0.0` on a server for the first visit. |
| `DATA_DIR` | `./data` | Where videos and settings are stored. Back up this folder to back up everything. |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Custom ffmpeg location |

## How it works

- **Upload:** each video is converted to a common format (the quality you pick at the top: 480p, 720p, or 1080p at 30 fps, H.264 + AAC, 2-second keyframes as YouTube recommends). Vertical or odd-sized videos get black bars; silent videos get a silent audio track.
- **Stream:** ffmpeg loops the playlist with `-c copy` (no re-encoding) and sends it over RTMP.
- **Reliability:** if ffmpeg exits, the stream reconnects after 5 s, 10 s, 20 s … up to 60 s. Editing a live stream's playlist restarts it in a couple of seconds.

Changing the quality setting means re-converting your videos (the button appears automatically). The originals are kept for this.

## Tips

- Only stream content you have the rights to. Platforms will take down looped copyrighted content.
- On YouTube, use a **persistent stream key** with auto-start enabled so the same broadcast keeps going after a reconnect.
- Upload speed: your server needs steady upload bandwidth of at least 1.5× the stream bitrate.

## License

MIT. Free for everyone, forever.
