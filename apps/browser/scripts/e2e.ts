// End-to-end check of the built app: launches Electron against a throwaway
// profile and drives the real UI over the DevTools protocol.
//
//   bun run e2e                 UI checks (providers, tabs, the agent sidebar, web pages, settings)
//   bun run e2e --agent         also has the website agent customize a site (uses your Claude plan)
//   bun run e2e --visible       show the window while testing (default: offscreen)
//   bun run e2e --only <text>   only the checks whose name contains it ("a|b": either; and the boot check)
//   bun run e2e --retries <n>   if any check fails, run everything again (up to n times, on a fresh profile);
//                               checks that pass then are reported as flaky (CI uses 1)
//
// E2E_TIMEOUT_SCALE=2 doubles every wait, for slow machines (CI's Windows runners).
//
// Screenshots go to test-results/. Run `bun run build` first.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launchElectron } from "./electron";
import { Page } from "./lib/cdp";
import { writeFixtureBrowser } from "./lib/fixture-browser";
import { reportFlaky } from "./lib/flaky";
import { TIMEOUT_SCALE } from "./lib/cdp";
import { base, type Mode } from "../src/shared/theme";
import { fileUrl } from "../src/shared/web";

const args = process.argv.slice(2);
const withAgent = args.includes("--agent");

if (!existsSync("dist/electron/main.cjs")) {
  console.error("No build found — run `bun run build` first.");
  process.exit(1);
}

const outDir = "test-results";
mkdirSync(outDir, { recursive: true });
// The long form of the path: Windows' temp folder can be an 8.3 name (C:\Users\RUNNER~1\…), which some
// comparisons of paths (file links in the chat, chat folders) don't match.
const tempDir = realpathSync.native(tmpdir());
const profile = mkdtempSync(join(tempDir, "rune-e2e-"));
// The checks drive the vertical sidebar; horizontal tabs (what a new profile starts with) have checks of their own.
{
  mkdirSync(join(profile, "data"), { recursive: true });
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(profile, "data", "rune.sqlite"));
  db.run("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)");
  db.run(`INSERT INTO settings (id, value) VALUES (1, '{"tabs":{"layout":"vertical"}}')`);
  db.close();
}
// A browser to import extensions from (instead of the real ones on this computer).
const browserDir = mkdtempSync(join(tempDir, "rune-e2e-browser-"));
const fixture = writeFixtureBrowser(browserDir);
// Where downloads go (instead of the real Downloads folder).
const downloadsDir = mkdtempSync(join(tempDir, "rune-e2e-downloads-"));
const onlyIndex = args.indexOf("--only");
const only = onlyIndex === -1 ? undefined : args[onlyIndex + 1];

const port = await new Promise<number>((resolve) => {
  const srv = createServer().listen(0, "127.0.0.1", () => {
    const { port } = srv.address() as { port: number };
    srv.close(() => resolve(port));
  });
});

// A site that isn't local, over plain HTTP: Chromium sends insecure.example to a server here (both its
// HTTP and HTTPS ports; the HTTPS attempt fails, since the server doesn't speak TLS).
const insecureSite = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    // From a local page (no warning) to the insecure site: the redirect is held back.
    if (url.pathname === "/hop") return Response.redirect("http://insecure.example/", 302);
    return new Response(
      `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Insecure site</title><h1>Over plain HTTP</h1>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  },
});
const insecureHost = `127.0.0.1:${insecureSite.port}`;

// Rendered offscreen by default: always painted (reliable screenshots). The
// headless ozone platform doesn't connect to the display server at all, so no
// window can show up on the user's screen (Wayland compositors ignore window
// positions and would open it wherever the user is). --visible shows it.
const visible = args.includes("--visible");
const electron = await launchElectron(
  {
    RUNE_USER_DATA_DIR: profile,
    RUNE_OFFSCREEN: visible ? undefined : "1",
    // A throwaway profile: no first-run setup in the way (honored only by unpackaged builds).
    RUNE_SKIP_ONBOARDING: "1",
    RUNE_BROWSER_DIRS: fixture.dirs,
    RUNE_EXTENSION_UPDATES: "0",
    RUNE_DOWNLOADS_DIR: downloadsDir,
    // The test site's name for headless tabs may resolve to it (127.0.0.1); local-name.example may not.
    RUNE_HEADLESS_TEST_HOSTS: "headless.example,other.example",
    // What the checks type never goes to a real search engine for suggestions (only the fake one's).
    RUNE_SEARCH_SUGGESTIONS_LOCAL_ONLY: "1",
    // Sites' push subscriptions never go through ntfy.sh: only through the local stand-in of the push check.
    RUNE_PUSH_LOCAL_ONLY: "1",
  },
  [
    ...(visible ? [] : ["--ozone-platform=headless", "--ozone-override-screen-size=1920,1080"]),
    // No OS keychain (it could ask to be unlocked): the key for saved requests falls back to a file.
    "--password-store=basic",
    // A fake camera and microphone for the site permission checks (no real device is touched).
    "--use-fake-device-for-media-stream",
    `--remote-debugging-port=${port}`,
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    // headless.example: the test site under a name that isn't local, for headless tabs (which don't open local
    // addresses); local-name.example: a name that resolves to a local address, which they refuse.
    `--host-resolver-rules=MAP insecure.example:80 ${insecureHost}, MAP insecure.example:443 ${insecureHost}, MAP headless.example 127.0.0.1, MAP other.example 127.0.0.1, MAP local-name.example 127.0.0.1`,
  ],
);

// A small website for the web tab checks. /feed loads its data from /api/feed
// with credentials of every kind (a cookie, a key in the URL, a bearer token).
const siteSeen: { url: string; authorization: string | null; cookie: string | null; dnt: string | null }[] = [];
const feedPage = `<title>Feed</title><h1>Feed</h1><p id="status">Loading…</p><script>
  document.cookie = "sid=cookie-secret-1; path=/";
  fetch("/api/feed?page=1&api_key=key-secret-2", { headers: { Authorization: "Bearer bearer-secret-3" } })
    .then((r) => r.json())
    .then((d) => (document.getElementById("status").textContent = "Loaded " + d.items.length + " items"))
    .catch(() => (document.getElementById("status").textContent = "Failed to load"));
</script>`;
// Passkeys (on localhost: an IP address can't be a WebAuthn RP ID). register() makes a passkey and keeps its public
// key; signIn() asks for any of the site's passkeys and checks the assertion like a server would (the challenge, the
// origin, the signature over the authenticator data and the client data's hash).
const passkeysPage = String.raw`<title>Passkeys page</title><h1>Passkeys</h1><p id="status">Signed out</p>
<script>
  const enc = new TextEncoder();
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const derToRaw = (der) => {
    const out = new Uint8Array(64);
    let i = der[1] & 0x80 ? 2 + (der[1] & 0x7f) : 2;
    for (let k = 0; k < 2; k++) {
      i++;
      const len = der[i++];
      let v = der.slice(i, i + len);
      i += len;
      while (v.length > 32 && v[0] === 0) v = v.slice(1);
      out.set(v, k * 32 + 32 - v.length);
    }
    return out;
  };
  window.keys = {};
  window.r = null;
  const run = (p) => { window.r = null; p.then((v) => (window.r = v), (e) => (window.r = e.name)); return true; };
  window.register = (name, extra = {}) => run(navigator.credentials.create({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rp: { name: "Passkeys page" },
    user: { id: enc.encode(name), name: name + "@example.com", displayName: name[0].toUpperCase() + name.slice(1) },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: Object.assign({ residentKey: "required", userVerification: "preferred" }, extra.selection || {}),
    excludeCredentials: extra.exclude ? Object.keys(keys).filter((id) => keys[id].name === name).map((id) => ({ type: "public-key", id: unb64(id) })) : [],
    timeout: 60000,
  } }).then(async (c) => {
    keys[c.id] = { name, key: await crypto.subtle.importKey("spki", c.response.getPublicKey(), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]) };
    document.getElementById("status").textContent = "Registered " + name;
    return "registered " + name;
  }));
  window.signIn = () => {
    const challenge = crypto.getRandomValues(new Uint8Array(32));
    return run(navigator.credentials.get({ publicKey: { challenge, allowCredentials: [], userVerification: "preferred", timeout: 60000 } }).then(async (c) => {
      const entry = keys[c.id];
      if (!entry) return "credential " + c.id;
      const client = JSON.parse(new TextDecoder().decode(c.response.clientDataJSON));
      if (client.type !== "webauthn.get" || client.challenge !== b64(challenge) || client.origin !== location.origin) return "bad client data";
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", c.response.clientDataJSON));
      const signed = new Uint8Array([...new Uint8Array(c.response.authenticatorData), ...hash]);
      if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, entry.key, derToRaw(new Uint8Array(c.response.signature)), signed))) return "bad signature";
      const user = new TextDecoder().decode(c.response.userHandle);
      document.getElementById("status").textContent = "Signed in as " + user;
      return "signed in as " + user;
    }));
  };
</script>`;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    // Pages to go back and forth between (tabs keep their history across a restart).
    if (/^\/hist\/\d+$/.test(path)) {
      const n = path.slice(6);
      return new Response(
        `<!doctype html><link rel="icon" href="data:,"><title>History ${n}</title><h1>History ${n}</h1>`,
        {
          headers: { "Content-Type": "text/html" },
        },
      );
    }
    // For headless tabs with logins: a first load that redirects to another site.
    if (path === "/redirect-other") return Response.redirect(`http://other.example:${url.port}/second`, 302);
    // Pages behind a sign-in (HTTP Basic): the fixture extension fills in /auth/extension, you /auth/you.
    if (path.startsWith("/auth/")) {
      const user = path === "/auth/extension" ? "fixture:from-extension" : "you:typed";
      if (req.headers.get("authorization") !== `Basic ${btoa(user)}`) {
        return new Response("<title>Denied</title>", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="E2E"', "Content-Type": "text/html" },
        });
      }
      return new Response(`<title>Signed in as ${user.split(":")[0]}</title>`, {
        headers: { "Content-Type": "text/html" },
      });
    }
    // A two-second video (VP8, 64×48) for the video's right-click menu.
    if (path === "/media/clip.webm") return new Response(clipWebm, { headers: { "Content-Type": "video/webm" } });
    if (path === "/media")
      return new Response(
        `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Media page</title><h1>Media</h1>
         <p><a id="link" href="/second">a link to the second page</a></p>
         <video id="decoy" src="/media/clip.webm" muted width="160" height="120" style="display:block"></video>
         <video id="clip" src="/media/clip.webm" muted width="320" height="240" style="display:block"></video>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    if (path === "/passkeys" || path === "/passkeys-extension")
      return new Response(`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">${passkeysPage}`, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    // A page that takes a while (the address bar's loading spinner).
    if (path === "/slow") {
      await Bun.sleep(2500);
      return new Response("<title>Slow</title><h1>Slow</h1>", { headers: { "Content-Type": "text/html" } });
    }
    if (path === "/api/feed") {
      siteSeen.push({
        url: req.url,
        authorization: req.headers.get("authorization"),
        cookie: req.headers.get("cookie"),
        dnt: req.headers.get("dnt"),
      });
      return Response.json({
        items: [
          { id: 1, title: "First post" },
          { id: 2, title: "Second post" },
        ],
        page: Number(url.searchParams.get("page")),
        sessionToken: "resp-secret-4",
      });
    }
    // A site with its own service worker, whose button does what crashed Rune on Windows: a request,
    // clearing its caches, a new worker version, and a navigation (all while the worker changes state).
    if (path === "/sw.js") {
      return new Response(
        `self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(caches.open("v").then((c) => c.put("/x", new Response("x")))); });
         self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
         self.addEventListener("fetch", (e) => { if (new URL(e.request.url).pathname.startsWith("/api/")) e.respondWith(fetch(e.request)); });`,
        { headers: { "Content-Type": "text/javascript" } },
      );
    }
    // Files to download: slow.bin takes a few seconds (progress, pause), missing.bin fails.
    if (path.startsWith("/download/")) {
      const name = path.slice("/download/".length);
      const headers = {
        "Content-Disposition": `attachment; filename="${name}"`,
        "Content-Type": "application/octet-stream",
      };
      if (name === "missing.bin") return new Response("gone", { status: 404, headers });
      if (name === "slow.bin") {
        const chunk = new Uint8Array(64 * 1024).fill(7);
        let sent = 0;
        const stream = new ReadableStream({
          async pull(controller) {
            if (sent >= 40) return controller.close();
            await Bun.sleep(250);
            controller.enqueue(chunk);
            sent++;
          },
        });
        return new Response(stream, { headers: { ...headers, "Content-Length": String(40 * chunk.length) } });
      }
      return new Response(`contents of ${name}`, { headers });
    }
    const body =
      path === "/feed"
        ? feedPage
        : path === "/act"
          ? `<title>Act page</title><h1>Act</h1><form action="/act-done"><input id="q" name="q"><button id="go">Search</button></form>
           <select id="size"><option>S</option><option>M</option></select><input type="checkbox" id="gift">
           <button id="next" onclick="document.getElementById('out').textContent = 'clicked next ' + event.isTrusted">Next</button><p id="out"></p>`
          : path === "/act-done"
            ? `<title>Searched</title><h1>Results for ${url.searchParams.get("q")}</h1>`
            : path === "/form"
              ? `<title>Form page</title><h1>Form</h1><div style="height:2400px"></div><input id="note" value=""><textarea id="long"></textarea><input id="pw" type="password">`
              : path === "/devtools"
                ? `<title>DevTools page</title><style>.box { color: rgb(1, 2, 3); padding: 4px; } #target.box { margin: 7px; }</style>
           <h1>DevTools</h1><button id="target" class="box" aria-label="Save the draft">Save</button>
           <script>
             document.cookie = "session=devtools-cookie-secret; path=/";
             localStorage.setItem("authToken", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXNlY3JldA");
             localStorage.setItem("theme", "dark");
             console.log("hello from devtools", { answer: 42 });
             console.warn("careful with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlLXNlY3JldA");
             function slowWork() { const end = performance.now() + 150; while (performance.now() < end) {} }
             document.getElementById("target").addEventListener("click", slowWork);
             setTimeout(() => { throw new Error("boom from the page"); }, 0);
           </script>`
                : path === "/keys"
                  ? `<title>Keys page</title><h1>Keys</h1><input id="box"><p>needle one</p><p>needle two</p><p>needle three</p>
           <script>
             window.got = [];
             addEventListener("keydown", (e) => {
               if ((e.ctrlKey || e.metaKey) && e.key === "k") { e.preventDefault(); got.push("k:" + e.keyCode); }
             });
           </script>`
                  : path === "/sw"
                    ? `<title>Worker page</title><h1>Worker</h1><button id="clean">Clean up</button><p id="state">registering</p>
           <script>
             navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
               .then(() => (document.getElementById("state").textContent = "ready"))
               .catch((e) => (document.getElementById("state").textContent = "failed: " + e.message));
             document.getElementById("clean").onclick = async () => {
               await fetch("/api/feed?page=2").catch(() => {});
               for (const key of await caches.keys()) await caches.delete(key);
               navigator.serviceWorker.register("/sw.js?v=" + Date.now()).catch(() => {});
               location.href = "/second";
             };
           </script>`
                    : path === "/perm"
                      ? `<title>Permissions page</title><h1>Permissions</h1>
           <script>
             window.events = [];
             const ended = (s, name) => s.getTracks().forEach((t) => t.addEventListener("ended", () => events.push("ended:" + (name || t.kind))));
             window.camera = () => { window.r = null; navigator.mediaDevices.getUserMedia({ video: true, audio: true }).then((s) => { window.cam = s; ended(s); window.r = "ok"; }, (e) => (window.r = e.name)); return true; };
             window.share = () => { window.r = null; navigator.mediaDevices.getDisplayMedia({ video: true }).then((s) => { window.shared = s; ended(s, "screen"); window.r = "ok"; }, (e) => (window.r = e.name)); return true; };
             window.desktop = () => { window.r = null; navigator.mediaDevices.getUserMedia({ video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: "screen:0:0" } } }).then(() => (window.r = "ok"), (e) => (window.r = e.name)); return true; };
             window.notify = () => { window.r = null; Notification.requestPermission().then((p) => (window.r = p)); return true; };
           </script>`
                      : path === "/second"
                        ? `<title>Second page</title><h1>Second</h1>`
                        : path === "/blocked-by-extension"
                          ? `<title>Should be blocked</title>`
                          : path === "/hydrate"
                            ? // A server-rendered page as React leaves it while hydrating: the root is marked
                              // (hydrateRoot), its elements get their fiber once hydration reaches them.
                              `<title>Hydrating page</title><div id="root"><h1 id="hydrated">Server heading</h1><p id="lead">Server text</p></div>
           <script>
             const root = document.getElementById("root");
             root["__reactContainer$e2e"] = {};
             window.hydrate = () => { for (const el of root.querySelectorAll("*")) el["__reactFiber$e2e"] = {}; return true; };
           </script>`
                            : path === "/to-local"
                              ? `<title>Leaving</title><script>location.href = "http://127.0.0.1:${url.port}/second";</script>`
                              : path === "/to-other"
                                ? `<title>Leaving</title><script>setTimeout(() => (location.href = "http://other.example:${url.port}/second"), 200);</script>`
                                : `<title>Test site</title><main><h1 id="headline">Hello from the test site</h1><p class="lead">Plain text</p>
           <button class="cta">Buy now</button> <a id="popup" href="/second" target="_blank">open popup</a></main>`;
    return new Response(`<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">${body}`, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
});

/** A two-second blue video (ffmpeg -f lavfi -i color=c=0x3366cc:s=64x48:d=2:r=5 -c:v libvpx). */
const clipWebm = Uint8Array.from(
  atob(
    "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALZEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggLD7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECfQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYgy3mrQDSWU7JyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgibCBQLqBMJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYgy3mrQDSWU7GfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVBHueBAKPCgQAAgFADAJ0BKkAAMAAARwiFhYiFhIgCAgJ1qgP4AgcI1WeZjzfSAP75Ns//rzL68y+vMv+vMv/u837eb9vN/vyAo5aBAMgA0QEAARAQABgAGFgv9AAIjAAAo5aBAZAA0QEAARAQABgAGFgv9AAIjAAAo5aBAlgA0QEAARAQABgAGFgv9AAIjAAAo5aBAyAA0QEAARAQABgAGFgv9AAIjAAAo5aBA+gA0QEAARAQABgAGFgv9AAIjAAAo5aBBLAA0QEAARAQABgAGFgv9AAIjAAAo5WBBXgAsQEAARAQFGAAYWC/0AAiMACjloEGQADRAQABEBAAGAAYWC/0AAiMAACjloEHCADRAQABEBAAGAAYWC/0AAiMAAAcU7trkbuPs4EAt4r3gQHxggGf8IED",
  ),
  (c) => c.charCodeAt(0),
);

/** A one-page PDF saying `text`. */
function minimalPdf(text: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 24 Tf 40 100 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 24 Tf 40 100 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return out;
}

/** Shortcuts' "Mod": Cmd on macOS, Ctrl elsewhere (a KeyboardEvent's property, and sendInputEvent's modifier). */
const mod = process.platform === "darwin" ? "metaKey" : "ctrlKey";
const modKey = process.platform === "darwin" ? "meta" : "control";

const results: { name: string; ok: boolean; detail?: string }[] = [];
let webTabId: string | undefined;
const pageErrors: string[] = [];
let page: Page | undefined;
const skippedShots: string[] = [];

/**
 * Screenshots are for looking at, not assertions. A window the compositor
 * doesn't paint (e.g. on another workspace) never delivers a frame, so give up
 * after a few seconds instead of failing the check.
 */
async function shot(name: string) {
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 8000));
  const result = await Promise.race([page!.screenshot(join(outDir, name)).catch(() => "timeout" as const), timeout]);
  if (result === "timeout") skippedShots.push(name);
}

async function check(name: string, fn: () => Promise<string | void>) {
  if (only && !only.split("|").some((o) => name.includes(o)) && !name.startsWith("app boots")) return;
  const started = Date.now();
  try {
    // Toasts left by earlier checks would cover this one's screenshots.
    if (page)
      await page
        .eval(
          `[...document.querySelectorAll('[data-toast] button[aria-label="Dismiss"]')].forEach((b) => b.click()), true`,
        )
        .catch(() => {});
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || undefined });
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""} (${Date.now() - started}ms)`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name, ok: false, detail });
    console.log(`  ✗ ${name} — ${detail}`);
    if (page) await shot(`failure-${results.length}.png`);
  }
}

/** Polls an async function until it returns something other than undefined. */
async function waitForValue<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs * TIMEOUT_SCALE;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(100);
  }
}

/** Makes a new tab from the sidebar's New tab button and waits for it in the sidebar; resolves with its id. */
async function newTab() {
  const ids = () =>
    page!.eval<string[]>(`[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId)`);
  const before = await ids();
  await click("[data-new-tab]");
  // If the button offers a menu (more than one way to make a tab), the plain new tab.
  const menu = await page!
    .waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "new tab menu", timeoutMs: 1_000 })
    .then(
      () => true,
      () => false,
    );
  if (menu) await click("[data-context-menu] button", "New");
  // Creating the first tab on a cold CI machine can take a while. If it never shows, say whether the server made it.
  try {
    return await page!.waitFor<string>(
      `[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId).find((id) => !${JSON.stringify(before)}.includes(id))`,
      { label: "the new tab in the sidebar", timeoutMs: 60_000 },
    );
  } catch (err) {
    const apps = await apiCall<unknown[]>("/api/apps").catch(() => null);
    throw new Error(
      `${(err as Error).message} (the server has ${apps ? `${apps.length} tabs; the sidebar ${before.length}` : "no answer"})`,
    );
  }
}

/** Authenticated request to the Rune Browser server, made from the renderer. */
const apiCall = <T>(path: string, init: { method?: string; body?: unknown } = {}) =>
  page!.eval<T>(`window.rune.serverReady().then(() => fetch(window.rune.serverUrl + ${JSON.stringify(path)}, {
    method: ${JSON.stringify(init.method ?? "GET")},
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + window.rune.token },
    ${init.body !== undefined ? `body: ${JSON.stringify(JSON.stringify(init.body))},` : ""}
  }).then(async (r) => { if (!r.ok) throw new Error(r.status + " " + (await r.text())); return r.status === 204 ? null : r.json(); }))`);

/** Picks provider, model and effort in the agent picker inside `root`. */
async function chooseAgent(root: string, provider: string, model: string, effort?: string) {
  await click(`${root} [data-agent-picker]`);
  await page!.waitFor(`!!document.querySelector("[data-agent-popover]")`, { label: "agent picker" });
  await click(`[data-agent-popover] [data-provider="${provider}"]`);
  await page!.waitFor(`!!document.querySelector('[data-agent-popover] [data-model="${model}"]')`, {
    timeoutMs: 30_000,
    label: `${model} in the list`,
  });
  await click(`[data-agent-popover] [data-model="${model}"]`);
  await page!.waitFor(`!document.querySelector("[data-agent-popover]")`);
  if (effort) {
    await click(`${root} [data-effort-picker]`);
    await page!.waitFor(`!!document.querySelector("[data-context-menu]")`);
    await page!.waitFor(`!!document.querySelector("[data-effort-menu]")`);
    await click(`[data-effort-menu] [data-menu-item="${effort}"]`);
  }
}

/** Types a prompt into the composer inside `root` and sends it. */
const sendPrompt = (root: string, prompt: string) =>
  page!.eval(`(() => {
    const t = document.querySelector(${JSON.stringify(`${root} textarea`)});
    t.value = ${JSON.stringify(prompt)};
    t.dispatchEvent(new InputEvent("input", { bubbles: true }));
    t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return true;
  })()`);

/** The agent sidebar while it shows a tab's agent. */
const agentOf = (tabId: string) => `[data-agent-for="${tabId}"]`;

/** Waits until the agent in the agent sidebar `panel` started and finished. */
async function agentDone(panel: string) {
  await page!.waitFor(`!!document.querySelector(${JSON.stringify(panel)})`, {
    label: "chat to open",
    timeoutMs: 15_000,
  });
  await page!.waitFor(
    `!!document.querySelector(${JSON.stringify(`${panel} [data-send]`)}) && !document.querySelector(${JSON.stringify(panel)}).innerText.includes("Working…")`,
    { timeoutMs: 300_000, label: "agent to finish" },
  );
  return page!.eval<string>(`document.querySelector(${JSON.stringify(panel)}).innerText`);
}

/** Runs code in the webview inside `root` (a web tab). */
const inView = <T>(root: string, code: string, gesture = false) =>
  page!.eval<T>(
    `document.querySelector(${JSON.stringify(`${root} webview`)}).executeJavaScript(${JSON.stringify(code)}, ${gesture})`,
  );

const click = (selector: string, text?: string) =>
  page!.eval(`(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = ${text ? `els.find((e) => e.textContent.includes(${JSON.stringify(text)}))` : "els[0]"};
    if (!el) throw new Error(${JSON.stringify(`not found: ${selector} ${text ?? ""}`)});
    el.click();
    return true;
  })()`);

/** Closes the open menu with Escape. */
const closeMenu = async () => {
  await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
  await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "menu closed" });
};

/**
 * Right-clicks the tab area's empty space (below New tab in the sidebar, the free room after New tab in the tab
 * bar) and waits for its menu.
 */
const openTabAreaMenu = async (attempt = 1): Promise<void> => {
  const on = await page!.eval<string>(`(() => {
    let x, y;
    if (document.querySelector("nav[data-sidebar]")) {
      const n = document.querySelector("nav [data-new-tab]").getBoundingClientRect();
      const f = document.querySelector("[data-sidebar-footer]").getBoundingClientRect();
      x = Math.round(n.left + n.width / 2);
      y = Math.round((n.bottom + f.top) / 2);
    } else {
      const s = document.querySelector("[data-tab-strip-spacer]").getBoundingClientRect();
      x = Math.round(s.left + s.width / 2);
      y = Math.round(s.top + s.height / 2);
    }
    const el = document.elementFromPoint(x, y);
    el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    return el.tagName.toLowerCase() + (el.dataset.tabStripSpacer !== undefined ? "[data-tab-strip-spacer]" : "");
  })()`);
  // Menus close on resize and blur, which can still arrive from a change of the window's size: open it again then.
  const opened = await page!
    .waitFor(`!!document.querySelector('[data-context-menu] [data-menu-item="tab-layout"]')`, {
      label: `the tab area's menu (right-clicked ${on})`,
      timeoutMs: attempt < 3 ? 3000 : undefined,
    })
    .then(
      () => true,
      (err) => {
        if (attempt >= 3) throw err;
        return false;
      },
    );
  if (!opened) return openTabAreaMenu(attempt + 1);
};

/** The address bar's buttons (in `root`) that aren't all the same size, or don't fit its row with room to spare. */
const unevenAddressButtons = (root: string) =>
  page!.eval<{ shown: number; uneven: string[] }>(`(() => {
    const row = document.querySelector(${JSON.stringify(`${root} [data-address-bar]`)}).firstElementChild.getBoundingClientRect();
    const buttons = [...document.querySelectorAll(${JSON.stringify(`${root} [data-address-bar] button`)})].filter(
      (b) => !b.closest("[data-suggestions]") && b.getBoundingClientRect().width > 0,
    );
    const uneven = [];
    for (const b of buttons) {
      const r = b.getBoundingClientRect();
      const name = Object.keys(b.dataset)[0] ?? b.title;
      // Badges (zoom, the agent's response changes, a site using the camera) are as wide as their text.
      const badge = b.textContent.trim().length > 0;
      if (r.height !== 24 || (badge ? r.width < 24 : r.width !== 24) || r.top < row.top + 2 || r.bottom > row.bottom - 2)
        uneven.push(\`\${name} \${r.width}×\${r.height} at \${Math.round(r.top - row.top)}/\${Math.round(row.height)}\`);
    }
    return { shown: buttons.length, uneven };
  })()`);

/** Where the sidebar shows a tab's navigation, address and tools (when it's the tab on screen). */
const chromeFor = (tabSelector: string) => tabSelector.replace(/^\[data-web-tab=/, "[data-tab-chrome=");
/** Picks an item of the top row's ⋯ menu (the browser's pages, the tab's tools). */
const fromMenu = async (chrome: string, id: string) => {
  await click(`${chrome} [data-more-menu]`.trim());
  await page!.waitFor(`!!document.querySelector('[data-context-menu] [data-menu-item="${id}"]:not(:disabled)')`, {
    label: `the ⋯ menu's ${id}`,
  });
  await click(`[data-context-menu] [data-menu-item="${id}"]`);
};
/** An address as the sidebar shows it while it isn't being edited: without its scheme or a lone trailing slash. */
const displayHost = (url: string) => url.replace(/^https?:\/\//i, "").replace(/^([^/?#]+)\/$/, "$1");

/**
 * Opens Settings at a category of its sidebar, one of the pages in it (History, Schedules, Mods, Activity), or a
 * part of a category's page (General's Search engine…: its category is opened, and the part is on its page).
 */
const openSettingsAt = async (section: string) => {
  await fromMenu("", "settings");
  const nav = `[data-settings-nav="${section}"], [data-settings-parts~="${section}"]`;
  await page!.waitFor(`!!document.querySelector(${JSON.stringify(nav)})`, { label: "settings sidebar" });
  await click(nav);
  await page!.waitFor(
    `document.querySelector("[data-settings-shell]")?.dataset.settingsShell === "${section}" || !!document.querySelector('[data-settings] [data-settings-part="${section}"]')`,
    { label: `settings: ${section}` },
  );
};
/** The workspace shown (its icon is the selected one at the bottom of the sidebar). */
const currentWorkspaceName = `document.querySelector("[data-workspace-bar]")?.dataset.currentWorkspace`;

/** Sets an input's value the way typing does. */
const type = (selector: string, value: string) =>
  page!.eval(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return true;
  })()`);
/** Runs a command from the command bar (Ctrl+K): typed, then the first match with this id. */
const runCommand = async (text: string, id: string) => {
  await page!.eval(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ${mod}: true, bubbles: true })), true`,
  );
  await page!.waitFor(`!!document.querySelector("[data-command-bar] input")`, { label: "command bar" });
  await type("[data-command-bar] input", text);
  await page!.waitFor(
    `document.querySelector("[data-command-bar] [data-index='0']")?.dataset.command === ${JSON.stringify(id)}`,
    { label: `"${text}" → ${id}` },
  );
  await page!.eval(
    `document.querySelector("[data-command-bar] input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), true`,
  );
};
/** Closes the address bar if a new tab left it open (it floats over the top bars, which then don't drag the window). */
const closeAddress = async () => {
  if (!(await page!.eval<boolean>(`!!document.querySelector("[data-address-open]")`))) return;
  await page!.eval(
    `document.querySelector("[data-address]")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
  );
  await page!.waitFor(`!document.querySelector("[data-address-open]")`, { label: "address closed" });
};
/** Starts picking an element for the tab's agent: the crosshair is in its composer, so the agent sidebar opens first. */
const startPicking = async (tabId: string) => {
  if (!(await page!.eval<boolean>(`!!document.querySelector('[data-agent-for="${tabId}"]')`)))
    await click(`[data-tab-chrome="${tabId}"] [data-agent-show]`);
  await page!.waitFor(`!!document.querySelector('[data-agent-for="${tabId}"] [data-pick-element]')`, {
    label: "picker button",
  });
  await click(`[data-agent-for="${tabId}"] [data-pick-element]`);
};

try {
  console.log("Launching Rune Browser…");
  page = await Page.connect(port);
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  page.acceptDialogs();
  page.on("Runtime.exceptionThrown", (e) =>
    pageErrors.push(e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text),
  );
  page.on("Runtime.consoleAPICalled", (e) => {
    if (e.type === "error")
      pageErrors.push(e.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(" "));
  });
  await page.attachChildren();
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  // The window is offscreen and, on CI, never focused: without this, menus that close on blur close at once.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // Let the new size land (and its resize event, which closes menus) before the first check clicks anything.
  await page.waitFor(`innerWidth === 1400 && innerHeight === 900`, { label: "window size" });
  await page.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

  await check("app boots and shows the sidebar", async () => {
    await page!.waitFor(`!!document.querySelector("[data-sidebar-footer] [data-more-menu]")`, { timeoutMs: 20_000 });
  });

  await check("providers are detected", async () => {
    const providers = await waitForValue(async () => {
      const list = await apiCall<{ id: string; state: string; models: unknown[] }[]>("/api/providers");
      return list.every((p) => p.state !== "checking") ? list : undefined;
    }, 60_000);
    const claude = providers.find((p) => p.id === "claude");
    // CI has no agent logins: there, detecting them (installed or not) is enough.
    if (!process.env.CI && (claude?.state !== "ready" || !claude.models.length))
      throw new Error(`Claude isn't ready: ${JSON.stringify(claude)}`);
    return providers.map((p) => `${p.id} ${p.state} (${p.models.length})`).join(", ");
  });

  // A tab the next checks share (its agent, chats, schedules).
  let firstTabId = "";

  await check("a new tab, and the agent picker in its agent sidebar", async () => {
    firstTabId = await newTab();
    // On a page, like the tabs people use (a blank tab keeps its address bar open over the top bars).
    await page!.eval(`(() => {
      const input = document.querySelector('[data-tab-chrome="${firstTabId}"] [data-address]');
      input.value = "${site.url.origin}/";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    await page!.waitFor(
      `document.querySelector('nav li[data-app-id="${firstTabId}"]')?.innerText.includes("Test site")`,
      {
        timeoutMs: 20_000,
        label: "the first tab on a page",
      },
    );
    // The agent sidebar is closed on a new tab until it's opened.
    await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
    await page!.waitFor(`!!document.querySelector('${agentOf(firstTabId)} textarea')`, { label: "agent sidebar" });
    await click(`${agentOf(firstTabId)} [data-agent-picker]`);
    await page!.waitFor(`!!document.querySelector("[data-agent-popover]")`, { label: "picker popover" });
    const rail = await page!.eval<number>(`document.querySelectorAll("[data-agent-popover] [data-provider]").length`);
    const countModels = `document.querySelectorAll("[data-agent-popover] [data-model]").length`;
    // Without logins (CI) there are no models to list.
    const models = process.env.CI
      ? await page!.eval<number>(countModels)
      : await page!.waitFor<number>(countModels, { label: "models" });
    await shot("agent-picker.png");
    await page!.eval(
      `document.querySelector("[data-agent-popover]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
    );
    await page!.waitFor(`!document.querySelector("[data-agent-popover]")`, { label: "Escape to close" });
    return `${rail} providers, ${models} Claude models`;
  });

  await check("snapshots: a site's change with its diff, undone, and everything put back to a moment", async () => {
    await apiCall("/api/sites/snapshots.example", {
      method: "PUT",
      body: { css: "body {\n  color: rebeccapurple;\n}", js: "" },
    });
    await openSettingsAt("snapshots");
    const pageSel = "[data-history-page]";
    const entry = `[...document.querySelectorAll('${pageSel} [data-snapshot]')].find((e) => e.innerText.includes("snapshots.example"))`;
    await page!.waitFor(`!!${entry}`, { label: "the site's snapshot" });
    await page!.eval(`${entry}.querySelector("button").click(), true`);
    const line = `[...document.querySelectorAll('${pageSel} [data-history-file="snapshots.example/style.css"] div')].some((d) => d.textContent.includes("rebeccapurple"))`;
    await page!.waitFor(line, { label: "diff of the site's CSS" });
    // An entry opened on the page offers putting everything back to that moment.
    await page!.waitFor(`!!document.querySelector("${pageSel} [data-restore-all]")`, { label: "restore everything" });
    await shot("history-page.png");
    await click(`${pageSel} [data-undo]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
    await click("[data-confirm-dialog] [data-confirm]");
    await waitForValue(async () =>
      (await apiCall<unknown>("/api/sites/snapshots.example")) === null ? true : undefined,
    );
    await page!.waitFor(
      `[...document.querySelectorAll('${pageSel} [data-snapshot]')].some((e) => e.innerText.includes("Undid:"))`,
      { label: "undo in the timeline" },
    );
    const entries = await page!.eval<number>(`document.querySelectorAll("${pageSel} [data-snapshot]").length`);
    await click(`nav li[data-app-id="${firstTabId}"]`);
    return `${entries} snapshots on the page`;
  });

  await check("scheduled tasks: a prompt with a schedule picked in words, paused, edited, deleted", async () => {
    const choose = (selector: string, value: string) =>
      page!.eval(`(() => {
        const select = document.querySelector(${JSON.stringify(selector)});
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
    const summary = `(document.querySelector("[data-schedule-summary]")?.innerText ?? "")`;
    await openSettingsAt("schedules");
    await page!.waitFor(`!!document.querySelector("[data-schedules]")`, { label: "schedules page" });
    await click("[data-new-schedule]");
    await page!.waitFor(`!!document.querySelector("[data-schedule-editor]")`, { label: "editor" });
    // Only prompts: no other kinds of task.
    if (await page!.eval<boolean>(`!!document.querySelector("[data-schedule-task], [data-schedule-command]")`))
      throw new Error("the editor still offers other kinds of task");
    await type("[data-schedule-prompt]", "Summarize what's new on the front page");
    await choose("[data-schedule-when]", "weekdays");
    await page!.eval(`(() => {
      const input = document.querySelector("[data-schedule-time]");
      input.value = "09:30";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(`${summary}.startsWith("Every weekday at 9:30 · next ")`, { label: "read back in words" });
    await choose("[data-schedule-when]", "week");
    await click('[data-schedule-day="3"]');
    await click('[data-schedule-day="5"]');
    await page!.waitFor(`${summary}.startsWith("Every Monday, Wednesday and Friday at 9:30")`, {
      label: "days of the week",
    });
    await choose("[data-schedule-target]", "new");
    await page!.waitFor(`!!document.querySelector("[data-schedule-url]")`, { label: "url field" });
    await type("[data-schedule-url]", "https://example.com");
    await page!.waitFor(`(document.querySelector("[data-schedule-agent]")?.innerText ?? "").includes("default")`, {
      label: "the default model",
    });
    await shot("schedule-editor.png");
    await click("[data-save-schedule]");
    const row = "[data-schedules] [data-schedule]";
    await page!.waitFor(
      `!document.querySelector("[data-schedule-editor]") && /Every Monday, Wednesday and Friday at 9:30 · a new tab at example\\.com/.test(document.querySelector('${row} [data-schedule-meta]')?.innerText ?? "")`,
      { label: "task listed in words" },
    );
    await page!.waitFor(`(document.querySelector('${row}')?.innerText ?? "").includes("Next in")`, {
      label: "next run shown",
    });
    await click(`${row} [data-pause-schedule]`);
    await page!.waitFor(`document.querySelector('${row}')?.dataset.paused === "yes"`, { label: "paused" });
    await shot("schedules.png");
    // Edited: the picker reads the schedule back as it was.
    await click(`${row} [data-edit-schedule]`);
    await page!.waitFor(
      `document.querySelector("[data-schedule-when]")?.value === "week" && ${summary}.startsWith("Every Monday, Wednesday and Friday at 9:30")`,
      { label: "editor with the schedule" },
    );
    await choose("[data-schedule-when]", "hours");
    await choose("[data-schedule-hours]", "6");
    await click("[data-save-schedule]");
    await page!.waitFor(
      `(document.querySelector('${row} [data-schedule-meta]')?.innerText ?? "").startsWith("Every 6 hours")`,
      {
        label: "edited",
      },
    );
    await click(`${row} [data-delete-schedule]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
    await click("[data-confirm-dialog] [data-confirm]");
    await page!.waitFor(`!document.querySelector('${row}')`, { label: "deleted" });
    await click(`nav li[data-app-id="${firstTabId}"]`);
  });

  await check("/schedule turns a chat with one request and one reply into a scheduled task", async () => {
    const panel = `[data-agent-for="${firstTabId}"]`;
    await page!.waitFor(`!!document.querySelector('${panel} textarea')`, { label: "agent sidebar" });
    const before = new Set((await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`)).map((c) => c.id));
    const typeInComposer = (text: string, key?: string) =>
      page!.eval(`(() => {
        const t = document.querySelector(${JSON.stringify(`${panel} textarea`)});
        t.value = ${JSON.stringify(text)};
        t.dispatchEvent(new InputEvent("input", { bubbles: true }));
        ${key ? `t.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }));` : ""}
        return true;
      })()`);
    // An empty chat can't be scheduled.
    await typeInComposer("/sch");
    await page!.waitFor(
      `(document.querySelector('${panel} [data-slash-command="schedule"]')?.getAttribute("aria-disabled")) === "true"`,
      { label: "/schedule offered, unavailable" },
    );
    await typeInComposer("");
    // A chat with one request and one reply, as an earlier chat, opened from the list.
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(profile, "data", "rune.sqlite"));
    db.run("PRAGMA busy_timeout = 5000");
    const at = new Date().toISOString();
    const chatId = Number(
      db
        .query("INSERT INTO chats (app_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id")
        .get(firstTabId, "Front page", at, at)!["id" as never],
    );
    const request = "Check the front page of example.com and tell me what's new";
    for (const [role, content] of [
      ["user", request],
      ["assistant", "Nothing new since yesterday."],
    ] as const)
      db.run("INSERT INTO messages (app_id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)", [
        firstTabId,
        chatId,
        role,
        content,
        at,
      ]);
    db.close();
    await click(`${panel} [data-chat-history-button]`);
    await page!.waitFor(`!!document.querySelector('[data-chat="${chatId}"] [data-open-chat]')`, { label: "the chat" });
    await click(`[data-chat="${chatId}"] [data-open-chat]`);
    await page!.waitFor(
      `(document.querySelector('${panel}')?.innerText ?? "").includes("Nothing new since yesterday")`,
      {
        label: "the chat's reply",
      },
    );
    await typeInComposer("/sch");
    await page!.waitFor(
      `document.querySelector('${panel} [data-slash-command="schedule"]')?.getAttribute("aria-disabled") === "false"`,
      { label: "/schedule available" },
    );
    await shot("slash-schedule.png");
    await typeInComposer("/schedule", "Enter");
    // The editor, with the request as the prompt, this tab, and the chat's model.
    await page!.waitFor(
      `document.querySelector("[data-schedule-prompt]")?.value === ${JSON.stringify(request)} && document.querySelector("[data-schedule-target]")?.value === ${JSON.stringify(firstTabId)} && !!document.querySelector("[data-schedule-default-agent]")`,
      { label: "editor prefilled from the chat" },
    );
    await click("[data-save-schedule]");
    const row = "[data-schedules] [data-schedule]";
    await page!.waitFor(
      `!document.querySelector("[data-schedule-editor]") && (document.querySelector('${row} [data-schedule-meta]')?.innerText ?? "").startsWith("Every day at 9:00")`,
      { label: "task listed" },
    );
    const [task] =
      await apiCall<{ id: string; prompt: string; target: { tabId: string }; agent: unknown }[]>("/api/schedules");
    if (task?.prompt !== request || task.target.tabId !== firstTabId || !task.agent)
      throw new Error(`unexpected task: ${JSON.stringify(task)}`);
    await apiCall(`/api/schedules/${task.id}`, { method: "DELETE" });
    await click(`nav li[data-app-id="${firstTabId}"]`);
    await click(`${panel} [data-new-chat]`);
    await page!.waitFor(
      `!(document.querySelector('${panel}')?.innerText ?? "").includes("Nothing new since yesterday")`,
      {
        label: "a new chat",
      },
    );
    for (const chat of await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`))
      if (!before.has(chat.id)) await apiCall(`/api/apps/${firstTabId}/chats/${chat.id}`, { method: "DELETE" });
    return "prefilled from the chat";
  });

  await check("activity: the audit log shows what happened", async () => {
    await openSettingsAt("activity");
    await page!.waitFor(
      `!!document.querySelector('[data-activity] [data-audit-action="schedule.create"]') && !!document.querySelector('[data-activity] [data-audit-action="history.undo"]')`,
      { label: "schedule and snapshot entries" },
    );
    const count = await page!.eval<number>(`document.querySelectorAll("[data-activity] [data-audit-action]").length`);
    await shot("activity.png");
    await click(`nav li[data-app-id="${firstTabId}"]`);
    return `${count} entries`;
  });

  await check("agent panel collapses and comes back", async () => {
    await click(`${agentOf(firstTabId)} [data-agent-hide]`);
    await page!.waitFor(
      `!document.querySelector('${agentOf(firstTabId)}') && !!document.querySelector('[data-tab-chrome="${firstTabId}"] [data-agent-show]')`,
      {
        label: "agent panel hidden",
      },
    );
    await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
    await page!.waitFor(`!!document.querySelector('${agentOf(firstTabId)}')`, { label: "agent panel shown" });
  });

  await check("sidebar context menu: rename, duplicate, close", async () => {
    const appNames = () =>
      page!.eval<string[]>(`[...document.querySelectorAll("nav li")].map((li) => li.innerText.split("\\n")[0].trim())`);
    const openMenu = (index: number) =>
      page!.eval(`(() => {
        const li = document.querySelectorAll("nav li")[${index}];
        const r = li.getBoundingClientRect();
        li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 }));
        return true;
      })()`);
    const choose = async (label: string) => {
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "menu to open" });
      await click("[data-context-menu] button", label);
      await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "menu to close" });
    };

    const before = await appNames();
    if (!before.length) throw new Error("no tabs in the sidebar");

    await openMenu(0);
    await choose("Rename");
    await page!.eval(`(() => {
      const input = document.querySelector("nav li input");
      input.value = "E2E renamed";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(`[...document.querySelectorAll("nav li")].some((li) => li.innerText.includes("E2E renamed"))`, {
      label: "rename",
    });

    await openMenu(0);
    await choose("Duplicate");
    await page!.waitFor(
      `[...document.querySelectorAll("nav li")].some((li) => li.innerText.includes("E2E renamed copy"))`,
      {
        label: "duplicate",
      },
    );

    const copyIndex = (await appNames()).indexOf("E2E renamed copy");
    await openMenu(copyIndex);
    await choose("Close tab");
    await page!.waitFor(
      `![...document.querySelectorAll("nav li")].some((li) => li.innerText.includes("E2E renamed copy"))`,
      {
        label: "close",
      },
    );

    // Escape closes without doing anything.
    await openMenu(0);
    await page!.waitFor(`!!document.querySelector("[data-context-menu]")`);
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "Escape to close the menu" });

    const after = await appNames();
    if (after.length !== before.length) throw new Error(`expected ${before.length} tabs, got ${after.join(", ")}`);
  });

  await check("no title bar: window buttons in the sidebar's top row, which drags the window", async () => {
    await closeAddress();
    const r = await page!.eval<{
      controls: { left: number; top: number; width: number } | null;
      inRow: boolean;
      overlapping: number;
      navRight: number;
    }>(`(() => {
      const el = document.querySelector("[data-window-controls]");
      const c = el?.getBoundingClientRect();
      const nav = document.querySelector("nav").getBoundingClientRect();
      // Another drag region over the buttons would make them unclickable (Windows works out drag areas in document order).
      const overlapping = [...document.querySelectorAll("[data-titlebar]")].filter((b) => !b.contains(el) && (() => {
        const r = b.getBoundingClientRect();
        return c && r.left < c.right && r.right > c.left && r.top < c.bottom && r.bottom > c.top;
      })()).length;
      return { controls: c ? { left: Math.round(c.left), top: Math.round(c.top), width: Math.round(c.width) } : null, inRow: !!el?.closest("[data-nav-row]"), overlapping, navRight: Math.round(nav.right) };
    })()`);
    // macOS keeps its own traffic lights (top left), so Rune Browser draws none there.
    const mac = process.platform === "darwin";
    if (
      mac
        ? r.controls
        : !r.controls || !r.inRow || r.controls.top > 12 || r.controls.left + r.controls.width > r.navRight
    )
      throw new Error(`controls: ${JSON.stringify(r)}`);
    if (r.overlapping) throw new Error(`${r.overlapping} drag regions cover the window buttons`);
    const drag = await page!.eval<string>(
      `getComputedStyle(document.querySelector("[data-nav-row]")).webkitAppRegion || getComputedStyle(document.querySelector("[data-nav-row]")).getPropertyValue("-webkit-app-region")`,
    );
    if (drag !== "drag") throw new Error(`the sidebar's top row isn't a drag region: ${drag}`);
    return mac ? "macOS's own traffic lights" : `${r.controls!.width}px of buttons in the sidebar's top row`;
  });

  await check(
    "sidebar: hides completely (shown over the page from the left edge), resizes, remembers both",
    async () => {
      const navWidth = () => page!.eval<number>(`document.querySelector("nav").getBoundingClientRect().width`);
      const navRight = () => page!.eval<number>(`document.querySelector("nav").getBoundingClientRect().right`);
      await click("[data-sidebar-toggle]");
      await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, { label: "hidden" });
      // No icon rail: it's off screen, and the page has the window.
      await page!.waitFor(`document.querySelector("nav").getBoundingClientRect().right <= 0`, { label: "off screen" });
      if (!(await page!.eval<boolean>(`JSON.parse(localStorage.getItem("rune.sidebar")).hidden === true`)))
        throw new Error("hiding it isn't remembered");
      await shot("sidebar-hidden.png");
      // The pointer at the window's left edge brings it in over the page; leaving it sends it away.
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 300 });
      await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "peek"`, { label: "peeking" });
      await page!.waitFor(`document.querySelector("nav").getBoundingClientRect().left >= 0`, { label: "on screen" });
      await shot("sidebar-peek.png");
      const peekRight = await navRight();
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(peekRight) + 300, y: 300 });
      await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, { label: "away again" });
      // Ctrl+L still pops the address out over the page, without bringing the sidebar in.
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", ${mod}: true, bubbles: true })), true`,
      );
      await page!.waitFor(
        `!!document.querySelector("[data-address-open]") && document.activeElement?.matches("[data-address]")`,
        { label: "the address focused while the sidebar is hidden" },
      );
      if ((await page!.eval<string>(`document.querySelector("nav").dataset.sidebar`)) !== "hidden")
        throw new Error("Ctrl+L brought the sidebar in");
      await page!.eval(
        `document.querySelector("[data-address]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
      );
      await page!.waitFor(`!document.querySelector("[data-address-open]")`, { label: "address closed" });
      // Ctrl+Shift+B brings it back.
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "B", ${mod}: true, shiftKey: true, bubbles: true })), true`,
      );
      await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "shown"`, {
        label: "shown by the shortcut",
      });
      const before = await navWidth();
      // Drag the edge 100px to the right.
      await page!.eval(`(() => {
      const handle = document.querySelector("[data-sidebar-resizer]");
      const r = handle.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + 200;
      handle.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x + 100, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: x + 100, clientY: y }));
      return true;
    })()`);
      const after = await navWidth();
      if (Math.abs(after - before - 100) > 2) throw new Error(`width ${before} → ${after}`);
      const saved = await page!.eval<{ width: number; hidden: boolean }>(
        `JSON.parse(localStorage.getItem("rune.sidebar"))`,
      );
      if (saved.width !== Math.round(after) || saved.hidden) throw new Error(`saved ${JSON.stringify(saved)}`);
      await shot("sidebar-wide.png");
      // Back to the default width.
      await page!.eval(
        `document.querySelector("[data-sidebar-resizer]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`,
      );
      return `hidden, peeked at ${Math.round(peekRight)}px, ${Math.round(before)} → ${Math.round(after)}px`;
    },
  );

  await check("sidebar floating: its menus open over it, and the left edge always brings it back", async () => {
    const state = () => page!.eval<string>(`document.querySelector("nav").dataset.sidebar`);
    /** What's on top at the middle of the menu: the menu itself, not the sidebar. */
    const menuOnTop = () =>
      page!.eval<boolean>(`(() => {
        const menu = document.querySelector("[data-context-menu]");
        if (!menu) return false;
        const r = menu.getBoundingClientRect();
        return !!document.elementFromPoint(r.left + Math.min(r.width / 2, 60), r.top + r.height / 2)?.closest("[data-context-menu]");
      })()`);
    const escape = async () => {
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "menu closed" });
    };
    await click("[data-sidebar-toggle]");
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, { label: "hidden" });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 300 });
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "peek"`, { label: "peeking" });
    await page!.waitFor(`document.querySelector("nav").getBoundingClientRect().left >= 0`, { label: "on screen" });
    // The ⋯ menu, a tab's menu and the New tab menu, each over the floating sidebar.
    const opened: string[] = [];
    for (const [name, open] of [
      ["⋯", `document.querySelector("nav [data-more-menu]").click()`],
      [
        "tab",
        `(() => { const r = document.querySelector("nav li[data-app-id]").getBoundingClientRect(); document.querySelector("nav li[data-app-id]").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10 })); })()`,
      ],
      ["new tab", `document.querySelector("nav [data-new-tab]").click()`],
    ] as const) {
      await page!.eval(`${open}, true`);
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: `${name} menu` });
      if (!(await menuOnTop())) {
        await shot("sidebar-menu-under.png");
        throw new Error(`the ${name} menu opened under the floating sidebar`);
      }
      if ((await state()) !== "peek") throw new Error(`the sidebar went away with its ${name} menu open`);
      if (name === "⋯") await shot("sidebar-floating-menu.png");
      await escape();
      opened.push(name);
    }
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 300 });
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, { label: "away again" });
    // Back at the edge without entering it (it was there while the sidebar went): moving in it brings it in.
    await page!.eval(
      `document.querySelector("[data-sidebar-edge]").dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 4, clientY: 300 })), true`,
    );
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "peek"`, {
      label: "peek on moving in the edge",
    });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 300 });
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, { label: "away once more" });
    // Leaving the page through the window's left edge (into the resize border Linux and Windows keep there).
    await page!.eval(
      `document.querySelector("[data-content]").dispatchEvent(new MouseEvent("mouseout", { bubbles: true, clientX: 2, clientY: 300, relatedTarget: null })), true`,
    );
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "peek"`, {
      label: "peek on leaving through the left edge",
    });
    // Coming back into the page lets it go.
    await page!.eval(
      `document.querySelector("[data-content]").dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 900, clientY: 300 })), true`,
    );
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "hidden"`, {
      label: "away after coming back",
    });
    // The keyboard always brings it back.
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "B", ${mod}: true, shiftKey: true, bubbles: true })), true`,
    );
    await page!.waitFor(`document.querySelector("nav").dataset.sidebar === "shown"`, {
      label: "shown by the shortcut",
    });
    return `menus over it: ${opened.join(", ")}`;
  });

  await check(
    "horizontal tabs: switched to from the tab area's menu without a reload, new tab, hover card, back from the bar's menu",
    async () => {
      await closeAddress();
      const count = await page!.eval<number>(`document.querySelectorAll("nav li[data-app-id]").length`);
      // The pages stay where they are in the DOM: a webview that moves reloads.
      await page!.eval(
        `document.querySelectorAll("[data-tab-layer]").forEach((l) => (l.__kept = l.parentElement)), true`,
      );
      // A tab's menu is only for that tab: the layout isn't in it.
      await page!.eval(
        `(() => { const li = document.querySelector("nav li[data-app-id]"); const r = li.getBoundingClientRect(); li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10 })); })(), true`,
      );
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "the tab's menu" });
      if (await page!.eval<boolean>(`!!document.querySelector('[data-context-menu] [data-menu-item="tab-layout"]')`))
        throw new Error("the layout is in a tab's menu");
      await closeMenu();
      // The pointer resting on a tab in the sidebar shows the same card as horizontal tabs, beside the sidebar.
      const row = await page!.eval<{ x: number; y: number; title: boolean }>(`(() => {
        const li = document.querySelector("nav li[data-app-id]");
        const r = li.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), title: li.hasAttribute("title") };
      })()`);
      if (row.title) throw new Error("a tab in the sidebar has a tooltip of its own");
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: row.x, y: row.y });
      const beside = await page!.waitFor<{ card: number; nav: number }>(
        `(() => {
          const card = document.querySelector('[data-tab-card][data-tab-card-placement="beside"]');
          return card && { card: card.getBoundingClientRect().left, nav: document.querySelector("nav[data-sidebar]").getBoundingClientRect().right };
        })()`,
        { label: "the hover card beside the sidebar" },
      );
      if (beside.card < beside.nav) throw new Error(`the card covers the sidebar: ${JSON.stringify(beside)}`);
      await shot("sidebar-tab-card.png");
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 });
      await page!.waitFor(`!document.querySelector("[data-tab-card]")`, { label: "the sidebar's card gone" });
      // The empty space in the sidebar has the tab area's menu: new tab, the layout.
      await openTabAreaMenu();
      await page!.waitFor(
        `["new-tab", "tab-layout"].every((id) => document.querySelector(\`[data-context-menu] [data-menu-item="\${id}"]\`))`,
        { label: "the tab area's menu in the sidebar" },
      );
      await shot("sidebar-tab-area-menu.png");
      await click('[data-context-menu] [data-menu-item="tab-layout"]');
      await page!.waitFor(
        `!!document.querySelector("[data-tab-strip]") && !document.querySelector("nav[data-sidebar]")`,
        {
          label: "the tab bar instead of the sidebar",
        },
      );
      const tabs = await page!.eval<number>(`document.querySelectorAll("[data-tab-strip] [data-app-id]").length`);
      if (tabs !== count) throw new Error(`${tabs} tabs in the bar, ${count} in the sidebar`);
      if (
        !(await page!.eval<boolean>(
          `[...document.querySelectorAll("[data-tab-layer]")].every((l) => l.__kept && l.__kept === l.parentElement)`,
        ))
      )
        throw new Error("switching the layout re-created the pages");
      const saved = await waitForValue(async () => {
        const s = await apiCall<{ tabs: { layout: string } }>("/api/settings");
        return s.tabs.layout === "horizontal" ? s : undefined;
      });
      // One bar: the navigation, the address and the tabs right after it, on one line; the page under it.
      const layout = await page!.eval<{ bar: number; content: number; oneLine: boolean; tabsAfter: boolean }>(`(() => {
        const bar = document.querySelector("[data-horizontal-tabs]").getBoundingClientRect();
        const address = document.querySelector("[data-horizontal-tabs] [data-address-bar]").getBoundingClientRect();
        const tab = document.querySelector("[data-tab-strip] [data-app-id]").getBoundingClientRect();
        return {
          bar: bar.bottom,
          content: document.querySelector("[data-content]").getBoundingClientRect().top,
          oneLine: Math.abs((address.top + address.bottom) / 2 - (tab.top + tab.bottom) / 2) < 4 && bar.height < 60,
          tabsAfter: tab.left >= address.right,
        };
      })()`);
      if (!layout.oneLine || !layout.tabsAfter || layout.content < layout.bar)
        throw new Error(`bar and page: ${JSON.stringify(layout)}`);
      await shot("horizontal-tabs.png");
      // New tab: a web tab, at once, on screen.
      await click("[data-tab-strip] [data-new-tab]");
      await page!.waitFor(`document.querySelectorAll("[data-tab-strip] [data-app-id]").length === ${count + 1}`, {
        label: "the new tab in the bar",
      });
      const added = await page!.waitFor<string>(
        `document.querySelector('[data-tab-strip] [data-app-id][aria-current="page"]')?.dataset.appId`,
        { label: "the new tab on screen" },
      );
      await page!.eval(
        `document.querySelector("[data-address]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
      );
      // The pointer resting on a tab shows its card.
      const r = await page!.eval<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('[data-tab-strip] [data-app-id]').getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y });
      await page!.waitFor(`!!document.querySelector("[data-tab-card]")`, { label: "hover card" });
      await shot("horizontal-tabs-card.png");
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: 500 });
      await page!.waitFor(`!document.querySelector("[data-tab-card]")`, { label: "hover card gone" });
      await click(`[data-tab-strip] [data-app-id="${added}"] [data-close-tab]`);
      await page!.waitFor(`document.querySelectorAll("[data-tab-strip] [data-app-id]").length === ${count}`, {
        label: "the new tab closed",
      });
      // Back to vertical tabs from the bar's own menu.
      await page!.eval(`(() => {
        const list = document.querySelector("[data-tab-list]");
        const r = list.getBoundingClientRect();
        list.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.right - 1, clientY: r.top + r.height / 2 }));
      })(), true`);
      await page!.waitFor(`!!document.querySelector('[data-context-menu] [data-menu-item="tab-layout"]')`, {
        label: "the layout in the bar's menu",
      });
      await click('[data-context-menu] [data-menu-item="tab-layout"]');
      await page!.waitFor(
        `!!document.querySelector("nav[data-sidebar]") && !document.querySelector("[data-tab-strip]")`,
        {
          label: "the sidebar back",
        },
      );
      if (
        !(await page!.eval<boolean>(
          `[...document.querySelectorAll("[data-tab-layer]")].every((l) => l.__kept && l.__kept === l.parentElement)`,
        ))
      )
        throw new Error("switching back re-created the pages");
      await waitForValue(async () => {
        const s = await apiCall<{ tabs: { layout: string } }>("/api/settings");
        return s.tabs.layout === "vertical" ? s : undefined;
      });
      return `${count} tabs in the bar (${saved.tabs.layout}), and back`;
    },
  );

  await check(
    "many tabs: pinned tabs past the bar's room behind a button, arrows to tabs out of view, only the sidebar's tab list scrolls, even address bar buttons",
    async () => {
      const make = (i: number) =>
        apiCall<{ id: string }>("/api/apps", {
          method: "POST",
          body: { url: `${site.url.origin}/?tab=${i}` },
        });
      const pinned: string[] = [];
      const plain: string[] = [];
      for (let i = 0; i < 14; i++) pinned.push((await make(i)).id);
      for (const id of pinned) await apiCall(`/api/apps/${id}/pinned`, { method: "PUT", body: { pinned: true } });
      for (let i = 0; i < 30; i++) plain.push((await make(100 + i)).id);
      const pinnedCount = await page!.waitFor<number>(
        `(() => { const n = document.querySelectorAll("nav [data-pinned-tiles] [data-app-id]").length; return n >= 14 && n; })()`,
        { label: "the pinned tabs in the sidebar" },
      );
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${plain.at(-1)}"]')`, {
        label: "the tabs in the sidebar",
      });
      // A tab of the site on screen, loaded (its site info button), with the pointer on the address (its star).
      await click(`nav li[data-app-id="${plain[0]}"]`);
      await page!.waitFor(`!!document.querySelector("nav[data-sidebar] [data-site-info-button]")`, {
        timeoutMs: 20_000,
        label: "the site info button",
      });

      // Vertical: only the tab list scrolls; the address, pinned tabs, New tab and the footer stay.
      const sidebar = await page!.eval<{
        navScrolls: boolean;
        listScrolls: boolean;
        footerShown: boolean;
        newTabShown: boolean;
        selectedShown: boolean;
        squeezed: string[];
      }>(`(() => {
        const nav = document.querySelector("nav[data-sidebar]");
        const list = nav.querySelector("[data-tab-list]");
        const footer = nav.querySelector("[data-sidebar-footer]").getBoundingClientRect();
        const newTab = nav.querySelector("[data-new-tab]").getBoundingClientRect();
        const box = list.getBoundingClientRect();
        const selected = list.querySelector('[aria-current="page"]').getBoundingClientRect();
        return {
          navScrolls: nav.scrollHeight > nav.clientHeight + 1,
          listScrolls: list.scrollHeight > list.clientHeight + 1,
          footerShown: footer.bottom <= innerHeight && footer.height > 0,
          newTabShown: newTab.top >= box.bottom - 1 && newTab.bottom <= footer.top,
          selectedShown: selected.top >= box.top - 1 && selected.bottom <= box.bottom + 1,
          // The tabs keep their height (34px) while the list scrolls, rather than being squeezed to fit.
          squeezed: [...list.querySelectorAll(":scope > li[data-app-id]")]
            .map((li) => li.getBoundingClientRect().height)
            .filter((h) => Math.abs(h - 34) > 0.5)
            .map((h) => h.toFixed(1)),
        };
      })()`);
      if (
        sidebar.navScrolls ||
        !sidebar.listScrolls ||
        !sidebar.footerShown ||
        !sidebar.newTabShown ||
        !sidebar.selectedShown ||
        sidebar.squeezed.length
      )
        throw new Error(`the sidebar with many tabs: ${JSON.stringify(sidebar)}`);
      // Scrolled to the end, the rest stays put; the last tab picked elsewhere is scrolled into view.
      const stays = await page!.eval<boolean>(`(() => {
        const nav = document.querySelector("nav[data-sidebar]");
        const at = () => [nav.querySelector("[data-address-bar]"), nav.querySelector("[data-sidebar-footer]")].map((e) => e.getBoundingClientRect().top).join();
        const before = at();
        nav.querySelector("[data-tab-list]").scrollTop = 1e6;
        return before === at() && nav.scrollTop === 0;
      })()`);
      if (!stays) throw new Error("scrolling the tabs moved the rest of the sidebar");
      await page!.eval(`document.querySelector("nav [data-tab-list]").scrollTop = 0, true`);
      await click(`nav [data-pinned-tiles] li[data-app-id="${pinned.at(-1)}"]`);
      await page!.eval(`document.querySelector('nav li[data-app-id="${plain.at(-1)}"]').click(), true`);
      await page!.waitFor(
        `(() => {
          const list = document.querySelector("nav [data-tab-list]").getBoundingClientRect();
          const r = document.querySelector('nav li[data-app-id="${plain.at(-1)}"]').getBoundingClientRect();
          return r.top >= list.top - 1 && r.bottom <= list.bottom + 1;
        })()`,
        { label: "the tab on screen scrolled into view in the sidebar" },
      );
      await shot("sidebar-many-tabs.png");
      await click(`nav li[data-app-id="${plain[0]}"]`);
      await page!.waitFor(`!!document.querySelector("nav[data-sidebar] [data-site-info-button]")`, {
        timeoutMs: 20_000,
        label: "the site info button again",
      });
      const hoverAddress = async () => {
        const r = await page!.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector("[data-address-bar]").getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`);
        await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y });
        await page!.waitFor(`document.querySelector("[data-bookmark-star]")?.getBoundingClientRect().width === 24`, {
          label: "the star shown",
        });
      };
      await hoverAddress();
      const vertical = await unevenAddressButtons("nav[data-sidebar]");
      if (vertical.uneven.length || vertical.shown < 2)
        throw new Error(`the sidebar's address bar buttons: ${vertical.shown} shown, ${vertical.uneven.join(", ")}`);
      await shot("address-buttons-vertical.png");

      // Horizontal: the same tabs in the bar.
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 });
      await openTabAreaMenu();
      await click('[data-context-menu] [data-menu-item="tab-layout"]');
      await page!.waitFor(
        `!!document.querySelector("[data-tab-strip]") && !document.querySelector("nav[data-sidebar]")`,
        {
          label: "the tab bar",
        },
      );
      const bar = async () =>
        page!.eval<{
          tilesCut: string[];
          tilesShown: number;
          more: number;
          narrowest: number;
          before: number;
          after: number;
          arrows: string[];
          outOfBar: string[];
        }>(`(() => {
          const strip = document.querySelector("[data-tab-strip]").getBoundingClientRect();
          const tiles = [...document.querySelectorAll("[data-pinned-tiles] > li")];
          const tilesCut = tiles
            .filter((t) => { const r = t.getBoundingClientRect(); return r.left < strip.left || r.right > strip.right || r.width < 30; })
            .map((t) => t.dataset.appId ?? "more");
          const list = document.querySelector("[data-tab-list]");
          const widths = [...list.querySelectorAll(":scope > li[data-app-id]")].map((t) => t.getBoundingClientRect().width);
          // What must stay in the bar: New tab, the workspaces, the agent and the ⋯ menu.
          const outOfBar = ["[data-tab-strip] [data-new-tab]", "[data-horizontal-tabs] [data-workspace-bar] [data-workspace]", "[data-horizontal-tabs] [data-agent-button]", "[data-horizontal-tabs] [data-more-menu]"]
            .filter((sel) => { const e = document.querySelector(sel); if (!e) return true; const r = e.getBoundingClientRect(); return r.width < 20 || r.right > innerWidth || (sel.includes("new-tab") && r.right > strip.right); });
          return {
            tilesCut,
            tilesShown: document.querySelectorAll("[data-pinned-tiles] li[data-app-id]").length,
            more: Number(document.querySelector("[data-more-pinned]")?.dataset.morePinned ?? 0),
            narrowest: Math.min(...widths),
            before: Number(list.dataset.tabsHiddenBefore),
            after: Number(list.dataset.tabsHiddenAfter),
            arrows: [...document.querySelectorAll("[data-tabs-scroll]")].map((a) => a.dataset.tabsScroll),
            outOfBar,
          };
        })()`);
      const wide = await bar();
      if (wide.tilesCut.length || wide.tilesShown + wide.more !== pinnedCount || !wide.more || wide.outOfBar.length)
        throw new Error(`pinned tabs in the bar: ${JSON.stringify(wide)}`);
      if (wide.narrowest < 111 || wide.before + wide.after === 0 || !wide.arrows.length)
        throw new Error(`many tabs in the bar: ${JSON.stringify(wide)}`);
      await shot("horizontal-tabs-many.png");
      // An arrow shows the tabs past that end.
      const side = wide.arrows.includes("end") ? "end" : "start";
      const scrolled = await page!.eval<number>(`document.querySelector("[data-tab-list]").scrollLeft`);
      await click(`[data-tabs-scroll="${side}"]`);
      await page!.waitFor(
        `Math.abs(document.querySelector("[data-tab-list]").scrollLeft - ${scrolled}) > 100 && !!document.querySelector('[data-tabs-scroll="${side === "end" ? "start" : "end"}"]')`,
        { label: `scrolled by the ${side} arrow` },
      );
      // The pinned tabs that don't fit: in a list under their button, each picked from there.
      await click("[data-more-pinned]");
      await page!.waitFor(`document.querySelectorAll("[data-pinned-overflow] [data-app-id]").length === ${wide.more}`, {
        label: "the rest of the pinned tabs in their list",
      });
      await shot("horizontal-tabs-pinned-overflow.png");
      const last = pinned.at(-1)!;
      await click(`[data-pinned-overflow] [data-app-id="${last}"]`);
      await page!.waitFor(
        `!document.querySelector("[data-pinned-overflow]") && document.querySelector("[data-tab-chrome]")?.dataset.tabChrome === "${last}"`,
        { label: "a pinned tab picked from the list" },
      );
      // The address bar's buttons, in the bar's lower address row.
      await click(`[data-tab-list] li[data-app-id="${plain[0]}"]`);
      await page!.waitFor(`!!document.querySelector("[data-horizontal-tabs] [data-site-info-button]")`, {
        timeoutMs: 20_000,
        label: "the site info button in the bar",
      });
      await hoverAddress();
      const horizontal = await unevenAddressButtons("[data-horizontal-tabs]");
      if (horizontal.uneven.length || horizontal.shown < 2)
        throw new Error(`the bar's address bar buttons: ${horizontal.shown} shown, ${horizontal.uneven.join(", ")}`);
      await shot("address-buttons-horizontal.png");
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 500 });
      // A narrow window: still only whole pinned tiles, and New tab, the workspaces and the agent in the bar.
      await page!.send("Emulation.setDeviceMetricsOverride", {
        width: 900,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      try {
        await page!.waitFor(`innerWidth === 900`, { label: "narrow window" });
        await page!.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const narrow = await bar();
        if (narrow.tilesCut.length || narrow.tilesShown + narrow.more !== pinnedCount || narrow.outOfBar.length)
          throw new Error(`the bar on a narrow window: ${JSON.stringify(narrow)}`);
        await shot("horizontal-tabs-narrow.png");
      } finally {
        await page!.send("Emulation.setDeviceMetricsOverride", {
          width: 1400,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page!.waitFor(`innerWidth === 1400 && innerHeight === 900`, { label: "window size back" });
      }

      // Back to the sidebar, from the bar's free room, and the tabs closed again.
      await openTabAreaMenu();
      await click('[data-context-menu] [data-menu-item="tab-layout"]');
      await page!.waitFor(`!!document.querySelector("nav[data-sidebar]")`, { label: "the sidebar back" });
      await waitForValue(async () => {
        const s = await apiCall<{ tabs: { layout: string } }>("/api/settings");
        return s.tabs.layout === "vertical" ? s : undefined;
      });
      for (const id of [...pinned, ...plain]) await apiCall(`/api/apps/${id}`, { method: "DELETE" });
      await page!.waitFor(`!document.querySelector('nav li[data-app-id="${plain[0]}"]')`, { label: "the tabs closed" });
      return `${pinnedCount} pinned (${wide.tilesShown} in the bar, ${wide.more} behind their button), ${wide.before + wide.after} tabs out of view, tabs at least ${Math.round(wide.narrowest)}px`;
    },
  );

  await check("agent sidebar: resized by its edge, remembered, reset by double-click", async () => {
    const panel = "[data-agent-sidebar]";
    if (!(await page!.eval<boolean>(`!!document.querySelector('${panel}')`))) {
      await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
      await page!.waitFor(`!!document.querySelector('${panel}')`, { label: "agent sidebar" });
    }
    const width = () =>
      page!.eval<number>(`Math.round(document.querySelector('${panel}').getBoundingClientRect().width)`);
    const before = await width();
    const drag = (dx: number) =>
      page!.eval(`(() => {
        const h = document.querySelector("[data-agent-resizer]");
        const r = h.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + 100;
        h.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent("pointermove", { clientX: x + ${dx}, clientY: y }));
        window.dispatchEvent(new PointerEvent("pointerup", { clientX: x + ${dx}, clientY: y }));
        return true;
      })()`);
    await drag(-120);
    const wider = await width();
    if (wider !== before + 120) throw new Error(`${before} → ${wider}, expected +120`);
    const saved = await page!.eval<string>(`localStorage.getItem("rune.agentSidebar")`);
    if (!saved.includes(String(wider))) throw new Error(`not remembered: ${saved}`);
    // Dragged far to the right: it closes (and comes back at its width).
    await drag(5000);
    await page!.waitFor(`!document.querySelector('${panel}')`, { label: "closed by dragging" });
    await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
    await page!.waitFor(`!!document.querySelector('${panel}')`, { label: "shown again" });
    if ((await width()) !== wider) throw new Error(`came back at ${await width()}px`);
    await page!.eval(
      `document.querySelector("[data-agent-resizer]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`,
    );
    const reset = await width();
    if (reset !== 380) throw new Error(`double-click: ${reset}px`);
    return `${before} → ${wider} → reset ${reset}px`;
  });

  await check("chats: new chat button and the earlier chats list in the agent sidebar", async () => {
    const panel = `[data-agent-for="${firstTabId}"]`;
    if (!(await page!.eval<boolean>(`!!document.querySelector('${panel}')`)))
      await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
    await page!.waitFor(`!!document.querySelector('${panel} [data-chat-history-button]')`, { label: "chat buttons" });
    if (await page!.eval<boolean>(`!!document.querySelector('${panel} [data-new-chat]')`))
      throw new Error("New chat is offered for an empty chat");
    // A suggestion in the empty chat goes into the composer, ready to edit or send.
    await page!.waitFor(`!!document.querySelector('${panel} [data-chat-empty] [data-suggestion]')`, {
      label: "suggestions",
    });
    const suggestion = await page!.eval<string>(
      `document.querySelector('${panel} [data-suggestion]').textContent.trim()`,
    );
    await click(`${panel} [data-suggestion]`);
    await page!.waitFor(`document.querySelector('${panel} textarea').value === ${JSON.stringify(suggestion)}`, {
      label: "suggestion in the composer",
    });
    await type(`${panel} textarea`, "");
    await click(`${panel} [data-chat-history-button]`);
    await page!.waitFor(`document.querySelector("[data-chat-history]")?.innerText.includes("No earlier chats")`, {
      label: "history popover",
    });
    await shot("chat-history-empty.png");
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-chat-history]")`, { label: "closed" });
    const chats = await apiCall<unknown[]>(`/api/apps/${firstTabId}/chats`);
    if (chats.length) throw new Error("unexpected chats");
  });

  await check("agent sidebar: a reply's buttons (copy, send to…) don't cover the tool calls under it", async () => {
    const panel = `[data-agent-for="${firstTabId}"]`;
    // A chat with replies between tool calls, as an earlier chat, opened from the list.
    const before = new Set((await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`)).map((c) => c.id));
    const { Database } = await import("bun:sqlite");
    const db = new Database(join(profile, "data", "rune.sqlite"));
    db.run("PRAGMA busy_timeout = 5000");
    const at = (s: number) => new Date(Date.parse("2026-01-05T10:00:00Z") + s * 1000).toISOString();
    const chatId = Number(
      db
        .query("INSERT INTO chats (app_id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id")
        .get(firstTabId, "Reading list", at(0), at(0))!["id" as never],
    );
    const seeded: [string, unknown][] = [
      ["user", "A tiny reading list"],
      ["assistant", "I'll look at the project first."],
      ["tool", { kind: "read", title: "Read `src/main.ts`" }],
      ["tool", { kind: "read", title: "Read `src/db.ts`" }],
      ["assistant", "Now the schema."],
      ["tool", { kind: "edit", title: "Edited `src/db.ts`", detail: "CREATE TABLE books (…)" }],
      ["assistant", "Checking it builds."],
      ["tool", { kind: "command", title: "Ran `bun run typecheck`", detail: "bun run typecheck" }],
      ["assistant", "Done: a reading list."],
    ];
    seeded.forEach(([role, content], i) =>
      db.run("INSERT INTO messages (app_id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)", [
        firstTabId,
        chatId,
        role,
        typeof content === "string" ? content : JSON.stringify(content),
        at(i * 5),
      ]),
    );
    db.close();
    await click(`${panel} [data-chat-history-button]`);
    await page!.waitFor(`!!document.querySelector('[data-chat="${chatId}"] [data-open-chat]')`, {
      label: "the seeded chat",
    });
    await click(`[data-chat="${chatId}"] [data-open-chat]`);
    await page!.waitFor(`!!document.querySelector('${panel} [data-turn-end]')`, { label: "the chat's turn" });
    await click(`${panel} [data-turn-end]`);
    await page!.waitFor(`document.querySelectorAll('${panel} [data-turn-steps] [data-reply]').length === 3`, {
      label: "the turn's steps",
    });
    // Hovering each reply that a tool call follows: its buttons end above that tool call.
    const replies = await page!.eval<{ x: number; y: number }[]>(
      `[...document.querySelectorAll('${panel} [data-turn-steps] [data-reply]')].map((r) => { const b = r.getBoundingClientRect(); return { x: Math.round(b.left + 20), y: Math.round(b.top + 8) }; })`,
    );
    const gaps: number[] = [];
    for (const [i, r] of replies.entries()) {
      await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y });
      const gap = await page!.waitFor<number | null>(
        `(() => {
          const reply = document.querySelectorAll('${panel} [data-turn-steps] [data-reply]')[${i}];
          const bar = reply.querySelector("[data-copy-message]").parentElement;
          if (getComputedStyle(bar).opacity !== "1") return null;
          return Math.round(reply.nextElementSibling.getBoundingClientRect().top - bar.getBoundingClientRect().bottom) + 1000;
        })()`,
        { label: `reply ${i + 1}'s buttons shown` },
      );
      gaps.push(gap! - 1000);
      if (i === 1) await shot("chat-reply-actions.png");
    }
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 300 });
    if (gaps.some((g) => g < 0)) throw new Error(`the buttons cover the next row by ${-Math.min(...gaps)}px`);
    // Back to an empty chat, without the seeded one.
    await click(`${panel} [data-new-chat]`);
    await page!.waitFor(`!document.querySelector('${panel} [data-reply]')`, { label: "a new chat" });
    for (const chat of await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`))
      if (!before.has(chat.id)) await apiCall(`/api/apps/${firstTabId}/chats/${chat.id}`, { method: "DELETE" });
    return `${gaps.join(", ")}px between the buttons and the next row`;
  });

  await check(
    "chat: files and folders the agent links become chips that open them; gone or out of reach, unavailable",
    async () => {
      const panel = `[data-agent-for="${firstTabId}"]`;
      const before = new Set((await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`)).map((c) => c.id));
      // An earlier chat with its own folder of files, and a reply linking to them.
      const folder = crypto.randomUUID();
      const dir = join(profile, "data", "chats", firstTabId.replace(/[^\w-]/g, ""), folder);
      mkdirSync(join(dir, "exports"), { recursive: true });
      writeFileSync(join(dir, "notes.md"), "# Notes\n\nFound 3 items.");
      writeFileSync(join(dir, "exports", "items.zip"), "zip");
      writeFileSync(join(dir, "exports", "setup.exe"), "MZ");
      // A macOS app bundle: a folder that launches when opened.
      mkdirSync(join(dir, "Tool.app", "Contents"), { recursive: true });
      writeFileSync(join(dir, "Tool.app", "Contents", "Info.plist"), "<plist/>");
      const outsideFile = join(profile, "data", "settings.json");
      const reply = [
        "Here's what I made:",
        "- [notes.md](notes.md) and [the exports](<exports/>)",
        `- [items.zip](<${join(dir, "exports", "items.zip")}>), [setup.exe](exports/setup.exe) and [Tool.app](Tool.app)`,
        `- [old.csv](exports/old.csv), [settings](<${outsideFile}>) and [the docs](https://example.com/docs)`,
      ].join("\n");
      const { Database } = await import("bun:sqlite");
      const db = new Database(join(profile, "data", "rune.sqlite"));
      db.run("PRAGMA busy_timeout = 5000");
      const at = new Date().toISOString();
      const chatId = Number(
        db
          .query(
            "INSERT INTO chats (app_id, title, folder, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
          )
          .get(firstTabId, "Linked files", folder, at, at)!["id" as never],
      );
      for (const [role, content] of [
        ["user", "Collect the items"],
        ["assistant", reply],
      ])
        db.run("INSERT INTO messages (app_id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)", [
          firstTabId,
          chatId,
          role!,
          content!,
          at,
        ]);
      db.close();
      await click(`${panel} [data-chat-history-button]`);
      await page!.waitFor(`!!document.querySelector('[data-chat="${chatId}"] [data-open-chat]')`, {
        label: "the seeded chat",
      });
      await click(`[data-chat="${chatId}"] [data-open-chat]`);
      const chip = (target: string) => `${panel} [data-file-link=${JSON.stringify(target)}]`;
      const kinds = await page!.waitFor<Record<string, string>>(
        `(() => {
        const chips = [...document.querySelectorAll('${panel} [data-file-link]')];
        if (chips.length !== 7 || chips.some((c) => c.dataset.fileKind === "loading")) return null;
        return Object.fromEntries(chips.map((c) => [c.textContent.trim(), c.dataset.fileKind]));
      })()`,
        { label: "the file chips, looked up" },
      );
      const expected = {
        "notes.md": "file",
        "the exports": "folder",
        "items.zip": "file",
        "setup.exe": "file",
        "Tool.app": "folder",
        "old.csv": "missing",
        settings: "outside",
      };
      if (JSON.stringify(kinds) !== JSON.stringify(expected)) throw new Error(`chips: ${JSON.stringify(kinds)}`);
      // The web link stays a link.
      if (
        !(await page!.eval<boolean>(
          `!!document.querySelector('${panel} .rune-markdown a[href="https://example.com/docs"]')`,
        ))
      )
        throw new Error("the web link isn't a link");
      // The full path on hover; unavailable ones say so.
      const titles = await page!.eval<string[]>(
        `["notes.md", "exports/old.csv"].map((t) => document.querySelector('${panel} [data-file-link="' + t + '"]').title)`,
      );
      if (!titles[0]!.includes(join(dir, "notes.md"))) throw new Error(`notes.md's title: ${titles[0]}`);
      if (!titles[1]!.startsWith("Not available")) throw new Error(`old.csv's title: ${titles[1]}`);
      await page!.eval(`document.querySelector('${chip("notes.md")}').scrollIntoView({ block: "center" }), true`);
      await shot("chat-file-links.png");

      // Right-click: open, open with its app, show in folder, copy path.
      await page!.eval(`(() => {
      const r = document.querySelector('${chip("notes.md")}').getBoundingClientRect();
      document.querySelector('${chip("notes.md")}').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 4, clientY: r.bottom }));
      return true;
    })()`);
      const items = await page!.waitFor<string[]>(
        `(() => { const items = [...document.querySelectorAll("[data-context-menu] [data-menu-item]")].map((b) => b.dataset.menuItem); return items.length ? items : null; })()`,
        { label: "the chip's menu" },
      );
      if (items.join() !== "open,open-with,reveal,copy-path") throw new Error(`menu: ${items.join()}`);
      await shot("chat-file-link-menu.png");
      await click(`[data-context-menu] [data-menu-item="reveal"]`);
      await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "menu closed" });

      // A program is never run from the chat: it's shown in its folder.
      await click(chip("exports/setup.exe"));
      await page!.waitFor(
        `[...document.querySelectorAll("[data-toast]")].some((t) => t.innerText.includes("setup.exe is shown in its folder"))`,
        { label: "the program shown in its folder, not run" },
      );
      // So is an app bundle, although it's a folder.
      await click(chip("Tool.app"));
      await page!.waitFor(
        `[...document.querySelectorAll("[data-toast]")].some((t) => t.innerText.includes("Tool.app is shown in its folder"))`,
        { label: "the app bundle shown in its folder, not launched" },
      );
      // A file a tab can't show opens in its app (offscreen: nothing opens), the folder too; no complaint.
      await click(chip(join(dir, "exports", "items.zip")));
      await click(chip("exports/"));
      await Bun.sleep(300);
      if (
        await page!.eval<boolean>(
          `[...document.querySelectorAll('[data-toast="error"]')].some((t) => t.innerText.includes("Couldn't"))`,
        )
      )
        throw new Error("opening with the system's app failed");
      // Unavailable chips do nothing.
      type Tab = { id: string; url: string | null };
      const tabsBefore = new Set((await apiCall<Tab[]>("/api/apps")).map((t) => t.id));
      await click(chip(outsideFile));
      await click(chip("exports/old.csv"));
      // The file opens in a tab.
      await click(chip("notes.md"));
      const opened = await waitForValue(async () => {
        const fresh = (await apiCall<Tab[]>("/api/apps")).filter((t) => !tabsBefore.has(t.id));
        return fresh.length ? fresh : undefined;
      }, 15_000);
      if (opened.length !== 1 || !opened[0]!.url?.endsWith("notes.md"))
        throw new Error(`opened: ${JSON.stringify(opened.map((t) => t.url))}`);
      await apiCall(`/api/apps/${opened[0]!.id}`, { method: "DELETE" });
      await click(`nav li[data-app-id="${firstTabId}"]`);

      // Back to an empty chat, without the seeded one.
      await click(`${panel} [data-new-chat]`);
      await page!.waitFor(`!document.querySelector('${panel} [data-file-link]')`, { label: "a new chat" });
      for (const chat of await apiCall<{ id: number }[]>(`/api/apps/${firstTabId}/chats`))
        if (!before.has(chat.id)) await apiCall(`/api/apps/${firstTabId}/chats/${chat.id}`, { method: "DELETE" });
      return Object.entries(kinds)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ");
    },
  );

  await check("chat: the agent's background jobs show above the composer, with how far they got and Stop", async () => {
    const panel = `[data-agent-for="${firstTabId}"]`;
    // No jobs in a fresh chat; stopping one that isn't running is a 404.
    if ((await apiCall<unknown[]>(`/api/apps/${firstTabId}/jobs`)).length) throw new Error("unexpected jobs");
    const stopMissing = await apiCall(`/api/apps/${firstTabId}/jobs/j99/stop`, { method: "POST" }).then(
      () => "ok",
      (err: Error) => err.message,
    );
    if (!stopMissing.includes("404")) throw new Error(`stopping a job that isn't running: ${stopMissing}`);
    // Jobs as the server pushes them (a running batch and a page script, an ended one that isn't shown).
    const now = new Date().toISOString();
    const job = (id: string, more: object) => ({
      id,
      kind: "requests",
      title: "request #981 × 39",
      state: "running",
      done: 12,
      total: 39,
      note: "11× 200, 1× 404",
      startedAt: now,
      endedAt: null,
      file: null,
      error: null,
      ...more,
    });
    await page!.eval(
      `window.__runeJobs.show(${JSON.stringify(firstTabId)}, ${JSON.stringify([
        job("j1", {}),
        job("j2", { kind: "script", title: "Collect all reviews", done: null, total: null, note: "page 3" }),
        job("j3", { state: "done", done: 39 }),
      ])}), true`,
    );
    await page!.waitFor(`document.querySelectorAll('${panel} [data-jobs] [data-job]').length === 2`, {
      label: "the running jobs",
    });
    const progress = await page!.eval<string[]>(
      `[...document.querySelectorAll('${panel} [data-job-progress]')].map((p) => p.textContent.trim())`,
    );
    if (progress.join(" | ") !== "12 of 39 · 11× 200, 1× 404 | page 3")
      throw new Error(`progress: ${progress.join(" | ")}`);
    // Above the composer.
    const above = await page!.eval<boolean>(
      `document.querySelector('${panel} [data-jobs]').getBoundingClientRect().bottom <= document.querySelector('${panel} textarea').getBoundingClientRect().top`,
    );
    if (!above) throw new Error("the jobs aren't above the composer");
    await shot("chat-jobs.png");
    // Stop asks the server (here: the job isn't really running, so it says so).
    await click(`${panel} [data-job-stop="j1"]`);
    await page!.waitFor(
      `[...document.querySelectorAll('[data-toast="error"]')].some((t) => t.innerText.includes("Couldn't stop the job"))`,
      { label: "the stop request" },
    );
    await page!.eval(`window.__runeJobs.show(${JSON.stringify(firstTabId)}, []), true`);
    await page!.waitFor(`!document.querySelector('${panel} [data-jobs]')`, { label: "no jobs" });
    return progress.join(" | ");
  });

  await check(
    "sidebar: no header; the ⋯ menu, workspaces and the agent in one row at the bottom, also at the minimum width",
    async () => {
      if (await page!.eval<boolean>(`!!document.querySelector("[data-workspace-switcher]")`))
        throw new Error("the workspace header is still there");
      const layout = () =>
        page!.eval<{ tops: number[]; order: string[]; inside: boolean; centered: boolean; bottom: boolean }>(`(() => {
        const nav = document.querySelector("nav").getBoundingClientRect();
        const footer = document.querySelector("[data-sidebar-footer]");
        const parts = [footer.querySelector("[data-more-menu]"), footer.querySelector("[data-workspace-bar]"), footer.querySelector("[data-footer-end]")];
        const rects = parts.map((p) => p.getBoundingClientRect());
        const bar = rects[1];
        const icons = [...footer.querySelectorAll("[data-workspace-bar] button")].map((b) => b.getBoundingClientRect());
        const left = icons[0].left - bar.left, right = bar.right - icons.at(-1).right;
        return {
          tops: [...new Set(parts.filter((p, i) => i !== 1).map((p) => Math.round(p.getBoundingClientRect().bottom)))],
          order: rects.map((r) => Math.round(r.left)).map(String),
          inside: rects.every((r) => r.right <= nav.right + 0.5),
          centered: Math.abs(left - right) <= 2,
          bottom: nav.bottom - footer.getBoundingClientRect().bottom < 20,
        };
      })()`);
      const wide = await layout();
      const ordered = (o: string[]) => Number(o[0]) < Number(o[1]) && Number(o[1]) < Number(o[2]);
      if (wide.tops.length !== 1 || !ordered(wide.order) || !wide.centered || !wide.bottom)
        throw new Error(`footer: ${JSON.stringify(wide)}`);
      await page!.eval(`(() => {
      const h = document.querySelector("[data-sidebar-resizer]");
      const r = h.getBoundingClientRect();
      h.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: r.left, clientY: 300 }));
      // Past the minimum width (180 px), not so far that it collapses.
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: r.left - 80, clientY: 300 }));
      window.dispatchEvent(new PointerEvent("pointerup", { clientX: r.left - 80, clientY: 300 }));
      return true;
    })()`);
      const narrow = await layout();
      const width = await page!.eval<number>(`Math.round(document.querySelector("nav").getBoundingClientRect().width)`);
      if (width !== 180) throw new Error(`expected the minimum width, got ${width}px`);
      await shot("sidebar-footer-narrow.png");
      await page!.eval(
        `document.querySelector("[data-sidebar-resizer]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`,
      );
      if (narrow.tops.length !== 1 || !narrow.inside || !ordered(narrow.order))
        throw new Error(`at the minimum width: ${JSON.stringify(narrow)}`);
      await shot("sidebar.png");
      // The pages that were there are in Settings now.
      await openSettingsAt("history");
      return "⋯ · workspaces · agent; History in Settings";
    },
  );

  await check("sidebar: tabs are reordered by dragging", async () => {
    const ids = () =>
      page!.eval<string[]>(`[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId)`);
    const first = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/second` },
    });
    const extra = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/second` },
    });
    await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${extra.id}"]')`, {
      label: "new tab in the sidebar",
    });
    const before = await ids();
    if (before.length < 2 || before.at(-1) !== extra.id) throw new Error(`unexpected order ${before.join(", ")}`);
    // Drag the last tab onto the top half of the first one.
    await page!.eval(`(() => {
      const from = document.querySelector('nav li[data-app-id="${extra.id}"]');
      const to = document.querySelector("nav li[data-app-id]");
      const r = to.getBoundingClientRect();
      const dataTransfer = new DataTransfer();
      const at = { bubbles: true, cancelable: true, dataTransfer, clientX: r.left + 20, clientY: r.top + 4 };
      from.dispatchEvent(new DragEvent("dragstart", at));
      to.dispatchEvent(new DragEvent("dragover", at));
      to.dispatchEvent(new DragEvent("drop", at));
      from.dispatchEvent(new DragEvent("dragend", at));
      return true;
    })()`);
    const expected = [extra.id, ...before.slice(0, -1)];
    await page!.waitFor(
      `JSON.stringify([...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId)) === ${JSON.stringify(JSON.stringify(expected))}`,
      {
        label: "new order in the sidebar",
      },
    );
    // Saved: the server lists them in that order.
    const saved = await waitForValue(async () => {
      const list = await apiCall<{ id: string; workspaceId: string }[]>("/api/apps");
      const order = list.filter((t) => expected.includes(t.id)).map((t) => t.id);
      return JSON.stringify(order) === JSON.stringify(expected) ? order : undefined;
    });
    for (const tab of [first, extra]) await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
    await page!.waitFor(`!document.querySelector('nav li[data-app-id="${extra.id}"]')`, { label: "tabs removed" });
    return `${saved.length} tabs, last one moved to the top`;
  });

  await check("tab icons: picked from Lucide, uploaded, reset", async () => {
    const tab = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/second` },
    });
    const li = `nav li[data-app-id="${tab.id}"]`;
    await page!.waitFor(`!!document.querySelector('${li}')`, { label: "tab in the sidebar" });
    const iconOf = async () =>
      (await apiCall<{ id: string; icon: string | null }[]>("/api/apps")).find((t) => t.id === tab.id)?.icon;
    const openPicker = async () => {
      await page!.eval(`(() => {
        const li = document.querySelector('${li}');
        const r = li.getBoundingClientRect();
        li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 }));
        return true;
      })()`);
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "menu" });
      await click("[data-context-menu] button", "Change icon");
      await page!.waitFor(`!!document.querySelector("[data-icon-picker]")`, { label: "icon picker" });
    };

    await openPicker();
    await page!.eval(`(() => {
      const input = document.querySelector("[data-icon-picker] input");
      input.value = "rocket";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector('[data-icon-picker] [data-icon="rocket"]')`, {
      label: "search result",
    });
    await shot("icon-picker.png");
    await click('[data-icon-picker] [data-icon="rocket"]');
    await page!.waitFor(`!document.querySelector("[data-icon-picker]")`, { label: "picker closes" });
    if ((await waitForValue(async () => ((await iconOf()) === "rocket" ? "rocket" : undefined))) !== "rocket")
      throw new Error("not saved");
    await page!.waitFor(`!!document.querySelector('${li} svg.lucide-rocket, ${li} svg[class*="rocket"]')`, {
      label: "rocket in the sidebar",
    });

    // An uploaded image is scaled to a 64px PNG.
    await openPicker();
    await page!.eval(`(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 200; canvas.height = 100;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#e11d48"; ctx.fillRect(0, 0, 200, 100);
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg"));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], "logo.jpg", { type: "image/jpeg" }));
      const input = document.querySelector("[data-icon-file]");
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    const image = await waitForValue(async () => {
      const icon = await iconOf();
      return icon?.startsWith("data:image/png;base64,") ? icon : undefined;
    });
    const size = await page!.eval<string>(
      `new Promise((resolve) => { const img = new Image(); img.onload = () => resolve(img.naturalWidth + "x" + img.naturalHeight); img.src = ${JSON.stringify(image)}; })`,
    );
    if (size !== "64x64") throw new Error(`uploaded icon is ${size}`);
    await page!.waitFor(`!!document.querySelector('${li} img[data-tab-icon-image]')`, {
      label: "image in the sidebar",
    });
    await shot("tab-icon-image.png");

    await openPicker();
    await click("[data-icon-picker] [data-icon-reset]");
    if ((await waitForValue(async () => ((await iconOf()) === null ? "reset" : undefined))) !== "reset")
      throw new Error("not reset");
    await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
    return `rocket, uploaded image (${size}), reset; ${Math.round(image.length / 1024)} kB`;
  });

  await check("split view: drag a tab beside another, focus, resize, rotate, remove", async () => {
    type Workspace = { id: string; splits: { id: string; direction: string; tabs: string[]; sizes: number[] }[] };
    const make = (path: string) =>
      apiCall<{ id: string; workspaceId: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}${path}` },
      });
    // The sidebar has loaded its workspace (right after booting, it may not have yet).
    await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
    const a = await make("/");
    const b = await make("/second");
    const liOf = (id: string) => `nav li[data-app-id="${id}"]`;
    await page!.waitFor(`!!document.querySelector('${liOf(b.id)}')`, { label: "tabs in the sidebar" });
    await click(liOf(a.id));
    await page!.waitFor(`!!document.querySelector('[data-tab-layer="${a.id}"] webview')`, { label: "first tab open" });
    const splitsNow = async () =>
      (await apiCall<Workspace[]>("/api/workspaces")).find((w) => w.id === a.workspaceId)!.splits;

    // Drag the second tab from the sidebar onto the right half of the page.
    await page!.eval(`(() => {
      window.__splitDrag = new DataTransfer();
      document.querySelector('${liOf(b.id)}').dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: window.__splitDrag }));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector("[data-split-drop]")`, { label: "drop zones" });
    await page!.eval(`(() => {
      const zone = document.querySelector("[data-split-drop]");
      const r = zone.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, dataTransfer: window.__splitDrag, clientX: r.right - 40, clientY: r.top + r.height / 2 };
      zone.dispatchEvent(new DragEvent("dragover", at));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector('[data-split-preview="right"]')`, { label: "preview on the right" });
    await shot("split-drop.png");
    await page!.eval(`(() => {
      const zone = document.querySelector("[data-split-drop]");
      const r = zone.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, dataTransfer: window.__splitDrag, clientX: r.right - 40, clientY: r.top + r.height / 2 };
      zone.dispatchEvent(new DragEvent("drop", at));
      document.querySelector('${liOf(b.id)}').dispatchEvent(new DragEvent("dragend", at));
      return true;
    })()`);
    const saved = await waitForValue(async () => {
      const splits = await splitsNow();
      return splits.length === 1 && splits[0]!.tabs.join() === [a.id, b.id].join() ? splits[0] : undefined;
    });
    if (saved.direction !== "row") throw new Error(`direction ${saved.direction}`);

    // Both pages on screen, half each; the dropped tab has the focus; the sidebar groups them.
    const rects = () =>
      page!.eval<{ a: DOMRect; b: DOMRect; area: DOMRect }>(`(() => {
        const r = (sel) => document.querySelector(sel).getBoundingClientRect().toJSON();
        return { a: r('[data-tab-layer="${a.id}"]'), b: r('[data-tab-layer="${b.id}"]'), area: r('[data-split-drop], [data-tab-layer="${a.id}"]') };
      })()`);
    await page!.waitFor(
      `!!document.querySelector('[data-tab-layer="${b.id}"] webview') && getComputedStyle(document.querySelector('[data-tab-layer="${a.id}"]')).visibility === "visible"`,
      { label: "both panes shown" },
    );
    const half = await rects();
    if (Math.abs(half.a.width - half.b.width) > 2 || Math.abs(half.b.left - half.a.right - 8) > 1)
      throw new Error(`panes (an 8px gap between them) ${JSON.stringify(half)}`);
    await page!.waitFor(`document.querySelector('${liOf(b.id)}').getAttribute("aria-current") === "page"`, {
      label: "dropped tab focused",
    });
    await page!.waitFor(`document.querySelectorAll('[data-split-group="${saved.id}"] li[data-app-id]').length === 2`, {
      label: "split group in the sidebar",
    });

    // Clicking into the other page (a real click, inside its webview) focuses its tab.
    const point = { x: Math.round(half.a.left + half.a.width / 2), y: Math.round(half.a.top + half.a.height / 2) };
    await page!.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    await page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
    await page!.waitFor(`document.querySelector('${liOf(a.id)}').getAttribute("aria-current") === "page"`, {
      label: "clicked pane focused",
    });
    await shot("split-view.png");

    // Drag the gutter to 30%.
    await page!.eval(`(() => {
      const gutter = document.querySelector("[data-split-gutter]");
      const area = gutter.parentElement.getBoundingClientRect();
      const g = gutter.getBoundingClientRect();
      const y = g.top + 100;
      gutter.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: g.left + 3, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: area.left + area.width * 0.3, clientY: y }));
      window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: area.left + area.width * 0.3, clientY: y }));
      return true;
    })()`);
    const resized = await waitForValue(async () => {
      const sizes = (await splitsNow())[0]?.sizes;
      return sizes && Math.abs(sizes[0]! - 0.3) < 0.02 ? sizes : undefined;
    });

    // Another tab on its own hides the split; coming back shows it again.
    const other = await make("/");
    await page!.waitFor(`!!document.querySelector('${liOf(other.id)}')`, { label: "third tab" });
    await click(liOf(other.id));
    await page!.waitFor(
      `getComputedStyle(document.querySelector('[data-tab-layer="${a.id}"]')).visibility === "hidden"`,
      { label: "split hidden" },
    );
    await click(liOf(a.id));
    await page!.waitFor(
      `getComputedStyle(document.querySelector('[data-tab-layer="${b.id}"]')).visibility === "visible"`,
      { label: "split shown again" },
    );

    // Stacked from the group's menu.
    await click(`[data-split-group="${saved.id}"] [data-split-menu]`);
    await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "split menu" });
    await click("[data-context-menu] button", "Stack them");
    await waitForValue(async () => ((await splitsNow())[0]?.direction === "column" ? true : undefined));
    const stacked = await rects();
    if (Math.abs(stacked.b.top - stacked.a.bottom - 8) > 1 || Math.abs(stacked.a.width - stacked.b.width) > 1)
      throw new Error(`stacked panes ${JSON.stringify(stacked)}`);

    // Removing a tab from a split of two ends it.
    await page!.eval(`(() => {
      const li = document.querySelector('${liOf(b.id)}');
      const r = li.getBoundingClientRect();
      li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 }));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "tab menu" });
    await click("[data-context-menu] button", "Remove from split view");
    await waitForValue(async () => ((await splitsNow()).length === 0 ? true : undefined));
    await page!.waitFor(`!document.querySelector("[data-split-group]")`, { label: "group gone" });
    for (const tab of [a, b, other]) await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
    return `side by side, resized to ${Math.round(resized[0]! * 100)}/${Math.round(resized[1]! * 100)}, stacked, removed`;
  });

  await check("web tab: browse, pick an element, site customization applies", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    webTabId = tabId;
    const tab = `[data-web-tab="${tabId}"]`;
    // Like a browser's new tab: blank, with the address bar focused and empty.
    await page!.waitFor(
      `document.activeElement === document.querySelector('${chromeFor(tab)} [data-address]') && document.activeElement.value === "" && !document.querySelector('${tab} webview')`,
      { label: "a blank new tab with the address bar focused" },
    );
    // In the page: runs code inside the tab's webview.
    const inPage = <T>(code: string, gesture = false) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)}, ${gesture})`);

    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(`(() => {
      const input = document.querySelector('${chromeFor(tab)} [data-address]');
      input.value = "${site.url.origin}/";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    await page!.waitFor(`document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Test site")`, {
      timeoutMs: 20_000,
      label: "page title as the tab name",
    });
    await waitForValue(async () =>
      (await inPage<string>(`document.querySelector("h1")?.textContent`)) ? true : undefined,
    );

    // Pick the button: the picker resolves on a click inside the page.
    await startPicking(tabId);
    await waitForValue(async () => ((await inPage<boolean>(`!!window.__runePicker`)) ? true : undefined));
    await inPage(`document.querySelector(".cta").click(), true`);
    await page!.waitFor(
      `document.querySelector('${agentOf(tabId)} [data-picked-chip]')?.innerText.includes("Buy now")`,
      {
        label: "picked element chip",
      },
    );
    const outlined = await inPage<boolean>(`document.querySelector(".cta").hasAttribute("data-rune-picked")`);
    if (!outlined) throw new Error("picked element isn't marked");

    // A customization (as the agent would save it) applies live: CSS now, JS after a reload.
    await apiCall("/api/sites/127.0.0.1", {
      method: "PUT",
      body: {
        css: "h1 { color: rgb(220, 20, 60) !important }",
        js: "onElement('.lead', (el) => { el.textContent = 'Changed by override'; });",
      },
    });
    await waitForValue(
      async () =>
        (await inPage<string>(
          `getComputedStyle(document.querySelector("h1")).color + "|" + document.querySelector(".lead").textContent`,
        )) === "rgb(220, 20, 60)|Changed by override"
          ? true
          : undefined,
      15_000,
    );
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-customized="on"]')`, {
      label: "customized indicator",
    });
    await shot("web-tab.png");

    // Links that open a new window become web tabs.
    await inPage(`document.querySelector("#popup").click(), true`, true);
    await page!.waitFor(`[...document.querySelectorAll("nav li")].some((li) => li.innerText.includes("Second page"))`, {
      timeoutMs: 15_000,
      label: "popup opened as a new tab",
    });

    // Turning the customization off in the tab's list of changes removes it.
    await click(`nav li[data-app-id="${webTabId}"]`);
    await click(`${chromeFor(tab)} [data-customized]`);
    await page!.waitFor(`!!document.querySelector("[data-page-changes] [data-site-override]")`, {
      label: "changes popover",
    });
    await click(`[data-page-changes] [data-site-override] [role="switch"]`);
    await waitForValue(
      async () =>
        (await inPage<string>(`getComputedStyle(document.querySelector("h1")).color`)) !== "rgb(220, 20, 60)"
          ? true
          : undefined,
      15_000,
    );
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    return "picked, customized, popup";
  });

  await check("inset page: rounded and apart from the window; fullscreen fills it edge to edge", async () => {
    const tab = `[data-web-tab="${webTabId}"]`;
    const shape = () =>
      page!.eval<{ radius: string; top: number; right: number; bottom: number; win: number[] }>(`(() => {
        const c = document.querySelector("[data-content]");
        const r = c.getBoundingClientRect();
        return {
          radius: getComputedStyle(c).borderTopLeftRadius,
          top: Math.round(r.top), right: Math.round(innerWidth - r.right), bottom: Math.round(innerHeight - r.bottom),
          win: [innerWidth, innerHeight],
        };
      })()`);
    const before = await shape();
    if (before.radius === "0px" || before.top < 4 || before.right < 4 || before.bottom < 4)
      throw new Error(`inset: ${JSON.stringify(before)}`);
    await shot("inset-page.png");
    // Loading shows as a spinner in the address bar (no bar across the page).
    await inView(tab, `location.href = "/slow"`);
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address-loading]')`, {
      label: "spinner while loading",
    });
    await shot("address-loading.png");
    await page!.waitFor(`!document.querySelector('${chromeFor(tab)} [data-address-loading]')`, {
      label: "spinner gone once loaded",
      timeoutMs: 15_000,
    });
    await inView(tab, `history.back()`);
    await page!.waitFor(`!document.querySelector('${chromeFor(tab)} [data-address-loading]')`, {
      label: "back",
      timeoutMs: 15_000,
    });
    // A page going fullscreen (a video) takes the whole window, outside the inset and its corners.
    const asked = await inView<string>(
      tab,
      `document.documentElement.requestFullscreen().then(() => "ok", (e) => String(e))`,
      true,
    );
    if (asked !== "ok") throw new Error(`fullscreen: ${asked}`);
    // Chromium draws the fullscreen page over the window (the webview element keeps its box), so it's the page's own viewport that tells.
    const viewport = await waitForValue(async () => {
      const size = await inView<number[]>(tab, `[innerWidth, innerHeight]`);
      return size[0] === before.win[0] && size[1] === before.win[1] ? size : undefined;
    }, 10_000);
    if ((await page!.eval<string | null>(`document.fullscreenElement?.tagName ?? null`)) !== "WEBVIEW")
      throw new Error("the webview isn't fullscreen");
    await shot("fullscreen-page.png");
    await inView(tab, `document.exitFullscreen().then(() => "ok", (e) => String(e))`, true);
    // macOS animates the window out of its native fullscreen first.
    await page!.waitFor(`!document.fullscreenElement`, { label: "out of fullscreen", timeoutMs: 20_000 });
    const after = await shape();
    if (after.top !== before.top || after.right !== before.right)
      throw new Error(`after fullscreen: ${JSON.stringify(after)}`);
    return `inset ${before.top}px, corners ${before.radius}; fullscreen fills ${viewport.join("×")}`;
  });

  await check("address bar: compact in the sidebar, pops out over the page when focused; the ⋯ menu", async () => {
    const tab = `[data-web-tab="${webTabId}"]`;
    await click(`nav li[data-app-id="${webTabId}"]`);
    const address = `${chromeFor(tab)} [data-address]`;
    await page!.waitFor(`document.querySelector('${address}')?.value === "${displayHost(site.url.origin)}"`, {
      label: "the address without its scheme",
    });
    // The site's settings are behind its icon, at the start; the empty star only shows on hover, and takes no
    // room until then (the address isn't cut short for it).
    const bar = `${chromeFor(tab)} [data-address-bar]`;
    const starState = `(() => {
      const row = document.querySelector('${bar}').firstElementChild;
      const star = row.querySelector("[data-bookmark-star]");
      const field = row.querySelector("[data-address]").parentElement.getBoundingClientRect();
      return { identityFirst: row.firstElementChild.matches("[data-site-info-button]"), starShown: !!star && getComputedStyle(star).opacity !== "0", starWidth: star ? Math.round(star.getBoundingClientRect().width) : -1, field: Math.round(field.width) };
    })()`;
    type StarState = { identityFirst: boolean; starShown: boolean; starWidth: number; field: number };
    const layout = await page!.eval<StarState>(starState);
    if (!layout.identityFirst || layout.starShown || layout.starWidth !== 0)
      throw new Error(`address layout: ${JSON.stringify(layout)}`);
    const barRect = await page!.eval<{ x: number; y: number }>(
      `(() => { const r = document.querySelector('${bar}').getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) }; })()`,
    );
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...barRect });
    const hovered = await page!.waitFor<StarState>(
      `(() => { const s = ${starState}; return s.starShown && s.starWidth === 24 ? s : undefined; })()`,
      { label: "the star shown on hover" },
    );
    // It comes in over the end of the address (its room and the gap before it).
    if (layout.field - hovered.field !== 31)
      throw new Error(`the address with the star shown: ${JSON.stringify({ layout, hovered })}`);
    await page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: barRect.x + 600, y: 400 });
    await page!.waitFor(`(() => { const s = ${starState}; return !s.starShown && s.starWidth === 0; })()`, {
      label: "the star hidden again",
    });

    await page!.eval(`document.querySelector('${address}').focus(), true`);
    const floating = await page!.waitFor<{ width: number; left: number; value: string }>(
      `(() => {
        const bar = document.querySelector('${bar}');
        if (!bar.matches("[data-address-open]")) return undefined;
        const r = bar.getBoundingClientRect();
        return { width: Math.round(r.width), left: Math.round(r.left), value: document.querySelector('${address}').value };
      })()`,
      { label: "the address popped out" },
    );
    const sidebar = await page!.eval<number>(`Math.round(document.querySelector("nav").getBoundingClientRect().width)`);
    if (floating.width <= sidebar || floating.left < sidebar / 2 || floating.value !== `${site.url.origin}/`)
      throw new Error(`floating: ${JSON.stringify({ ...floating, sidebar })}`);
    await type(address, "test");
    await page!.waitFor(`!!document.querySelector('${bar} [data-suggestions] [data-suggestion="search"]')`, {
      label: "suggestions under it",
    });
    await shot("address-popover.png");
    // Focus lost and back right away (Ctrl+T or Ctrl+L just after it closed): it stays open.
    await page!.eval(`(() => { const i = document.querySelector('${address}'); i.blur(); i.focus(); return true; })()`);
    await Bun.sleep(400);
    if (!(await page!.eval<boolean>(`!!document.querySelector('${bar}[data-address-open]')`)))
      throw new Error("closed although it got the focus back");
    // A click outside (on the backdrop over the page) closes it.
    await page!.eval(
      `document.querySelector("[data-address-backdrop]").dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })), true`,
    );
    await page!.waitFor(
      `!document.querySelector('${bar}[data-address-open]') && !document.querySelector("[data-address-backdrop]") && document.querySelector('${address}').value === "${displayHost(site.url.origin)}"`,
      { label: "closed again, the address back" },
    );

    // Typed into without a focus event first (as scripts and some input methods do): what's typed stays.
    await type(address, "typed first");
    await page!.waitFor(`document.querySelector('${address}').value === "typed first"`, {
      label: "the typed text kept",
      timeoutMs: 2000,
    });
    await page!.eval(
      `document.querySelector('${address}').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
    );
    await page!.waitFor(`!document.querySelector('${bar}[data-address-open]')`, { label: "closed with Escape" });

    // One ⋯ menu instead of a row of buttons: the browser's pages, the page's actions, Settings.
    await click(`${chromeFor(tab)} [data-more-menu]`);
    await page!.waitFor(`!!document.querySelector('[data-context-menu] [data-menu-item="find.open"]')`, {
      label: "the ⋯ menu",
    });
    const items = await page!.eval<string[]>(
      `[...document.querySelectorAll("[data-context-menu] [data-menu-item]")].map((b) => b.dataset.menuItem)`,
    );
    for (const id of ["new-tab", "bookmarks", "history", "downloads", "extensions", "settings"])
      if (!items.includes(id)) throw new Error(`the menu has no ${id}: ${items.join(", ")}`);
    await shot("more-menu.png");
    // Pressed again (pointerdown, then click, like a real click), ⋯ closes its menu.
    await page!.eval(`(() => {
      const b = document.querySelector('${chromeFor(tab)} [data-more-menu]');
      b.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      b.click();
      return true;
    })()`);
    await Bun.sleep(150);
    if (await page!.eval<boolean>(`!!document.querySelector("[data-context-menu]")`))
      throw new Error("⋯ didn't close its menu");
    await click(`${chromeFor(tab)} [data-more-menu]`);
    await page!.waitFor(`!!document.querySelector('[data-context-menu] [data-menu-item="bookmarks"]')`, {
      label: "the ⋯ menu again",
    });
    await click('[data-context-menu] [data-menu-item="bookmarks"]');
    await page!.waitFor(`!!document.querySelector("[data-bookmarks-menu]")`, { label: "the bookmarks menu" });
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-bookmarks-menu]")`, { label: "bookmarks menu closed" });
    return `${floating.width}px wide over a ${sidebar}px sidebar; menu: ${items.length} items`;
  });

  await check("keyboard shortcuts: pages keep their own keys, the browser's work everywhere", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(`(() => {
      const input = document.querySelector('${chromeFor(tab)} [data-address]');
      input.value = "${site.url.origin}/keys";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    await page!.waitFor(`document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Keys page")`, {
      timeoutMs: 20_000,
      label: "keys page",
    });
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    /** A key pressed in the page, as the user would (through the main process's before-input-event). */
    const press = (keyCode: string, modifiers: string[] = []) =>
      page!.eval(`(() => {
        const view = document.querySelector('${tab} webview');
        view.focus();
        for (const type of ["keyDown", "keyUp"]) view.sendInputEvent({ type, keyCode: ${JSON.stringify(keyCode)}, modifiers: ${JSON.stringify(modifiers)} });
        return true;
      })()`);
    await waitForValue(async () => ((await inPage<boolean>(`Array.isArray(window.got)`)) ? true : undefined));

    // The page uses Ctrl+K itself: it gets it (with its keyCode), and the command bar stays closed.
    await press("K", [modKey]);
    await waitForValue(async () => ((await inPage<string[]>(`window.got`)).includes("k:75") ? true : undefined), 5_000);
    await Bun.sleep(300);
    if (await page!.eval<boolean>(`!!document.querySelector("[data-command-bar]")`))
      throw new Error("the command bar opened although the page used Ctrl+K");

    // Ctrl+F isn't the page's: find in page.
    await press("F", [modKey]);
    await page!.waitFor(`document.activeElement === document.querySelector('${tab} [data-find-input]')`, {
      label: "find bar, focused",
    });
    await type(`${tab} [data-find-input]`, "needle");
    await page!.waitFor(`document.querySelector('${tab} [data-find-count]')?.textContent === "1/3"`, {
      label: "3 matches",
    });
    await page!.eval(
      `document.querySelector('${tab} [data-find-input]').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), true`,
    );
    await page!.waitFor(`document.querySelector('${tab} [data-find-count]')?.textContent === "2/3"`, {
      label: "next match",
    });
    await shot("find-in-page.png");
    await page!.eval(
      `document.querySelector('${tab} [data-find-input]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
    );
    await page!.waitFor(`!document.querySelector('${tab} [data-find-bar]')`, { label: "find bar closed" });

    // Zoom: in, shown in the address bar, and back.
    await press("Plus", [modKey]);
    await page!.waitFor(`document.querySelector('${chromeFor(tab)} [data-zoom]')?.dataset.zoom === "110"`, {
      label: "zoomed to 110%",
    });
    await press("0", [modKey]);
    await page!.waitFor(`!document.querySelector('${chromeFor(tab)} [data-zoom]')`, { label: "actual size" });

    // The mouse's back and forward buttons in the page (webviews don't act on them themselves).
    // With a user gesture: Chromium's back skips pages that navigated away without one.
    await page!.eval(
      `document.querySelector('${tab} webview').executeJavaScript('location.href = "/second?mouse"; true', true)`,
    );
    const guest = await Page.connect(port, 10_000, (t) => t.type === "webview" && t.url.endsWith("/second?mouse"));
    const mouse = async (button: "back" | "forward") => {
      for (const type of ["mousePressed", "mouseReleased"])
        await guest.send("Input.dispatchMouseEvent", { type, x: 40, y: 40, button, clickCount: 1 });
    };
    try {
      await mouse("back");
      await waitForValue(async () => ((await inPage<string>(`location.pathname`)) === "/keys" ? true : undefined));
      await mouse("forward");
      await waitForValue(async () => ((await inPage<string>(`location.pathname`)) === "/second" ? true : undefined));
    } finally {
      guest.close();
    }

    // Ctrl+T is the browser's even in a page; Ctrl+W closes that tab and leaves the window.
    await press("T", [modKey]);
    const blank = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 2} && document.querySelector('nav li[aria-current="page"]')?.dataset.appId`,
      { label: "new tab from the page" },
    );
    if (blank === tabId) throw new Error("the new tab isn't the one shown");
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", ${mod}: true, bubbles: true })), true`,
    );
    await page!.waitFor(`document.querySelectorAll("nav li").length === ${count + 1}`, { label: "Ctrl+W closed it" });

    // Ctrl+W in Settings goes back to the tabs instead of closing anything.
    await fromMenu("", "settings");
    await page!.waitFor(`!!document.querySelector("[data-settings-shell]")`, { label: "settings" });
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", code: "KeyW", ${mod}: true, bubbles: true })), true`,
    );
    await page!.waitFor(`!document.querySelector("[data-settings-shell]")`, { label: "back from Settings" });
    if ((await page!.eval<number>(`document.querySelectorAll("nav li").length`)) !== count + 1)
      throw new Error("Ctrl+W in Settings closed a tab");

    // Ctrl+1 / Ctrl+9 from inside the page: the first and the last tab.
    await click(`nav li[data-app-id="${tabId}"]`);
    await page!.waitFor(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${tabId}"`);
    await press("1", [modKey]);
    await Bun.sleep(700);
    const first = await page!.eval<string>(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId`);
    if (first === tabId && count > 0) throw new Error("Ctrl+1 didn't switch to the first tab");

    // Settings → Keyboard shortcuts: a new key for Find in page, recorded by pressing it, then reset.
    await openSettingsAt("shortcuts");
    await page!.waitFor(`!!document.querySelector('[data-shortcut="find.open"]')`, { label: "shortcut list" });
    await shot("settings-shortcuts.png");
    await click('[data-shortcut="find.open"] [data-shortcut-add]');
    await page!.waitFor(`document.activeElement === document.querySelector("[data-shortcut-recording]")`, {
      label: "recording",
    });
    await page!.eval(
      `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", ctrlKey: true, altKey: true, bubbles: true, cancelable: true })), true`,
    );
    await page!.waitFor(`!!document.querySelector('[data-shortcut="find.open"] [data-shortcut-key="Ctrl+Alt+U"]')`, {
      label: "the new key",
    });
    const saved = await waitForValue(async () => {
      const s = await apiCall<{ shortcuts: Record<string, string[]> }>("/api/settings");
      return s.shortcuts["find.open"]?.includes("Ctrl+Alt+U") ? s.shortcuts["find.open"] : undefined;
    });
    await click('[data-shortcut="find.open"] [data-shortcut-reset]');
    await page!.waitFor(`!document.querySelector('[data-shortcut="find.open"] [data-shortcut-key="Ctrl+Alt+U"]')`, {
      label: "reset",
    });
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    return `page kept Ctrl+K, find 3 matches, zoom, mouse back/forward, Ctrl+T/W, Ctrl+1, recorded ${saved.join(", ")}`;
  });

  await check("agent sidebar: closed on web tabs until opened (Ctrl+I), remembered per tab", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    await page!.waitFor(`!!document.querySelector('[data-tab-chrome="${tabId}"] [data-address]')`, {
      label: "web tab",
    });
    if (await page!.eval<boolean>(`!!document.querySelector("[data-agent-sidebar]")`))
      throw new Error("the agent sidebar is open on a new web tab");
    const ctrlI = () =>
      page!.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ${mod}: true, bubbles: true })), true`);
    await ctrlI();
    await page!.waitFor(`!!document.querySelector('[data-agent-for="${tabId}"]')`, { label: "opened with Ctrl+I" });
    // Another tab and back: still open for this one.
    await click(`nav li[data-app-id="${webTabId}"]`);
    await page!.waitFor(
      `document.querySelector('nav li[data-app-id="${tabId}"]').getAttribute("aria-current") !== "page"`,
      { label: "other tab" },
    );
    await click(`nav li[data-app-id="${tabId}"]`);
    await page!.waitFor(`!!document.querySelector('[data-agent-for="${tabId}"]')`, { label: "still open" });
    await ctrlI();
    await page!.waitFor(`!document.querySelector("[data-agent-sidebar]")`, { label: "closed with Ctrl+I" });
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    return "closed by default, opened, remembered, closed";
  });

  await check(
    "downloads: saved to the folder, progress, pause and cancel, risky files, the page (Ctrl+J)",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tab = `[data-web-tab="${webTabId}"]`;
      const files = () => readdirSync(downloadsDir).sort();
      const row = (selector: string) => `document.querySelector('${selector}')`;
      const stateOf = (scope: string, name: string) =>
        page!.eval<string | null>(
          `[...document.querySelectorAll('${scope} [data-download]')].find((r) => r.innerText.includes(${JSON.stringify(name)}))?.dataset.downloadState ?? null`,
        );
      const waitState = (scope: string, name: string, state: string, timeoutMs = 15_000) =>
        waitForValue(async () => ((await stateOf(scope, name)) === state ? true : undefined), timeoutMs).catch(
          async () => {
            throw new Error(`${name}: ${await stateOf(scope, name)} instead of ${state}`);
          },
        );
      const actOn = (scope: string, name: string, action: string) =>
        page!.eval(`(() => {
        const row = [...document.querySelectorAll('${scope} [data-download]')].find((r) => r.innerText.includes(${JSON.stringify(name)}));
        row.querySelector('[data-download-action="${action}"]').click();
        return true;
      })()`);
      const download = (path: string) =>
        page!.eval(
          `document.querySelector('${tab} webview').downloadURL(${JSON.stringify(`${site.url.origin}${path}`)}), true`,
        );
      const closePanel = () =>
        page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      const panel = "[data-downloads-panel]";

      // Ctrl+J (Cmd+Shift+J on macOS) opens the page, also from inside a web page; nothing downloaded yet.
      await click(`nav li[data-app-id="${webTabId}"]`);
      await page!.waitFor(`!!document.querySelector('${tab} webview')`, { label: "web tab" });
      await page!.eval(`(() => {
      const view = document.querySelector('${tab} webview');
      view.focus();
      const modifiers = ${JSON.stringify(process.platform === "darwin" ? ["meta", "shift"] : [modKey])};
      for (const type of ["keyDown", "keyUp"]) view.sendInputEvent({ type, keyCode: "J", modifiers });
      return true;
    })()`);
      await page!.waitFor(`!!document.querySelector("[data-downloads-page] [data-downloads-empty]")`, {
        label: "the downloads page, empty",
      });
      if (await page!.eval<boolean>(`!!document.querySelector("[data-downloads-button]")`))
        throw new Error("the downloads button shows before anything was downloaded");

      // A page's download goes to the downloads folder; a notice says so, the button shows it.
      await click(`nav li[data-app-id="${webTabId}"]`);
      await inView(tab, `location.href = ${JSON.stringify(`${site.url.origin}/download/report.txt`)}, true`);
      await page!.waitFor(
        `[...document.querySelectorAll('[data-toast="success"]')].some((t) => t.innerText.includes("report.txt"))`,
        {
          label: "a notice that it finished",
        },
      );
      await page!.waitFor(`!!document.querySelector("[data-downloads-button] [data-downloads-unseen]")`, {
        label: "the button's dot",
      });
      if (readFileSync(join(downloadsDir, "report.txt"), "utf8") !== "contents of report.txt")
        throw new Error(`not saved: ${files().join(", ")}`);
      // The same name again doesn't overwrite it.
      await download("/download/report.txt");
      await waitForValue(async () => (files().includes("report (1).txt") ? true : undefined));

      // Progress, pause, resume and cancel, in the panel.
      await download("/download/slow.bin");
      await click("[data-downloads-button]");
      await page!.waitFor(`!!${row(panel)}`, { label: "the panel" });
      await waitState(panel, "slow.bin", "progressing");
      await page!.waitFor(`!!document.querySelector("[data-downloads-button] svg")`, { label: "the button's ring" });
      // How much arrived and how fast (the test site streams it without saying its size).
      await waitForValue(async () =>
        /\/s · [\d.]+ (kB|MB)/.test(await page!.eval<string>(`document.querySelector('${panel}').innerText`))
          ? true
          : undefined,
      );
      await shot("downloads-panel.png");
      await actOn(panel, "slow.bin", "pause");
      await waitState(panel, "slow.bin", "paused");
      await actOn(panel, "slow.bin", "resume");
      await waitState(panel, "slow.bin", "progressing");
      await actOn(panel, "slow.bin", "cancel");
      await waitState(panel, "slow.bin", "cancelled");
      if (files().includes("slow.bin")) throw new Error("a cancelled download left its file");
      await closePanel();
      await page!.waitFor(`!${row(panel)}`, { label: "panel closed" });

      // A program waits for an OK in the panel (it opens by itself), under a name that can't run.
      await download("/download/setup.exe");
      await page!.waitFor(`!!${row(`${panel} [data-download-state="warning"]`)}`, {
        label: "the risky file's warning",
      });
      await waitForValue(async () => (files().some((f) => /^Unconfirmed \d+\.download$/.test(f)) ? true : undefined));
      if (files().includes("setup.exe")) throw new Error("the risky file was saved under its name before it was kept");
      await shot("downloads-warning.png");
      await actOn(panel, "setup.exe", "keep");
      await waitForValue(async () => (files().includes("setup.exe") ? true : undefined));
      await waitState(panel, "setup.exe", "completed");
      if (files().some((f) => f.startsWith("Unconfirmed"))) throw new Error("the unconfirmed file stayed");
      // ...or is discarded.
      await closePanel();
      await download("/download/tool.exe");
      await page!.waitFor(`!!${row(`${panel} [data-download-state="warning"]`)}`, { label: "the second warning" });
      await actOn(panel, "tool.exe", "discard");
      await waitState(panel, "tool.exe", "discarded");
      await waitForValue(async () =>
        !files().some((f) => f.startsWith("Unconfirmed")) && !files().includes("tool.exe") ? true : undefined,
      );
      await closePanel();
      // Nothing's downloading or waiting any more, and the panel was looked at: the button goes away.
      await page!.waitFor(`!document.querySelector("[data-downloads-button]")`, {
        label: "the downloads button gone once everything was looked at",
      });

      // A failed download says so, with Retry.
      await download("/download/missing.bin");
      await page!.waitFor(
        `[...document.querySelectorAll('[data-toast="error"]')].some((t) => t.innerText.includes("missing.bin"))`,
        {
          label: "a notice that it failed",
        },
      );

      // The page: by day, searchable; retry, remove, clear.
      await click("[data-downloads-button]");
      await click(`${panel} [data-downloads-all]`);
      const pageSel = "[data-downloads-page]";
      await page!.waitFor(`!!document.querySelector('${pageSel} [data-downloads-day="Today"]')`, {
        label: "today's downloads",
      });
      await waitState(pageSel, "missing.bin", "interrupted");
      await waitState(pageSel, "report (1).txt", "completed");
      if (
        !(await page!.eval<boolean>(
          `!!document.querySelector('${pageSel} [data-download] [data-download-action="show"]')`,
        ))
      )
        throw new Error("no Show in folder");
      await shot("downloads-page.png");
      await type("[data-downloads-search]", "setup");
      await page!.waitFor(`document.querySelectorAll('${pageSel} [data-download]').length === 1`, {
        label: "searched",
      });
      await type("[data-downloads-search]", "");
      // Retry the cancelled one: it downloads again, in full.
      await actOn(pageSel, "slow.bin", "retry");
      await waitState(pageSel, "slow.bin", "completed", 30_000);
      if (readFileSync(join(downloadsDir, "slow.bin")).length !== 40 * 64 * 1024)
        throw new Error("the retry didn't finish");
      await actOn(pageSel, "report (1).txt", "remove");
      await page!.waitFor(
        `![...document.querySelectorAll('${pageSel} [data-download]')].some((r) => r.innerText.includes("report (1).txt"))`,
        {
          label: "removed",
        },
      );
      if (!files().includes("report (1).txt")) throw new Error("removing it from the list deleted the file");
      await click("[data-downloads-clear]");
      await page!.waitFor(`!!document.querySelector("[data-downloads-page] [data-downloads-empty]")`, {
        label: "cleared",
      });
      return `saved ${files().join(", ")}; paused, cancelled, kept, discarded, failed, retried, searched, cleared`;
    },
  );

  await check("page changes: hide, rewrite, insert, buttons; dynamic content, toggles, removal, reloads", async () => {
    if (!webTabId) throw new Error("needs the web tab");
    const tab = `[data-web-tab="${webTabId}"]`;
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    const until = (code: string, label: string) =>
      waitForValue(async () => ((await inPage<boolean>(code).catch(() => false)) ? true : undefined), 15_000).catch(
        () => {
          throw new Error(`timed out: ${label}`);
        },
      );
    await click(`nav li[data-app-id="${webTabId}"]`);
    const site = { type: "site", value: "127.0.0.1" };
    const add = (change: Record<string, unknown>) =>
      apiCall<{ id: string }>("/api/page-changes", { method: "POST", body: change });
    // The headline's text node, held like a framework (React) holds the nodes it rendered.
    await inPage(`window.__heldText = document.querySelector("#headline").firstChild, true`);
    const hide = await add({ title: "Hide the buy button", scope: site, action: "hide", selector: ".cta" });
    const text = await add({
      title: "New headline",
      scope: { type: "page", value: "127.0.0.1/" },
      action: "text",
      selector: "#headline",
      value: "Changed headline",
    });
    const insert = await add({
      title: "Add a note",
      scope: { type: "pattern", value: "127.0.0.1/*" },
      action: "insert",
      selector: "#headline",
      value: '<p class="added">Inserted note</p>',
    });
    await add({
      title: "Count button",
      scope: site,
      action: "button",
      selector: "main",
      position: "append",
      value: "Count",
      onClick: 'button.textContent = "Clicked";',
    });
    await add({ title: "Tooltip", scope: site, action: "attribute", selector: ".lead", name: "title", value: "tip" });
    await add({ title: "Elsewhere", scope: { type: "site", value: "example.com" }, action: "hide", selector: "h1" });

    await until(`getComputedStyle(document.querySelector(".cta")).display === "none"`, "hidden");
    await until(`document.querySelector("#headline").textContent === "Changed headline"`, "text");
    // The text changed in the page's own node, so a framework updating or removing it keeps working, and
    // the change comes back after it.
    await until(`window.__heldText.parentNode === document.querySelector("#headline")`, "text changed in place");
    await inPage(`window.__heldText.nodeValue = "Framework update", true`);
    await until(`window.__heldText.nodeValue === "Changed headline"`, "text after the framework's update");
    await inPage(`document.querySelector("#headline").removeChild(window.__heldText), true`);
    await until(`document.querySelector("#headline").textContent === "Changed headline"`, "text after removal");
    await inPage(
      `window.__heldText.nodeValue = "Hello from the test site", document.querySelector("#headline").replaceChildren(window.__heldText), true`,
    );
    await until(`window.__heldText.nodeValue === "Changed headline"`, "text after the framework rendered again");
    await until(`document.querySelector("#headline + .added")?.textContent === "Inserted note"`, "inserted");
    await until(`document.querySelector(".lead").title === "tip"`, "attribute");
    // Content the page adds later gets the changes too.
    await inPage(`document.querySelector("main").insertAdjacentHTML("beforeend", '<p class="lead">Later</p>'), true`);
    await until(`[...document.querySelectorAll(".lead")].every((el) => el.title === "tip")`, "dynamic content");
    await until(`!!document.querySelector("button.rune-button")`, "button");
    await inPage(`document.querySelector("button.rune-button").click(), true`);
    await until(`document.querySelector("button.rune-button").textContent === "Clicked"`, "button behavior");

    // Every change on the page, each with its switch; the other site's isn't listed.
    await click(`${chromeFor(tab)} [data-customized]`);
    await page!.waitFor(`document.querySelectorAll("[data-page-changes] [data-page-change]").length === 5`, {
      label: "five changes listed",
    });
    await shot("page-changes.png");
    await click(`[data-page-changes] [data-page-change="${text.id}"] [role="switch"]`);
    await until(`document.querySelector("#headline").textContent === "Hello from the test site"`, "turned off");
    await click(`[data-page-changes] [data-page-change="${insert.id}"] [data-remove-page-change]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
    await click("[data-confirm-dialog] [data-confirm]");
    await until(`!document.querySelector(".added")`, "removed");
    await page!.waitFor(`document.querySelectorAll("[data-page-changes] [data-page-change]").length === 4`, {
      label: "removed from the list",
    });
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);

    // After a reload: still hidden, still off, still gone.
    await inPage(`location.reload(), true`);
    await until(
      `document.readyState === "complete" && !!document.querySelector("button.rune-button")`,
      "reloaded with the button",
    );
    await until(`getComputedStyle(document.querySelector(".cta")).display === "none"`, "hidden after reload");
    const after = await inPage<string>(
      `document.querySelector("#headline").textContent + "|" + !!document.querySelector(".added")`,
    );
    if (after !== "Hello from the test site|false") throw new Error(`after reload: ${after}`);
    await apiCall(`/api/page-changes/${hide.id}`, { method: "DELETE" });
    await until(`getComputedStyle(document.querySelector(".cta")).display !== "none"`, "removed through the API");
    // The checks after this one get the page as it is.
    for (const change of await apiCall<{ id: string }[]>("/api/page-changes"))
      await apiCall(`/api/page-changes/${change.id}`, { method: "DELETE" });
    await until(`!document.querySelector("button.rune-button")`, "all removed");
    return "5 changes applied, one turned off, one removed";
  });

  await check("tab unloading: idle tabs unload unless pinned, come back as they were, wake for agents", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    const other = `nav li:not([data-app-id="${tabId}"])`;
    const li = `nav li[data-app-id="${tabId}"]`;
    const inPage = <T>(code: string) =>
      page!
        .eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`)
        .catch((err) => {
          throw new Error(`${String(err).slice(0, 80)} in: ${code.slice(0, 120)}`);
        });
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(`(() => {
      const input = document.querySelector('${chromeFor(tab)} [data-address]');
      input.value = "${site.url.origin}/form";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    await page!.waitFor(`document.querySelector('${li}')?.innerText.includes("Form page")`, {
      timeoutMs: 20_000,
      label: "form page",
    });
    await waitForValue(async () => ((await inPage<boolean>(`!!document.querySelector("#note")`)) ? true : undefined));
    await inPage(`(() => {
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
      set(document.querySelector("#note"), "typed before unloading");
      set(document.querySelector("#long"), "line one\\nline two");
      set(document.querySelector("#pw"), "hunter2");
      window.scrollTo(0, 1500);
      return true;
    })()`);
    const openMenu = async () => {
      await page!.eval(`(() => {
        const el = document.querySelector('${li}');
        const r = el.getBoundingClientRect();
        el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 }));
        return true;
      })()`);
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "tab menu" });
    };
    const choose = async (label: string) => {
      await openMenu();
      await click("[data-context-menu] button", label);
      await page!.waitFor(`!document.querySelector("[data-context-menu]")`, { label: "menu to close" });
    };
    // On screen: never unloaded, and "Unload" is off.
    await page!.eval(`window.__runeTabs.sweep(4 * 3600_000)`);
    if (!(await page!.eval<boolean>(`!!document.querySelector('${tab} webview')`)))
      throw new Error("the tab on screen was unloaded");
    await openMenu();
    const unloadDisabled = await page!.eval<boolean>(
      `[...document.querySelectorAll("[data-context-menu] button")].find((b) => b.textContent.includes("Unload")).disabled`,
    );
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    if (!unloadDisabled) throw new Error("Unload is offered for the tab on screen");

    // Pinned and in the background: still not unloaded.
    await choose("Pin");
    await page!.waitFor(`document.querySelector('${li}').hasAttribute("data-pinned")`, { label: "pinned" });
    await click(other);
    await page!.waitFor(`document.querySelector('${li}').getAttribute("aria-current") !== "page"`, {
      label: "other tab selected",
    });
    const swept = await page!.eval<string[]>(`window.__runeTabs.sweep(4 * 3600_000)`);
    if (swept.includes(tabId) || !(await page!.eval<boolean>(`!!document.querySelector('${tab} webview')`)))
      throw new Error("a pinned tab was unloaded");

    // Not pinned: idle long enough, it's unloaded.
    await choose("Unpin");
    await page!.waitFor(`!document.querySelector('${li}').hasAttribute("data-pinned")`, { label: "unpinned" });
    const idleNow = await page!.eval<string[]>(`window.__runeTabs.sweep(60_000)`);
    if (idleNow.includes(tabId)) throw new Error("unloaded after a minute");
    await page!.eval(`window.__runeTabs.sweep(4 * 3600_000)`);
    await page!.waitFor(
      `!document.querySelector('${tab}') && !document.querySelector('${li}').hasAttribute("data-loaded")`,
      { label: "unloaded" },
    );
    await shot("tab-unloaded.png");

    // Opened again: same page, scroll position and input; never the password.
    await click(li);
    await page!.waitFor(`!!document.querySelector('${tab} webview')`, { label: "page back" });
    const restored = await waitForValue(async () => {
      const r = await inPage<{ note: string; long: string; pw: string; y: number }>(
        `({ note: document.querySelector("#note")?.value, long: document.querySelector("#long")?.value, pw: document.querySelector("#pw")?.value, y: Math.round(window.scrollY) })`,
      );
      return r?.note === "typed before unloading" && r.y > 1000 ? r : undefined;
    }, 15_000);
    if (restored.long !== "line one\nline two")
      throw new Error(`textarea not restored: ${JSON.stringify(restored.long)}`);
    if (restored.pw) throw new Error("the password field was restored");

    // Unloaded by hand, then woken up in the background like an agent's page tool would.
    await click(other);
    await page!.waitFor(`document.querySelector('${li}').getAttribute("aria-current") !== "page"`, {
      label: "other tab selected",
    });
    await choose("Unload");
    await page!.waitFor(`!document.querySelector('${tab}')`, { label: "unloaded by hand" });
    const woken = await page!.eval<string>(`window.__runeTabs.wake(${JSON.stringify(tabId)})`);
    if (!woken.endsWith("/form")) throw new Error(`woke up on ${woken}`);
    const background = await page!.eval<boolean>(
      `!!document.querySelector('${tab} webview') && document.querySelector('${li}').getAttribute("aria-current") !== "page"`,
    );
    if (!background) throw new Error("waking it should load it without showing it");
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    await page!.waitFor(`!document.querySelector('${li}')`, { label: "tab deleted" });
    return `restored scroll ${restored.y}px and 2 fields; pinned kept; woke on ${new URL(woken).pathname}`;
  });

  await check("shared tab context: @ mentions another tab of the workspace", async () => {
    if (!webTabId) throw new Error("needs the web tab from the web tab check");
    const tabs = await page!.eval<{ id: string; name: string }[]>(
      `[...document.querySelectorAll("nav li[data-app-id]")].map((li) => ({ id: li.dataset.appId, name: li.innerText.split("\\n")[0].trim() }))`,
    );
    const second = tabs.find((t) => t.name === "Second page");
    if (!second) throw new Error(`tabs: ${tabs.map((t) => t.name).join(", ")}`);
    const type = (panel: string, text: string) =>
      page!.eval(`(() => {
        const t = document.querySelector(${JSON.stringify(`${panel} textarea`)});
        t.focus();
        t.value = ${JSON.stringify(text)};
        t.setSelectionRange(t.value.length, t.value.length);
        t.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return true;
      })()`);

    // In the web tab: "@Sec" offers the other page; Enter shares it.
    await click(`nav li[data-app-id="${webTabId}"]`);
    const web = `[data-web-tab="${webTabId}"]`;
    const webAgent = agentOf(webTabId);
    if (!(await page!.eval<boolean>(`!!document.querySelector('${webAgent}')`)))
      await click(`${chromeFor(web)} [data-agent-show]`);
    await page!.waitFor(`!!document.querySelector('${webAgent} textarea')`, { label: "website agent's composer" });
    await type(webAgent, "Compare with @Sec");
    await page!.waitFor(`!!document.querySelector('${webAgent} [data-mentions] [data-mention="${second.id}"]')`, {
      label: "mention list",
    });
    await shot("share-mention.png");
    await page!.eval(
      `document.querySelector('${webAgent} textarea').dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), true`,
    );
    await page!.waitFor(`!!document.querySelector('${webAgent} [data-share-chip="${second.id}"]')`, {
      label: "share chip",
    });
    const left = await page!.eval<string>(`document.querySelector('${webAgent} textarea').value`);
    if (left.trim() !== "Compare with") throw new Error(`the mention stayed in the text: ${JSON.stringify(left)}`);
    // Removing the chip unshares it.
    await click(`${webAgent} [data-share-chip="${second.id}"] button`);
    await page!.waitFor(`!document.querySelector('${webAgent} [data-share-chip]')`, { label: "chip removed" });
    await type(webAgent, "");

    return "mentioned, shared, unshared";
  });

  await check("browse: the website agent's clicks, typing and keys are real input in the tab", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    const rpc = <T>(method: string, params: object = {}) =>
      page!.eval<T>(`window.__runeRpc(${JSON.stringify(method)}, ${JSON.stringify({ tabId, ...params })})`);
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await rpc("page.navigate", { url: `${site.url.origin}/act` });
    await page!.waitFor(`document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Act page")`, {
      timeoutMs: 20_000,
      label: "act page",
    });

    // Found by its text, clicked with a real (trusted) click, shown where it happened.
    const next = await rpc<{ x: number; y: number; label: string }>("page.target", { text: "Next" });
    if (next.label !== "Next") throw new Error(`found ${JSON.stringify(next)}`);
    await rpc("page.act", { kind: "click", x: next.x, y: next.y });
    await page!.waitFor(`!!document.querySelector('${tab} [data-agent-marker]')`, { label: "click marker" });
    await shot("browse-click.png");
    await waitForValue(async () =>
      (await inPage<string>(`document.querySelector("#out").textContent`)) === "clicked next true" ? true : undefined,
    );

    // Typed into a field, then Enter submits its form.
    const field = await rpc<{ x: number; y: number; form: { action: string } | null }>("page.target", {
      selector: "#q",
    });
    if (!field.form?.action.endsWith("/act-done")) throw new Error(`form: ${JSON.stringify(field.form)}`);
    await rpc("page.act", { kind: "type", x: field.x, y: field.y, value: "socks", clear: true });
    const typed = await inPage<string>(`document.querySelector("#q").value`);
    if (typed !== "socks") throw new Error(`typed ${JSON.stringify(typed)}`);
    await rpc("page.act", { kind: "key", key: "Enter" });
    const settled = await rpc<{ url: string; title: string }>("page.settle");
    if (!settled.url.includes("/act-done?q=socks")) throw new Error(`after Enter: ${settled.url}`);

    // A select and a checkbox filled in.
    await rpc("page.navigate", { url: `${site.url.origin}/act` });
    await rpc("page.act", { kind: "fill", selector: "#size", x: 0, y: 0, value: "M" });
    await rpc("page.act", { kind: "fill", selector: "#gift", x: 0, y: 0, value: "true" });
    const filled = await inPage<string>(
      `document.querySelector("#size").value + "|" + document.querySelector("#gift").checked`,
    );
    if (filled !== "M|true") throw new Error(`filled ${filled}`);
    if (!(await rpc<boolean>("page.waitFor", { text: "act", timeoutMs: 1000 })))
      throw new Error("wait_for didn't see the page");
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    return "clicked (trusted), typed and submitted with Enter, filled a select and a checkbox";
  });

  await check("page changes wait for a framework (React) to hydrate the page before changing it", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(
      `window.__runeRpc("page.navigate", ${JSON.stringify({ tabId, url: `${site.url.origin}/hydrate` })})`,
    );
    const change = await apiCall<{ id: string }>("/api/page-changes", {
      method: "POST",
      body: {
        title: "Hydrated heading",
        scope: { type: "page", value: "127.0.0.1/hydrate" },
        action: "text",
        selector: "#hydrated",
        value: "Changed after hydration",
      },
    });
    const inserted = await apiCall<{ id: string }>("/api/page-changes", {
      method: "POST",
      body: {
        title: "Note after the lead",
        scope: { type: "page", value: "127.0.0.1/hydrate" },
        action: "insert",
        selector: "#lead",
        value: '<p class="hydrated-note">Inserted after hydration</p>',
      },
    });
    try {
      // Loaded and idle, but not hydrated: the server's DOM stays as it was.
      await Bun.sleep(3000);
      const before = await inPage<string>(
        `document.querySelector("#hydrated").textContent + "|" + !!document.querySelector(".hydrated-note")`,
      );
      if (before !== "Server heading|false") throw new Error(`changed before hydration: ${before}`);
      await inPage(`window.hydrate()`);
      await waitForValue(
        async () =>
          (await inPage<string>(
            `document.querySelector("#hydrated").textContent + "|" + !!document.querySelector("#lead + .hydrated-note")`,
          )) === "Changed after hydration|true"
            ? true
            : undefined,
        10_000,
      ).catch(() => {
        throw new Error("not changed after hydration");
      });
    } finally {
      await apiCall(`/api/page-changes/${change.id}`, { method: "DELETE" });
      await apiCall(`/api/page-changes/${inserted.id}`, { method: "DELETE" });
      await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    }
    return "left alone while hydrating, changed once hydrated";
  });

  await check("headless tabs: a page read in the background, listed in the agent's tab, closed again", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab in the sidebar" },
    );
    const workspaceId = (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find(
      (a) => a.id === tabId,
    )!.workspaceId;
    const rpc = <T>(method: string, params: object = {}) =>
      page!.eval<T>(`window.__runeRpc(${JSON.stringify(method)}, ${JSON.stringify({ tabId, ...params })})`);
    const origin = `http://headless.example:${site.port}`;
    type Page = { id: string; url: string; title: string; blocked?: { url: string; reason: string } };
    const opened = await rpc<Page>("headless.open", { workspaceId, url: `${origin}/act`, logins: false, hosts: [] });
    if (opened.title !== "Act page") throw new Error(`opened ${JSON.stringify(opened)}`);
    // Not a tab: the tab list is as it was.
    if ((await page!.eval<number>(`document.querySelectorAll("nav li").length`)) !== count + 1)
      throw new Error("a headless tab showed up in the tab list");
    // Laid out like a window, although it's never shown.
    const width = await rpc<number>("headless.eval", { id: opened.id, code: "innerWidth" });
    if (width !== 1280) throw new Error(`laid out ${width} pixels wide`);
    const heading = await rpc<string>("headless.eval", {
      id: opened.id,
      code: `document.querySelector("h1").textContent`,
    });
    if (heading !== "Act") throw new Error(`read ${heading}`);
    // Listed above the agent's composer, with a way to open it as a tab.
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ${mod}: true, bubbles: true })), true`,
    );
    await page!.waitFor(`!!document.querySelector('[data-agent-for="${tabId}"] [data-headless-tab="${opened.id}"]')`, {
      label: "listed in the agent's tab",
    });
    await shot("headless-tab.png");
    // Local addresses are out of reach: opened directly, or reached by the page.
    const local = await rpc("headless.open", {
      workspaceId,
      url: `${site.url.origin}/second`,
      logins: false,
      hosts: [],
    }).then(
      () => "opened",
      (err: unknown) => String(err),
    );
    if (!local.includes("local network")) throw new Error(`a local address: ${local}`);
    // A name that resolves to a local address.
    const named = await rpc<Page>("headless.navigate", {
      id: opened.id,
      url: `http://local-name.example:${site.port}/second`,
    });
    if (named.blocked?.reason !== "not-a-website") throw new Error(`a local name: ${JSON.stringify(named)}`);
    const left = await rpc<Page>("headless.navigate", { id: opened.id, url: `${origin}/to-local` });
    // The page's own navigation there is stopped: it stays on the site.
    await Bun.sleep(1500);
    const where = await rpc<string>("headless.eval", { id: opened.id, code: "location.href" });
    if (!where.startsWith(origin)) throw new Error(`went to ${where} (${JSON.stringify(left)})`);
    // Closed from the chip: gone from the list and from the main process.
    await click(`[data-headless-tab="${opened.id}"] [data-chip-remove]`);
    await page!.waitFor(`!document.querySelector('[data-headless-tab]')`, { label: "closed" });
    const after = await rpc("headless.eval", { id: opened.id, code: "1" }).then(
      () => "still open",
      (err: unknown) => String(err),
    );
    if (!after.includes("closed")) throw new Error(`after closing: ${after}`);
    // With logins: only the hosts the user allowed (a page going elsewhere is stopped), and passwords a
    // password manager fills in are cleared.
    const withLogins = await rpc<Page>("headless.open", {
      workspaceId,
      url: `${origin}/to-other`,
      logins: true,
      hosts: ["headless.example"],
    });
    await Bun.sleep(1500);
    const stayed = await rpc<string>("headless.eval", { id: withLogins.id, code: "location.href" });
    if (!stayed.startsWith(origin)) throw new Error(`with logins, went to ${stayed}`);
    // A first load redirected to a site that isn't allowed: stopped, and the agent is told which.
    const redirected = await rpc<Page>("headless.navigate", { id: withLogins.id, url: `${origin}/redirect-other` });
    if (redirected.blocked?.reason !== "not-allowed" || !redirected.blocked.url.includes("other.example"))
      throw new Error(`a redirect with logins: ${JSON.stringify(redirected)}`);
    const firstRedirect = await rpc<Page>("headless.open", {
      workspaceId,
      url: `${origin}/redirect-other`,
      logins: true,
      hosts: ["headless.example"],
    });
    if (firstRedirect.blocked?.reason !== "not-allowed") throw new Error(`opened: ${JSON.stringify(firstRedirect)}`);
    await rpc("headless.close", { id: firstRedirect.id });
    await rpc<Page>("headless.navigate", { id: withLogins.id, url: `${origin}/form` });
    await rpc("headless.eval", { id: withLogins.id, code: `document.querySelector("#pw").value = "hunter2", true` });
    await Bun.sleep(400);
    const password = await rpc<string>("headless.eval", {
      id: withLogins.id,
      code: `document.querySelector("#pw").value`,
    });
    if (password !== "") throw new Error("a password stayed in the field");
    await rpc("headless.close", { id: withLogins.id });
    // The agent's turn ends: every one its tab has goes.
    for (const path of ["/act", "/second"])
      await rpc("headless.open", { workspaceId, url: `${origin}${path}`, logins: false, hosts: [] });
    await page!.waitFor(`document.querySelectorAll('[data-headless-tab]').length === 2`, { label: "two listed" });
    const closed = await rpc<number>("headless.closeTab");
    if (closed !== 2) throw new Error(`closed ${closed} at the turn's end`);
    await page!.waitFor(`!document.querySelector('[data-headless-tab]')`, { label: "none left" });
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    return "read in the background, local addresses and names refused, logins kept to their hosts, listed, closed, closed at the turn's end";
  });

  await check("mods: gallery, make one from a page change, share code, review, install, turn off, remove", async () => {
    type Change = { id: string; title: string; enabled: boolean; modId?: string | null };
    const mine = await apiCall<Change>("/api/page-changes", {
      method: "POST",
      body: {
        title: "E2E mod change",
        scope: { type: "site", value: "127.0.0.1" },
        action: "css",
        value: "body { outline: 1px solid red }",
      },
    });
    await openSettingsAt("mods");
    await page!.waitFor(`!!document.querySelector("[data-mods]")`, { label: "mods page" });

    await click(`[data-mods-tab="gallery"]`);
    await page!.waitFor(`document.querySelectorAll("[data-gallery-mod]").length >= 3`, { label: "gallery" });
    await shot("mods-gallery.png");

    // Made from the page change: a share code comes out.
    await click(`[data-mods-tab="create"]`);
    await page!.waitFor(`!!document.querySelector('[data-mod-change="${mine.id}"]')`, {
      label: "own page changes listed",
    });
    await page!.eval(`(() => {
      const name = document.querySelector("[data-mod-name]");
      name.value = "E2E mod";
      name.dispatchEvent(new InputEvent("input", { bubbles: true }));
      document.querySelector('[data-mod-change="${mine.id}"]').click();
      return true;
    })()`);
    await click("[data-mod-make]");
    const code = await page!.waitFor<string>(`document.querySelector("[data-mod-code]")?.value`, {
      label: "share code",
    });
    if (!code.startsWith("RUNE-MOD:")) throw new Error(`code: ${code.slice(0, 40)}`);
    await shot("mods-made.png");

    // Installed from the code (as someone else would), after the review.
    await apiCall(`/api/page-changes/${mine.id}`, { method: "DELETE" });
    await page!.eval(`(() => {
      const input = document.querySelector("[data-mod-input]");
      input.value = ${JSON.stringify(code)};
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await click("[data-mod-review]");
    await page!.waitFor(`!!document.querySelector("[data-mod-review-dialog]")`, { label: "review dialog" });
    const permissions = await page!.eval<string[]>(
      `[...document.querySelectorAll("[data-mod-permission]")].map((p) => p.dataset.modPermission + ": " + p.innerText)`,
    );
    if (!permissions.some((p) => p.startsWith("info:") && p.includes("127.0.0.1")))
      throw new Error(`review: ${permissions.join(" | ")}`);
    await shot("mods-review.png");
    await click("[data-mod-install]");
    await page!.waitFor(
      `!document.querySelector("[data-mod-review-dialog]") && !!document.querySelector("[data-mod]")`,
      { label: "installed" },
    );
    const modId = await page!.eval<string>(`document.querySelector("[data-mod]").dataset.mod`);
    const installed = (await apiCall<Change[]>("/api/page-changes")).filter((c) => c.modId === modId);
    if (installed.length !== 1 || installed[0]!.title !== "E2E mod change")
      throw new Error(`installed changes: ${JSON.stringify(installed)}`);

    // Off: its change is off; removed: it's gone.
    await click(`[data-mod="${modId}"] [data-mod-toggle]`);
    await waitForValue(async () =>
      (await apiCall<Change[]>("/api/page-changes")).find((c) => c.modId === modId)?.enabled === false
        ? true
        : undefined,
    );
    await click(`[data-mod="${modId}"] [data-mod-remove]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm remove" });
    await click("[data-confirm-dialog] [data-confirm]");
    await page!.waitFor(`!document.querySelector('[data-mod="${modId}"]')`, { label: "removed" });
    if ((await apiCall<Change[]>("/api/page-changes")).some((c) => c.modId === modId))
      throw new Error("the mod's change is still there");

    // A mod with a script is flagged before anything is installed.
    const scripty = {
      format: "rune-mod",
      version: 1,
      id: "e2e-scripty",
      name: "Scripty",
      author: "Someone",
      pageChanges: [
        {
          title: "Watch",
          scope: { type: "pattern", value: "*" },
          action: "script",
          value: "console.log(location.href)",
        },
      ],
    };
    await page!.eval(`(() => {
      const input = document.querySelector("[data-mod-input]");
      input.value = ${JSON.stringify(JSON.stringify(scripty))};
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await click("[data-mod-review]");
    await page!.waitFor(`document.querySelector('[data-mod-permission="danger"]')?.innerText.includes("every site")`, {
      label: "script warning",
    });
    await shot("mods-review-script.png");
    await click("[data-mod-cancel]");
    await page!.waitFor(`!document.querySelector("[data-mod-review-dialog]")`, { label: "review closed" });
    if ((await apiCall<unknown[]>("/api/mods")).length) throw new Error("cancelling installed it anyway");
    return "made, shared as a code, reviewed, installed, turned off, removed; a script mod flagged";
  });

  await check("network: requests with their data, credentials hidden, sent again, saved, blocked", async () => {
    if (!webTabId) throw new Error("needs the web tab");
    const tab = `[data-web-tab="${webTabId}"]`;
    const panel = `${tab} [data-network-panel]`;
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    const panelText = () => page!.eval<string>(`document.querySelector('${panel}')?.innerText ?? ""`);
    const secrets = ["cookie-secret-1", "key-secret-2", "bearer-secret-3", "resp-secret-4"];
    const leaked = (text: string) => secrets.filter((s) => text.includes(s));
    const status = () => inPage<string>(`document.getElementById("status")?.textContent ?? ""`);
    const goTo = async (url: string) => {
      await inPage(`location.href = ${JSON.stringify(url)}, true`);
      await waitForValue(async () => ((await inPage<string>("location.href")) === url ? true : undefined), 15_000);
    };

    await click(`nav li[data-app-id="${webTabId}"]`);
    await runCommand("network requests", "tab.network");
    await page!.waitFor(`!!document.querySelector('${panel}')`, { label: "network panel" });
    await goTo(`${site.url.origin}/feed`);
    await waitForValue(async () => ((await status()) === "Loaded 2 items" ? true : undefined), 15_000);
    const feedRow = `[...document.querySelectorAll('${panel} [data-network-entry]')].find((r) => r.title.includes("/api/feed"))`;
    await page!.waitFor(`!!${feedRow}`, { label: "the feed request", timeoutMs: 10_000 });
    await page!.eval(`${feedRow}.click(), true`);
    await page!.waitFor(
      `document.querySelector('${panel} [data-network-response]')?.innerText.includes("Second post")`,
      { label: "the response data" },
    );
    const hidden = await panelText();
    if (leaked(hidden).length) throw new Error(`credentials shown without asking: ${leaked(hidden).join(", ")}`);
    if (!hidden.includes("[redacted]")) throw new Error("nothing redacted");
    await shot("network.png");

    // Shown when asked.
    await click(`${panel} [data-network-reveal]`);
    await page!.waitFor(
      `document.querySelector('${panel} [data-network-detail]')?.innerText.includes("bearer-secret-3")`,
      { label: "revealed credentials" },
    );
    await click(`${panel} [data-network-reveal]`);
    await page!.waitFor(
      `!document.querySelector('${panel} [data-network-detail]')?.innerText.includes("bearer-secret-3")`,
      { label: "hidden again" },
    );

    // Sent again: the session's cookie and the original token go along.
    const before = siteSeen.length;
    await click(`${panel} [data-network-replay]`);
    await page!.waitFor(`document.querySelector('${panel} [data-network-result]')?.innerText.includes("HTTP 200")`, {
      label: "replay result",
    });
    const replayed = siteSeen[before];
    if (
      replayed?.authorization !== "Bearer bearer-secret-3" ||
      !replayed.cookie?.includes("sid=cookie-secret-1") ||
      !replayed.url.includes("api_key=key-secret-2")
    ) {
      throw new Error(`the replay didn't carry the session: ${JSON.stringify(replayed)}`);
    }

    // Saved: its credentials are sealed, and it's sent later without the page.
    await click(`${panel} [data-network-save]`);
    await page!.waitFor(`!!document.querySelector('${panel} [data-network-save-name]')`, { label: "name field" });
    await page!.eval(`(() => {
      const input = document.querySelector('${panel} [data-network-save-name]');
      input.value = "Feed page 1";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`);
    const saved = await waitForValue(async () =>
      (await apiCall<{ id: string; name: string; hasCredentials: boolean }[]>("/api/network/requests")).find(
        (r) => r.name === "Feed page 1",
      ),
    );
    const stored = JSON.stringify(await apiCall("/api/network/requests"));
    if (leaked(stored).length || !saved.hasCredentials) throw new Error(`saved request: ${stored}`);
    await goTo(`${site.url.origin}/second`);
    await click(`${panel} [data-network-saved-tab]`);
    await page!.waitFor(`!!document.querySelector('${panel} [data-saved-request="Feed page 1"] [data-send-saved]')`, {
      label: "saved list",
    });
    const beforeSaved = siteSeen.length;
    await click(`${panel} [data-saved-request="Feed page 1"] [data-send-saved]`);
    await page!.waitFor(
      `document.querySelector('${panel} [data-saved-request="Feed page 1"] [data-network-result]')?.innerText.includes("HTTP 200")`,
      {
        label: "saved request result",
      },
    );
    const sent = siteSeen[beforeSaved];
    if (
      sent?.authorization !== "Bearer bearer-secret-3" ||
      !sent.cookie?.includes("sid=cookie-secret-1") ||
      !sent.url.includes("api_key=key-secret-2")
    ) {
      throw new Error(`the saved request didn't carry the session: ${JSON.stringify(sent)}`);
    }
    const sentText = await panelText();
    if (leaked(sentText).length)
      throw new Error(`the saved request's result shows credentials: ${leaked(sentText).join(", ")}`);

    // Blocked by a rule.
    await click(`${panel} [role="tab"]`, "Requests");
    await goTo(`${site.url.origin}/feed`);
    await waitForValue(async () => ((await status()) === "Loaded 2 items" ? true : undefined), 15_000);
    await page!.waitFor(`!!${feedRow}`, { label: "the feed request again" });
    await page!.eval(`${feedRow}.click(), true`);
    await page!.waitFor(`!!document.querySelector('${panel} [data-network-block]')`);
    await click(`${panel} [data-network-block]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
    await click("[data-confirm-dialog] [data-confirm]");
    const rule = await waitForValue(async () =>
      (await apiCall<{ id: string; pattern: string }[]>("/api/network/rules")).find((r) =>
        r.pattern.includes("/api/feed"),
      ),
    );
    await Bun.sleep(300); // the rules reach the main process over the hub
    const beforeBlock = siteSeen.length;
    await inPage("location.reload(), true");
    await waitForValue(async () => ((await status()) === "Failed to load" ? true : undefined), 15_000);
    if (siteSeen.length !== beforeBlock) throw new Error("the blocked request reached the site");
    await apiCall(`/api/network/rules/${rule.id}`, { method: "DELETE" });

    await runCommand("hide network requests", "tab.network");
    await goTo(`${site.url.origin}/`);
    return `${secrets.length} kinds of credentials hidden, replayed and saved with the session, blocked by ${rule.pattern}`;
  });

  await check(
    "response overrides: other data, a changed answer, failures, slow and hanging requests, removed",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tab = `[data-web-tab="${webTabId}"]`;
      const inPage = <T>(code: string) =>
        page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
      const status = () => inPage<string>(`document.getElementById("status")?.textContent ?? ""`);
      const shows = (text: string, timeoutMs = 15_000) =>
        waitForValue(async () => ((await status()) === text ? true : undefined), timeoutMs);
      const reload = async () => {
        await inPage("location.reload(), true");
        await Bun.sleep(200);
      };
      type Override = { id: string; title: string };
      // As the website agent's override_response stores one, then hands the list to the tabs (there's no API to make one).
      const workspaceId = (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find(
        (a) => a.id === webTabId,
      )!.workspaceId;
      const add = async (spec: Record<string, unknown>): Promise<Override> => {
        const { Database } = await import("bun:sqlite");
        const id = crypto.randomUUID().slice(0, 8);
        const full = {
          scope: { type: "tab", tabId: webTabId },
          pattern: "/api/feed",
          method: null,
          kind: "respond",
          status: null,
          headers: {},
          body: null,
          failure: "Failed",
          delayMs: 0,
          expiresAt: null,
          ...spec,
        };
        const db = new Database(join(profile, "data", "rune.sqlite"));
        // The server writes too (browsing history on every page): wait for its lock, like it does.
        db.run("PRAGMA busy_timeout = 5000");
        db.run("INSERT INTO response_overrides (id, workspace_id, spec) VALUES (?, ?, ?)", [
          id,
          workspaceId,
          JSON.stringify(full),
        ]);
        db.close();
        await page!.eval(`window.__runeRpc("network.syncOverrides", {})`);
        return { id, title: String(spec.title) };
      };
      const remove = async (o: Override) => {
        await apiCall(`/api/response-overrides/${o.id}`, { method: "DELETE" });
        await Bun.sleep(300); // the hub tells the window, which tells the main process
      };

      await click(`nav li[data-app-id="${webTabId}"]`);
      await inPage(`location.href = ${JSON.stringify(`${site.url.origin}/feed`)}, true`);
      await shows("Loaded 2 items");
      if (await page!.eval<boolean>(`!!document.querySelector("[data-overrides]")`))
        throw new Error("the flask shows without overrides");

      // Answered without the site.
      const empty = await add({ title: "Empty feed", status: 200, body: JSON.stringify({ items: [] }) });
      let before = siteSeen.length;
      await reload();
      await shows("Loaded 0 items");
      if (siteSeen.length !== before) throw new Error("a made-up answer still reached the site");
      await page!.waitFor(`document.querySelector('[data-overrides]')?.innerText.trim() === "1"`, {
        label: "the address bar's flask",
      });
      const logged = await page!.eval<{ url: string; override: string | null }[]>(
        `window.__runeRpc("network.list", { tabId: ${JSON.stringify(webTabId)}, filter: { query: "/api/feed" } })`,
      );
      if (!logged.some((e) => e.override === "Empty feed"))
        throw new Error(`the Network log doesn't say it was overridden: ${JSON.stringify(logged.slice(-2))}`);
      // A request with a body that sends no cookies: Chromium pauses it from inside a call that
      // crashed the browser when it was answered right away (see main/overrides.ts).
      const postJson = `fetch("/api/feed", { method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: 1 }) })`;
      for (let i = 0; i < 5; i++) {
        const posted = await inPage<string>(`${postJson}.then((r) => r.text())`);
        if (posted !== JSON.stringify({ items: [] })) throw new Error(`a POST got ${posted}`);
      }
      await click("[data-overrides]");
      await page!.waitFor(
        `!!document.querySelector('[data-response-overrides] [data-response-override="${empty.id}"]')`,
        {
          label: "the overrides popover",
        },
      );
      await shot("response-overrides.png");
      await click(`[data-response-overrides] [data-response-override="${empty.id}"] [data-remove-response-override]`);
      await page!.waitFor(`!document.querySelector("[data-overrides]")`, { label: "the flask gone" });
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), true`);

      // The site's answer, changed: it's asked, and its body replaced.
      const changed = await add({ title: "One item", body: JSON.stringify({ items: [1] }) });
      before = siteSeen.length;
      await reload();
      await shows("Loaded 1 items");
      if (siteSeen.length === before) throw new Error("the site wasn't asked for the answer to change");
      await remove(changed);

      // Slow: the site's answer, later.
      const slow = await add({ title: "Slow", delayMs: 1500 });
      const started = Date.now();
      await reload();
      await shows("Loaded 2 items");
      const took = Date.now() - started;
      if (took < 1400) throw new Error(`the slow answer came after ${took} ms`);
      await remove(slow);

      // Failing.
      const offline = await add({ title: "Offline", kind: "fail", failure: "InternetDisconnected" });
      await reload();
      await shows("Failed to load");
      const postFailed = await inPage<string>(`${postJson}.then(() => "answered", () => "failed")`);
      if (postFailed !== "failed") throw new Error(`a failing POST was ${postFailed}`);
      await remove(offline);

      // Never answering, until the override goes: then the request goes on to the site.
      const hang = await add({ title: "Loading forever", kind: "hang" });
      await reload();
      await shows("Loading…");
      await Bun.sleep(1500);
      if ((await status()) !== "Loading…") throw new Error(`the hanging request was answered: ${await status()}`);
      await remove(hang);
      await shows("Loaded 2 items");

      await inPage(`location.href = ${JSON.stringify(`${site.url.origin}/`)}, true`);
      return "made-up and changed answers, slow, failing and hanging requests; the flask, the log, removal";
    },
  );

  await check("API map: the site's API learned while browsing, shapes only, browsable, deletable", async () => {
    if (!webTabId) throw new Error("needs the web tab");
    const tab = `[data-web-tab="${webTabId}"]`;
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    const workspaceId = (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find(
      (a) => a.id === webTabId,
    )?.workspaceId;
    await click(`nav li[data-app-id="${webTabId}"]`);
    await inPage(`location.href = ${JSON.stringify(`${site.url.origin}/feed`)}, true`);
    await waitForValue(
      async () =>
        (await inPage<string>(`document.getElementById("status")?.textContent ?? ""`)) === "Loaded 2 items"
          ? true
          : undefined,
      15_000,
    );
    const host = site.url.host;
    const endpoint = await waitForValue(async () => {
      const list = await apiCall<{ path: string; method: string; query: Record<string, unknown> }[]>(
        `/api/endpoints/hosts/${encodeURIComponent(host)}?workspace=${workspaceId}`,
      );
      return list.find((e) => e.method === "GET" && e.path === "/api/feed");
    }, 15_000);
    const stored = JSON.stringify(endpoint);
    const secrets = ["cookie-secret-1", "key-secret-2", "bearer-secret-3", "resp-secret-4", "First post"];
    const leaked = secrets.filter((s) => stored.includes(s));
    if (leaked.length) throw new Error(`values in the map: ${leaked.join(", ")}`);

    await openSettingsAt("api-map");
    await page!.waitFor(`!!document.querySelector('[data-api-host="${host}"]')`, { label: "host in the list" });
    await click(`[data-api-host="${host}"] button`);
    await page!.waitFor(`!!document.querySelector('[data-api-host="${host}"] [data-endpoint="GET /api/feed"]')`, {
      label: "endpoint",
    });
    await click(`[data-api-host="${host}"] [data-endpoint="GET /api/feed"] button`);
    const detail = await page!.waitFor<string>(
      `document.querySelector('[data-api-host="${host}"] [data-endpoint-detail]')?.innerText`,
      { label: "endpoint detail" },
    );
    for (const expected of ["page", "integer", "api_key", "credential", "title", "Response 200"])
      if (!detail.includes(expected)) throw new Error(`"${expected}" missing from: ${detail}`);
    const shown = secrets.filter((s) => detail.includes(s));
    if (shown.length) throw new Error(`values shown: ${shown.join(", ")}`);
    await shot("api-map.png");

    await click(`[data-api-host="${host}"] [data-api-host-delete]`);
    await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm" });
    await click("[data-confirm-dialog] button", "Delete");
    await page!.waitFor(`!document.querySelector('[data-api-host="${host}"]')`, { label: "deleted" });
    return `GET /api/feed with ${Object.keys(endpoint.query).join(", ")}`;
  });

  await check(
    "browsing history: Ctrl+H, by day, searched, opened, removed, cleared; suggested by the address bar",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tab = `[data-web-tab="${webTabId}"]`;
      const workspaceId = (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find(
        (a) => a.id === webTabId,
      )?.workspaceId;
      const visits = () =>
        apiCall<{ id: number; url: string; title: string }[]>(`/api/visits?workspace=${workspaceId}`);
      await click(`nav li[data-app-id="${webTabId}"]`);
      await page!.eval(
        `document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(`location.href = ${JSON.stringify(`${site.url.origin}/second?history`)}; true`)})`,
      );
      await waitForValue(
        async () =>
          (await visits()).some((v) => v.url.endsWith("/second?history") && v.title === "Second page")
            ? true
            : undefined,
        15_000,
      );

      // Ctrl+H (macOS Cmd+Y) opens History: today's pages, newest first.
      const mac = process.platform === "darwin";
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "${mac ? "y" : "h"}", code: "${mac ? "KeyY" : "KeyH"}", ${mod}: true, bubbles: true })), true`,
      );
      await page!.waitFor(
        `document.querySelector("[data-settings-shell]")?.dataset.settingsShell === "history" && !!document.querySelector("[data-browsing-history] [data-visit]")`,
        { label: "History page" },
      );
      const heading = await page!.eval<string>(`document.querySelector("[data-history-day] h2").textContent`);
      if (!heading.startsWith("Today")) throw new Error(`first day: ${heading}`);
      const titles = await page!.eval<string[]>(
        `[...document.querySelectorAll("[data-browsing-history] [data-visit-link]")].map((a) => a.innerText)`,
      );
      if (!titles[0]?.includes("Second page") || !titles.some((t) => t.includes("Test site")))
        throw new Error(`visits: ${titles.join(" | ")}`);
      await shot("browsing-history.png");

      // Search.
      await type("[data-history-search]", "second");
      await page!.waitFor(
        `(() => { const rows = [...document.querySelectorAll("[data-browsing-history] [data-visit-link]")]; return rows.length > 0 && rows.every((a) => (a.innerText + a.href).toLowerCase().includes("second")) && !rows.some((a) => a.innerText.includes("Test site")); })()`,
        { label: "search results" },
      );

      // A visit opens in a new tab.
      const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
      await click("[data-browsing-history] [data-visit-link]");
      const opened = await page!.waitFor<string>(
        `document.querySelectorAll("nav li").length === ${count + 1} && !document.querySelector("[data-settings-shell]") && document.querySelector('nav li[aria-current="page"]')?.dataset.appId`,
        { label: "opened in a new tab" },
      );
      await apiCall(`/api/apps/${opened}`, { method: "DELETE" });

      // The address bar suggests pages from history.
      await click(`nav li[data-app-id="${webTabId}"]`);
      const address = `${chromeFor(tab)} [data-address]`;
      await page!.eval(`document.querySelector('${address}').focus(), true`);
      await type(address, "Test si");
      await page!.waitFor(
        `[...document.querySelectorAll('[data-suggestions] [data-suggestion^="history:"]')].some((b) => b.innerText.includes("Test site"))`,
        { label: "history suggestion" },
      );
      await shot("history-suggestions.png");
      await page!.eval(
        `document.querySelector('${address}').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
      );

      // Removing one visit.
      await openSettingsAt("history");
      await page!.waitFor(`!!document.querySelector("[data-browsing-history] [data-visit]")`, { label: "visits" });
      const before = (await visits()).length;
      const removedId = await page!.eval<string>(
        `document.querySelector("[data-browsing-history] [data-visit]").dataset.visit`,
      );
      await click("[data-browsing-history] [data-visit-remove]");
      await page!.waitFor(`!document.querySelector('[data-browsing-history] [data-visit="${removedId}"]')`, {
        label: "removed",
      });
      await waitForValue(async () => ((await visits()).length === before - 1 ? true : undefined));

      // Clearing all of it: "Clear browsing data" in Privacy and security, history only.
      await click("[data-history-clear]");
      await page!.waitFor(`!!document.querySelector("[data-clear-history]")`, { label: "clear browsing data" });
      for (const other of ["[data-clear-cookies]", "[data-clear-cache]"])
        if (await page!.eval<boolean>(`document.querySelector(${JSON.stringify(other)}).checked`)) await click(other);
      const range = await page!.eval<string>(`document.querySelector("[data-clear-range]").value`);
      if (range !== "all") throw new Error(`time range: ${range}`);
      await shot("clear-browsing-data.png");
      await click("[data-clear-data]");
      await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm" });
      await click("[data-confirm-dialog] [data-confirm]");
      await waitForValue(async () => ((await visits()).length ? undefined : true));
      await openSettingsAt("history");
      await page!.waitFor(`!!document.querySelector("[data-history-empty]")`, { label: "empty history" });
      if ((await visits()).length) throw new Error("visits left after clearing");
      return `${before} visits, search, open, suggest, remove, clear`;
    },
  );

  if (withAgent && webTabId) {
    await check("website agent customizes a picked element", async () => {
      const tab = `[data-web-tab="${webTabId}"]`;
      const inPage = <T>(code: string) =>
        page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
      await click(`nav li[data-app-id="${webTabId}"]`);
      await startPicking(webTabId!);
      await waitForValue(async () => ((await inPage<boolean>(`!!window.__runePicker`)) ? true : undefined));
      await inPage(`document.querySelector("#headline").click(), true`);
      await page!.waitFor(`!!document.querySelector('${agentOf(webTabId!)} [data-picked-chip]')`, {
        label: "picked heading",
      });
      await chooseAgent(agentOf(webTabId!), "claude", "haiku", "Low");
      await sendPrompt(agentOf(webTabId!), "Make this heading green (#16a34a) and give it a dashed border underneath.");
      const chat = await agentDone(agentOf(webTabId!));
      const color = await waitForValue(async () => {
        const c = await inPage<string>(`getComputedStyle(document.querySelector("#headline")).color`);
        return c === "rgb(22, 163, 74)" ? c : undefined;
      }, 15_000).catch(() => undefined);
      await shot("web-agent.png");
      if (!color) throw new Error(`heading isn't green:\n${chat.slice(-800)}`);
      const saved = await apiCall<{ css: string; js: string } | null>("/api/sites/127.0.0.1");
      if (!saved?.css.includes("16a34a")) throw new Error("customization wasn't saved");
      const reply = await page!.eval<string>(
        `[...document.querySelectorAll('${agentOf(webTabId!)} .rune-markdown')].at(-1)?.innerText ?? ""`,
      );
      return reply.slice(0, 140);
    });
  }

  if (withAgent && webTabId) {
    await check("website agent saves a screenshot in the chat's folder; its card opens it in a tab", async () => {
      await click(`nav li[data-app-id="${webTabId}"]`);
      const panel = agentOf(webTabId!);
      await page!.waitFor(`!!document.querySelector('${panel} textarea')`, { label: "composer" });
      await chooseAgent(panel, "claude", "haiku", "Low");
      await sendPrompt(
        panel,
        "Take a screenshot of the page with save_as set to screenshots/page.jpg (don't look at it), then call show_files with that path. Reply with one short sentence.",
      );
      const chat = await agentDone(panel);
      const card = `${panel} [data-shown-files] [data-file-card], ${panel} [data-file-card]`;
      await page!.waitFor(`!!document.querySelector(${JSON.stringify(card)})`, {
        label: `a file card in the chat:\n${chat.slice(-600)}`,
        timeoutMs: 15_000,
      });
      await page!.waitFor(
        `[...document.querySelectorAll(${JSON.stringify(`${card.split(", ")[1]} img`)})].some((i) => i.naturalWidth > 0)`,
        { label: "its thumbnail" },
      );
      await shot("chat-files.png");
      type Tab = { id: string; url: string | null };
      const before = new Set((await apiCall<Tab[]>("/api/apps")).map((t) => t.id));
      await click(card.split(", ")[1]!);
      const tab = await waitForValue(async () => {
        const fresh = (await apiCall<Tab[]>("/api/apps")).find((t) => !before.has(t.id));
        return fresh?.url?.endsWith(".jpg") ? fresh : undefined;
      }, 15_000);
      await page!.waitFor(`document.querySelector('[data-web-tab="${tab.id}"] webview')?.getURL?.().endsWith(".jpg")`, {
        label: "the screenshot open in a tab",
        timeoutMs: 15_000,
      });
      await shot("chat-file-tab.png");
      await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
      return tab.url!.split("/").slice(-2).join("/");
    });
  }

  await check("a site's own service worker: cleaning up and navigating away doesn't crash Rune", async () => {
    if (!webTabId) throw new Error("needs the web tab");
    const tab = `[data-web-tab="${webTabId}"]`;
    const inPage = <T>(code: string) =>
      page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
    const url = () => inPage<string>("location.href");
    await click(`nav li[data-app-id="${webTabId}"]`);
    for (let round = 1; round <= 5; round++) {
      await inPage(`location.href = ${JSON.stringify(`${site.url.origin}/sw`)}, true`);
      await waitForValue(
        async () =>
          (await inPage<string>(`document.getElementById("state")?.textContent ?? ""`)) === "ready" ? true : undefined,
        15_000,
      );
      await inPage(`document.getElementById("clean").click(), true`);
      await waitForValue(async () => ((await url()).endsWith("/second") ? true : undefined), 15_000);
    }
    // Rune Browser (and its server) are still there.
    await apiCall("/api/apps");
    return "5 rounds of request, cache cleanup, new worker and navigation";
  });

  await check(
    "insecure sites: HTTPS tried first, a warning instead, go back, continue, allowed in settings",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tab = `[data-web-tab="${webTabId}"]`;
      const chrome = chromeFor(tab);
      const inPage = <T>(code: string) =>
        page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
      const url = () => inPage<string>("location.href");
      const warning = `document.querySelector('${tab} [data-insecure-warning]')`;
      await click(`nav li[data-app-id="${webTabId}"]`);
      const start = `${site.url.origin}/second`;
      await inPage(`location.href = ${JSON.stringify(start)}, true`);
      await waitForValue(async () => ((await url()) === start ? true : undefined), 15_000);

      // A link of the page to an insecure site: its HTTPS version fails, so the tab warns.
      await inPage(`location.href = "http://insecure.example/", true`);
      await page!.waitFor(`${warning}?.dataset.insecureWarning === "http://insecure.example/"`, {
        timeoutMs: 20_000,
        label: "the warning",
      });
      await page!.waitFor(`!!document.querySelector('${chrome} [data-not-secure]')`, { label: "Not secure" });
      // The address is the page warned about, not its failed HTTPS attempt.
      await page!.waitFor(`document.querySelector('${chrome} [data-address]').value === "http://insecure.example/"`, {
        label: "the http:// address",
      });
      const text = await page!.eval<string>(`${warning}.innerText`);
      if (!text.includes("doesn't have a working secure connection")) throw new Error(`warning says: ${text}`);
      await shot("insecure-warning.png");

      // Go back: the page from before, over the failed attempt.
      await click(`${tab} [data-insecure-back]`);
      await page!.waitFor(`!${warning}`, { label: "warning gone" });
      await waitForValue(async () => ((await url()) === start ? true : undefined), 15_000);
      await page!.waitFor(`!document.querySelector('${chrome} [data-not-secure]')`, { label: "secure again" });

      // A port of its own: warned at once, nothing loaded, so going back leaves the page as it is.
      await inPage(`location.href = "http://insecure.example:8081/", true`);
      await page!.waitFor(`${warning}?.innerText.includes("on its own port")`, { label: "warning for a port" });
      if ((await url()) !== start) throw new Error(`the page moved to ${await url()}`);
      await click(`${tab} [data-insecure-back]`);
      await page!.waitFor(`!${warning}`, { label: "warning gone" });

      // A local page redirecting to it: the redirect is held back too. Continue, and don't ask again.
      await inPage(`location.href = "http://${insecureHost}/hop", true`);
      await page!.waitFor(`!!${warning}`, { timeoutMs: 20_000, label: "the warning after a redirect" });
      await page!.eval(`(() => {
      const box = document.querySelector('${tab} [data-insecure-always]');
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
      await click(`${tab} [data-insecure-continue]`);
      await waitForValue(async () => ((await url()) === "http://insecure.example/" ? true : undefined), 15_000);
      await page!.waitFor(`!${warning} && !!document.querySelector('${chrome} [data-not-secure]')`, {
        label: "the site over HTTP, not secure",
      });
      await waitForValue(async () =>
        (await apiCall<{ web: { insecureAllowed: string[] } }>("/api/settings")).web.insecureAllowed.includes(
          "insecure.example",
        )
          ? true
          : undefined,
      );
      await shot("insecure-continued.png");

      // Allowed now: the page goes there without a warning.
      await inPage(`location.href = ${JSON.stringify(start)}, true`);
      await waitForValue(async () => ((await url()) === start ? true : undefined), 15_000);
      await inPage(`location.href = "http://insecure.example/?again", true`);
      await waitForValue(async () => ((await url()) === "http://insecure.example/?again" ? true : undefined), 15_000);
      if (await page!.eval<boolean>(`!!${warning}`)) throw new Error("warned about an allowed site");

      // Settings → Privacy and security lists it; removing it warns again.
      await openSettingsAt("browser-privacy");
      await page!.waitFor(`!!document.querySelector('[data-insecure-allowed="insecure.example"]')`, {
        label: "allowed site in settings",
      });
      await shot("insecure-settings.png");
      await click(`[data-insecure-allowed="insecure.example"] button`);
      await page!.waitFor(`!document.querySelector('[data-insecure-allowed="insecure.example"]')`, {
        label: "removed",
      });
      await waitForValue(async () =>
        (await apiCall<{ web: { insecureAllowed: string[] } }>("/api/settings")).web.insecureAllowed.length === 0
          ? true
          : undefined,
      );
      await click(`nav li[data-app-id="${webTabId}"]`);
      await inPage(`location.href = ${JSON.stringify(start)}, true`);
      await waitForValue(async () => ((await url()) === start ? true : undefined), 15_000);
      await inPage(`location.href = "http://insecure.example/", true`);
      await page!.waitFor(`!!${warning}`, { timeoutMs: 20_000, label: "warned again" });
      await click(`${tab} [data-insecure-back]`);
      await page!.waitFor(`!${warning}`, { label: "warning gone" });
    },
  );

  await check(
    "site permissions: prompts, allow this time, remembered per site, in use with stop, screen sharing, settings",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tab = `[data-web-tab="${webTabId}"]`;
      const bar = chromeFor(tab);
      const inPage = <T>(code: string, gesture = false) => inView<T>(tab, code, gesture);
      const local = site.url.origin.replace("127.0.0.1", "localhost");
      const open = async (origin: string) => {
        await inPage(`location.href = ${JSON.stringify(`${origin}/perm`)}, true`);
        await waitForValue(
          async () =>
            (await inPage<string>(`location.origin === ${JSON.stringify(origin)} && typeof window.camera`)) ===
            "function"
              ? true
              : undefined,
          15_000,
        );
      };
      const result = () => waitForValue(async () => (await inPage<string | null>("window.r")) ?? undefined, 15_000);
      const prompt = (kinds: string) =>
        page!.waitFor(
          `document.querySelector('${tab} [data-permission-prompt]')?.dataset.permissionPrompt === "${kinds}"`,
          {
            label: `a prompt for ${kinds}`,
          },
        );
      const noPrompt = `!document.querySelector('${tab} [data-permission-prompt]')`;
      const waitControls = (attr: "siteInUse" | "siteBlocked", value: string) =>
        page!.waitFor(`document.querySelector('${bar} [data-site-info-button]')?.dataset.${attr} === "${value}"`, {
          label: `address bar ${attr} = "${value}"`,
        });
      const choose = (selector: string, value: string) =>
        page!.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await click(`nav li[data-app-id="${webTabId}"]`);
      await open(site.url.origin);

      // Not decided yet reads as "prompt", like in Chromium (Electron alone would say "denied").
      const before = await inPage<string>(
        `navigator.permissions.query({ name: "camera" }).then((s) => Notification.permission + " " + s.state)`,
      );
      if (before !== "default prompt") throw new Error(`before deciding, the page sees ${before}`);

      // The camera and microphone: asked in the tab, allowed this time; the address bar shows them in use.
      await inPage("camera()");
      await prompt("camera microphone");
      await shot("site-permission-prompt.png");
      await click(`${tab} [data-permission-answer="once"]`);
      const got = await result();
      if (got !== "ok") {
        const notice = await page!.eval<string | null>(
          `document.querySelector('${tab} [data-permission-notice]')?.innerText ?? null`,
        );
        throw new Error(`getUserMedia didn't get the camera: ${got}${notice ? ` (Rune said: ${notice})` : ""}`);
      }
      await waitControls("siteInUse", "camera microphone");
      await shot("site-permission-in-use.png");

      // "This time" lasts while on the site (a reload keeps it), and isn't remembered.
      await inPage("location.reload(), true");
      await open(site.url.origin);
      await inPage("camera()");
      if ((await result()) !== "ok") throw new Error("allowed this time, the camera was refused after a reload");
      if (!(await page!.eval<boolean>(noPrompt))) throw new Error("asked again on the same visit");
      await waitControls("siteInUse", "camera microphone");

      // Stopped from the address bar: the page's tracks end, as if the device went away.
      await click(`${bar} [data-site-info-button]`);
      await page!.waitFor(`!!document.querySelector('[data-site-info] [data-in-use="camera"]')`, {
        label: "the in-use list",
      });
      await shot("site-permissions-popover.png");
      await click(`[data-stop-permission="camera"]`);
      await waitControls("siteInUse", "microphone");
      const events = await inPage<string[]>("events");
      if (!events.includes("ended:video") || (await inPage<string>(`cam.getVideoTracks()[0].readyState`)) !== "ended")
        throw new Error(`the camera didn't stop: ${JSON.stringify(events)}`);
      await click(`[data-stop-permission="microphone"]`);
      await waitControls("siteInUse", "");
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);

      // Another site asks for itself; blocked, it's refused and the address bar says so.
      await open(local);
      await inPage("camera()");
      await prompt("camera microphone");
      await click(`${tab} [data-permission-answer="block"]`);
      if ((await result()) !== "NotAllowedError") throw new Error("a blocked camera wasn't refused");
      await waitControls("siteBlocked", "camera microphone");
      await inPage("location.reload(), true");
      await open(local);
      await inPage("camera()");
      if ((await result()) !== "NotAllowedError") throw new Error("the block wasn't remembered");
      if (!(await page!.eval<boolean>(noPrompt))) throw new Error("a blocked site asked again");
      const blockedState = await inPage<string>(`navigator.permissions.query({ name: "camera" }).then((s) => s.state)`);
      if (blockedState !== "denied") throw new Error(`blocked, the page sees ${blockedState}`);

      // Back on the first site, "this time" is over: it asks again.
      await open(site.url.origin);
      await inPage("camera()");
      await prompt("camera microphone");
      await click(`${tab} [data-permission-answer="dismiss"]`);
      if ((await result()) !== "NotAllowedError") throw new Error("a dismissed prompt allowed the camera");

      // Notifications: no "this time"; allowed for good, then blocked from the address bar.
      await inPage("notify()");
      await prompt("notifications");
      if (await page!.eval<boolean>(`!!document.querySelector('${tab} [data-permission-answer="once"]')`))
        throw new Error('notifications offered "Allow this time"');
      await click(`${tab} [data-permission-answer="allow"]`);
      if ((await result()) !== "granted") throw new Error("notifications weren't allowed");
      // Saved in the site's settings (Settings → Site settings), like a choice made there.
      await waitForValue(async () =>
        (await apiCall<{ browser: { sites: Record<string, Record<string, string>> } }>("/api/settings")).browser.sites[
          "127.0.0.1"
        ]?.notifications === "allow"
          ? true
          : undefined,
      );
      await inPage("location.reload(), true");
      await open(site.url.origin);
      if ((await inPage<string>("Notification.permission")) !== "granted")
        throw new Error("the allow wasn't remembered");
      await click(`${bar} [data-site-info-button]`);
      await page!.waitFor(`!!document.querySelector('[data-site-info] [data-site-info-setting="notifications"]')`, {
        label: "the site's settings",
      });
      await choose('[data-site-info] [data-site-info-setting="notifications"]', "block");
      await page!.waitFor(`!!document.querySelector("[data-site-info-reload]")`, { label: "the reload hint" });
      const now = await waitForValue(async () => {
        const value = await inPage<string>("Notification.permission");
        return value === "denied" ? value : undefined;
      });
      if (now !== "denied") throw new Error(`blocked in the address bar, the page sees ${now}`);
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);

      // Screen sharing: the picker lists the workspace's tabs (and the screens, where they can be listed).
      await inPage("share()", true);
      await page!.waitFor(`!!document.querySelector("[data-screen-picker]")`, {
        label: "the screen picker",
        timeoutMs: 20_000,
      });
      const contentsId = await page!.eval<number>(`document.querySelector('${tab} webview').getWebContentsId()`);
      if (await page!.eval<boolean>(`!!document.querySelector("[data-screen-type]")`))
        await click(`[data-screen-type="tab"]`);
      await page!.waitFor(`!!document.querySelector('[data-screen-source="tab:${contentsId}"]')`, {
        label: "this tab in the picker",
      });
      await click(`[data-screen-source="tab:${contentsId}"]`);
      await shot("screen-picker.png");
      await click("[data-screen-share]");
      if ((await result()) !== "ok") throw new Error("sharing the tab failed");
      await waitControls("siteInUse", "screen");
      await click(`${bar} [data-site-info-button]`);
      await page!.waitFor(`!!document.querySelector('[data-stop-permission="screen"]')`, { label: "stop sharing" });
      await click(`[data-stop-permission="screen"]`);
      await waitControls("siteInUse", "");
      if (!(await inPage<string[]>("events")).includes("ended:screen")) throw new Error("sharing didn't stop");
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      await page!.waitFor(`!document.querySelector("[data-site-info]")`, { label: "site settings closed" });
      // Cancelled, the page is refused.
      await inPage("share()", true);
      await page!.waitFor(`!!document.querySelector("[data-screen-picker]")`, { label: "the screen picker again" });
      await click("[data-screen-cancel]");
      const cancelled = await result();
      if (cancelled !== "NotAllowedError") throw new Error(`a cancelled picker: ${cancelled}`);
      // A page can't name a screen or window itself (getUserMedia with Chrome's desktop source): refused, no picker.
      await inPage("desktop()", true);
      if ((await result()) !== "NotAllowedError") throw new Error("getUserMedia shared a desktop source");
      if (await page!.eval<boolean>(`!!document.querySelector("[data-screen-picker]")`))
        throw new Error("a desktop source showed the picker");

      // A private window asks in that window, keeps the answer out of the site's settings, and forgets it once closed.
      const mainId = await page!.eval<string>("window.rune.window.id");
      const privateWindow = async () => {
        await page!.eval(
          `window.dispatchEvent(new KeyboardEvent("keydown", { key: "N", ${mod}: true, shiftKey: true, bubbles: true })), true`,
        );
        const target = await waitForValue(async () => {
          const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string }[];
          return list.find((t) => {
            const id =
              t.type === "page" && t.url.startsWith("app://") ? new URL(t.url).searchParams.get("window") : null;
            return !!id && id !== mainId && id.startsWith("private-");
          });
        }, 20_000);
        const win = await Page.connect(port, 10_000, (t) => t.url === target.url);
        await win.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await win.waitFor(`document.querySelectorAll("nav li[data-app-id]").length === 1`, {
          label: "the private window's tab",
          timeoutMs: 20_000,
        });
        const tabId = await win.eval<string>(`document.querySelector("nav li[data-app-id]").dataset.appId`);
        await win.eval(
          `window.__runeRpc("page.navigate", { tabId: ${JSON.stringify(tabId)}, url: ${JSON.stringify(`${site.url.origin}/perm`)} })`,
        );
        await win.waitFor(`document.querySelector("webview")?.getURL?.().endsWith("/perm")`, {
          label: "the private page",
          timeoutMs: 20_000,
        });
        const id = new URL(target.url).searchParams.get("window")!;
        const inPrivate = <T>(code: string) =>
          win.eval<T>(`document.querySelector("webview").executeJavaScript(${JSON.stringify(code)})`);
        await waitForValue(async () =>
          (await inPrivate<string>("typeof window.notify")) === "function" ? true : undefined,
        );
        return { win, id, inPrivate };
      };
      const closePrivate = async (p: { win: Page; id: string }) => {
        await p.win.eval("setTimeout(() => window.rune.window.close(), 50), true");
        await waitForValue(async () => {
          const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { url: string }[];
          return list.some((t) => t.url.includes(`window=${p.id}`)) ? undefined : true;
        }, 15_000);
        p.win.close();
      };
      const priv = await privateWindow();
      // Blocked in normal windows (above), inherited: refused without asking.
      if ((await priv.inPrivate<string>("Notification.permission")) !== "denied")
        throw new Error("a private window didn't keep a normal window's block");
      await priv.inPrivate("navigator.geolocation.getCurrentPosition(() => {}, () => {}), true");
      await priv.win.waitFor(
        `document.querySelector("[data-permission-prompt]")?.dataset.permissionPrompt === "location"`,
        {
          label: "the prompt in the private window",
        },
      );
      if (await page!.eval<boolean>(`!!document.querySelector("[data-permission-prompt]")`))
        throw new Error("a private window's prompt showed in the main window");
      await priv.win.screenshot(join(outDir, "site-permission-private.png"));
      await priv.win.eval(`document.querySelector('[data-permission-answer="allow"]').click(), true`);
      await waitForValue(async () =>
        (await priv.inPrivate<string>(`navigator.permissions.query({ name: "geolocation" }).then((s) => s.state)`)) ===
        "granted"
          ? true
          : undefined,
      );
      const saved = (await apiCall<{ browser: { sites: Record<string, Record<string, string>> } }>("/api/settings"))
        .browser.sites["127.0.0.1"];
      if (saved?.location) throw new Error(`a private window's answer was saved: ${JSON.stringify(saved)}`);
      await closePrivate(priv);
      const again = await privateWindow();
      const after = await again.inPrivate<string>(
        `navigator.permissions.query({ name: "geolocation" }).then((s) => s.state)`,
      );
      if (after !== "prompt") throw new Error(`a closed private window's answer was kept: ${after}`);
      await closePrivate(again);

      // Settings → Site settings has both sites' choices; resetting one makes it ask again.
      await openSettingsAt("browser-sites");
      const siteRow = (host: string) => `[data-site-row="${host}"]`;
      await page!.waitFor(
        `document.querySelector('${siteRow("127.0.0.1")}')?.innerText.includes("Notifications blocked") && document.querySelector('${siteRow("localhost")}')?.innerText.includes("Camera blocked")`,
        { label: "both sites in Site settings" },
      );
      await shot("site-permissions-settings.png");
      for (const host of ["localhost", "127.0.0.1"]) {
        await click(siteRow(host));
        await page!.waitFor(`!!document.querySelector('[data-site-details="${host}"]')`, {
          label: `${host}'s settings`,
        });
        await click(`[data-site-details="${host}"] [data-reset-site]`);
        await waitForValue(async () =>
          (await apiCall<{ browser: { sites: Record<string, unknown> } }>("/api/settings")).browser.sites[host]
            ? undefined
            : true,
        );
        await click("[data-site-back]");
      }
      await click(`nav li[data-app-id="${webTabId}"]`);
      await open(local);
      await inPage("camera()");
      await prompt("camera microphone");
      await click(`${tab} [data-permission-answer="dismiss"]`);
      await result();
      return `camera and microphone this time, stopped from the address bar, blocked on another site, notifications allowed then blocked, a tab shared and stopped, refused when cancelled, desktop sources refused, a private window's answer forgotten`;
    },
  );

  await check("extensions: imported from Chrome with their settings, toolbar, popup, shortcut, blocking", async () => {
    const id = fixture.extensionId;
    // Import from the (fake) browser profile, settings included.
    await openSettingsAt("extensions");
    await page!.waitFor(`!!document.querySelector('[data-section="extensions"] [data-extensions-import]')`, {
      label: "extensions settings",
    });
    await click('[data-section="extensions"] [data-extensions-import]');
    await page!.waitFor(`!!document.querySelector('[data-extension-import] [data-import-candidate="${id}"]')`, {
      label: "the extension offered",
      timeoutMs: 15_000,
    });
    const offered = await page!.eval<number>(
      `document.querySelectorAll("[data-extension-import] [data-import-candidate]").length`,
    );
    if (offered !== 1)
      throw new Error(`expected only the fixture to be offered (no browser components), got ${offered}`);
    const checked = await page!.eval<boolean>(
      `document.querySelector('[data-import-candidate="${id}"] input').checked && document.querySelector("[data-import-settings]").checked`,
    );
    if (!checked) throw new Error("the extension (with its settings) should be picked by default");
    await shot("extensions-import.png");
    await click("[data-import-run]");
    await page!.waitFor(`document.querySelector("[data-import-result]")?.innerText.includes("Imported")`, {
      label: "import result",
      timeoutMs: 20_000,
    });
    await click("[data-extension-import] button", "Done");
    await page!.waitFor(`!!document.querySelector('[data-extension="${id}"]')`, { label: "extension listed" });
    const row = await page!.eval<string>(`document.querySelector('[data-extension="${id}"]').innerText`);
    if (!row.includes(fixture.name) || !row.includes("Chromium (Work)")) throw new Error(`settings row: ${row}`);
    await page!.eval(`document.querySelector('[data-section="extensions"]').scrollIntoView({ block: "start" }), true`);
    await shot("extensions-settings.png");
    // Its details: what it asks for, like Chrome's, and the shortcut changed in the browser.
    await click(`[data-extension="${id}"] [data-extension-details]`);
    await page!.waitFor(`!!document.querySelector('[data-extension-details-page="${id}"]')`, { label: "details" });
    const details = await page!.eval<string>(
      `document.querySelector('[data-extension-details-page="${id}"]').innerText`,
    );
    if (
      !details.includes("Permissions") ||
      !details.includes("Site access") ||
      !details.includes(id) ||
      !/Bump\s*Alt\+Shift\+U/.test(details)
    )
      throw new Error(`details: ${details.slice(0, 400)}`);
    await shot("extension-details.png");
    // Every permission can be blocked; a limited one says what's different.
    const permission = (name: string) => `[data-extension-details-page="${id}"] [data-extension-permission="${name}"]`;
    const note = await page!.eval<string>(
      `document.querySelector('${permission("tabGroups")} [data-permission-limited]')?.textContent ?? ""`,
    );
    if (!note.includes("tab groups")) throw new Error(`tabGroups permission note: ${note}`);
    const historyNote = await page!.eval<string | null>(
      `document.querySelector('${permission("history")} [data-permission-limited]')?.textContent ?? null`,
    );
    if (historyNote !== null) throw new Error(`history should work like in Chrome: ${historyNote}`);
    const allowed = (name: string) =>
      `window.rune.extensions.list().then((r) => r.extensions.find((e) => e.id === "${id}").permissions.find((p) => p.name === "${name}").allowed)`;
    await click(`${permission("history")} [role="switch"]`);
    await page!.waitFor(`${allowed("history")}.then((a) => a === false)`, { label: "history blocked" });
    await page!.waitFor(
      `document.querySelector('${permission("history")} [role="switch"]').getAttribute("aria-checked") === "false"`,
      { label: "switch off" },
    );
    await click(`${permission("history")} [role="switch"]`);
    await page!.waitFor(`${allowed("history")}.then((a) => a === true)`, { label: "history allowed again" });
    // So can the sites it asks for when it needs them.
    const optionalSite = `[data-extension-details-page="${id}"] [data-extension-site="https://example.com/*"]`;
    const siteAllowed = `window.rune.extensions.list().then((r) => r.extensions.find((e) => e.id === "${id}").optionalSiteAccess.find((s) => s.pattern === "https://example.com/*")?.allowed)`;
    await page!.waitFor(`!!document.querySelector('${optionalSite} [role="switch"][aria-checked="false"]')`, {
      label: "optional site, not given",
    });
    await click(`${optionalSite} [role="switch"]`);
    await page!.waitFor(`${siteAllowed}.then((a) => a === true)`, { label: "optional site given" });
    await page!.waitFor(`!!document.querySelector('${optionalSite} [role="switch"][aria-checked="true"]')`, {
      label: "its switch on",
    });
    await click(`${optionalSite} [role="switch"]`);
    await page!.waitFor(`${siteAllowed}.then((a) => a === false)`, { label: "optional site taken back" });
    await page!.waitFor(`!!document.querySelector('${optionalSite} [role="switch"][aria-checked="false"]')`, {
      label: "its switch off",
    });
    await click(`[data-extension-details-page="${id}"] button`, "All extensions");
    await page!.waitFor(`!!document.querySelector('[data-extension="${id}"]')`, { label: "back to the list" });

    // A web tab: the content script ran with the data from Chrome, and its menu (pinned first) shows the badge.
    const tabsBefore = await page!.eval<string[]>(
      `[...document.querySelectorAll("nav li")].map((li) => li.dataset.appId)`,
    );
    await newTab();
    const tabId = await page!.waitFor<string>(
      `(() => { const id = document.querySelector('nav li[aria-current="page"]')?.dataset.appId; return id && !${JSON.stringify(tabsBefore)}.includes(id) ? id : null; })()`,
      { label: "new web tab" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(`(() => {
      const input = document.querySelector('${chromeFor(tab)} [data-address]');
      input.value = "${site.url.origin}/";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    const inPage = <T>(code: string) => inView<T>(tab, code);
    const marks = await waitForValue(async () => {
      const m = await inPage<string>(
        `document.documentElement.dataset.crx + "|" + document.documentElement.dataset.greeting`,
      );
      return m?.startsWith("ok|") && !m.endsWith("undefined") ? m : undefined;
    }, 20_000);
    if (marks !== "ok|hello from chrome") throw new Error(`content script: ${marks}`);
    // One puzzle button at the end of the address, no separate pinned buttons; the top row is the window's
    // buttons and navigation.
    const topRow = await page!.eval<{ order: string[]; separate: number; puzzles: number }>(`(() => {
      const nav = document.querySelector('${chromeFor(tab)} [data-nav-row]');
      const address = document.querySelector('${chromeFor(tab)} [data-address-bar]');
      const pick = (el) => el.closest("[data-window-controls]") ? el.dataset.windowControl : el.matches("[data-sidebar-toggle]") ? "sidebar" : el.matches("[data-back]") ? "back" : el.matches("[data-forward]") ? "forward" : el.matches("[data-reload]") ? "reload" : "other:" + el.title;
      return { order: [...nav.querySelectorAll("button")].map(pick), separate: document.querySelectorAll("[data-extension-action]").length, puzzles: address.querySelectorAll("[data-extensions-menu]").length };
    })()`);
    // macOS has its own traffic lights instead of the window's buttons.
    const expectedRow = `${process.platform === "darwin" ? "" : "close,minimize,maximize,"}sidebar,back,forward,reload`;
    if (topRow.order.join() !== expectedRow || topRow.separate || topRow.puzzles !== 1)
      throw new Error(`top row: ${JSON.stringify(topRow)}`);
    await click(`${chromeFor(tab)} [data-extensions-menu]`);
    const badge = await page!.waitFor<string>(
      `document.querySelector('[data-extensions-list] [data-extension-item="${id}"] [data-extension-badge]')?.textContent`,
      { label: "badge", timeoutMs: 15_000 },
    );
    if (badge !== "7") throw new Error(`badge: ${badge}`);
    const first = await page!.eval<string>(
      `document.querySelector("[data-extensions-list] [data-extension-item]")?.dataset.extensionItem`,
    );
    if (first !== id) throw new Error(`the pinned extension isn't first in the menu: ${first}`);
    // It drops down under the address bar, from its left edge (the button is at its far end).
    const under = (popover: string) =>
      page!.eval<{ left: number; top: number; barLeft: number; barBottom: number }>(`(() => {
        const bar = document.querySelector('${chromeFor(tab)} [data-address-bar]').getBoundingClientRect();
        const r = document.querySelector('${popover}').getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), barLeft: Math.round(bar.left), barBottom: Math.round(bar.bottom) };
      })()`);
    const menuAt = await under("[data-extensions-list]");
    if (menuAt.left !== menuAt.barLeft || menuAt.top !== menuAt.barBottom + 6)
      throw new Error(`the menu isn't under the address bar: ${JSON.stringify(menuAt)}`);
    await shot("extensions-menu.png");
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-extensions-list]")`, { label: "menu closed" });

    // Real clicks: the button closes its menu again, and so does a click in the page.
    const realClick = async (point: { x: number; y: number }) => {
      for (const type of ["mousePressed", "mouseReleased"])
        await page!.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    };
    const centerOf = (selector: string) =>
      page!.eval<{ x: number; y: number }>(
        `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
      );
    const puzzle = await centerOf(`${chromeFor(tab)} [data-extensions-menu]`);
    const inThePage = await centerOf(`${tab} webview`);
    await realClick(puzzle);
    await page!.waitFor(`!!document.querySelector("[data-extensions-list]")`, { label: "menu opened by a click" });
    await realClick(puzzle);
    await page!.waitFor(`!document.querySelector("[data-extensions-list]")`, { label: "menu closed by the button" });
    await Bun.sleep(200);
    if (await page!.eval<boolean>(`!!document.querySelector("[data-extensions-list]")`))
      throw new Error("the button's second click opened the menu again");
    await realClick(puzzle);
    await page!.waitFor(`!!document.querySelector("[data-extensions-list]")`, { label: "menu opened again" });
    await realClick(inThePage);
    await page!.waitFor(`!document.querySelector("[data-extensions-list]")`, { label: "menu closed by the page" });

    // Its declarativeNetRequest rules block (and Rune Browser's own rules, checked above, still work alongside).
    // The extension's rules load in the background: on a slow machine the first fetch can come before them.
    const before = siteSeen.length;
    const blocked = await waitForValue(async () => {
      const result = await inPage<string>(`fetch("/blocked-by-extension").then(() => "loaded", () => "blocked")`);
      return result === "blocked" ? result : undefined;
    }, 15_000).catch(() => "loaded");
    if (blocked !== "blocked") throw new Error("the extension's rule didn't block the request");

    // The popup sees the tab it was opened on.
    await click(`${chromeFor(tab)} [data-extensions-menu]`);
    await page!.waitFor(`!!document.querySelector('[data-extension-item="${id}"]')`, { label: "menu" });
    await click(`[data-extension-item="${id}"]`);
    await page!.waitFor(`!!document.querySelector('[data-extension-popup="${id}"] webview')`, { label: "popup" });
    const popupUrl = await waitForValue(async () => {
      const text = await page!.eval<string>(
        `document.querySelector('[data-extension-popup="${id}"] webview').executeJavaScript('document.getElementById("url")?.textContent')`,
      );
      return text && text !== "…" ? text : undefined;
    }, 15_000);
    if (popupUrl !== `${site.url.origin}/`) throw new Error(`popup's active tab: ${popupUrl}`);
    await Bun.sleep(300);
    const popupAt = await under(`[data-extension-popup="${id}"]`);
    if (popupAt.left !== popupAt.barLeft || popupAt.top !== popupAt.barBottom + 6)
      throw new Error(`the popup isn't under the address bar: ${JSON.stringify(popupAt)}`);
    await shot("extensions-popup.png");
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-extension-popup]")`, { label: "popup closed" });
    // The button closes a popup that's open (without opening the menu), and so does a click in the page.
    const openPopup = async () => {
      await realClick(puzzle);
      await page!.waitFor(`!!document.querySelector('[data-extension-item="${id}"]')`, { label: "menu" });
      await click(`[data-extension-item="${id}"]`);
      await page!.waitFor(`!!document.querySelector('[data-extension-popup="${id}"] webview')`, { label: "popup" });
      // Its page has the focus.
      await page!.waitFor(`!!document.activeElement?.closest("[data-extension-popup]")`, { label: "popup focused" });
    };
    await openPopup();
    await realClick(puzzle);
    await page!.waitFor(`!document.querySelector("[data-extension-popup]")`, { label: "popup closed by the button" });
    await Bun.sleep(200);
    if (await page!.eval<boolean>(`!!document.querySelector("[data-extensions-list]")`))
      throw new Error("closing the popup with the button opened the menu");
    await openPopup();
    await realClick(inThePage);
    await page!.waitFor(`!document.querySelector("[data-extension-popup]")`, { label: "popup closed by the page" });

    // The shortcut changed in Chrome (Alt+Shift+U) reaches the extension, with the tab.
    for (const type of ["rawKeyDown", "keyUp"]) {
      await page!.send("Input.dispatchKeyEvent", {
        type,
        modifiers: 1 | 8,
        key: "U",
        code: "KeyU",
        windowsVirtualKeyCode: 85,
        nativeVirtualKeyCode: 85,
      });
    }

    // Its options page opens as a web tab; there, its storage tells what it got.
    await openSettingsAt("extensions");
    await page!.waitFor(`!!document.querySelector('[data-extension="${id}"] [data-extension-options]')`, {
      label: "options button",
    });
    await click(`[data-extension="${id}"] [data-extension-options]`);
    const optionsTab = await page!.waitFor<string>(
      `[...document.querySelectorAll("nav li")].find((li) => li.innerText.includes("Fixture options") && li.getAttribute("aria-current") === "page")?.dataset.appId`,
      { label: "options tab", timeoutMs: 15_000 },
    );
    const stored = await waitForValue(async () => {
      const value = await inView<{
        installed?: { reason: string };
        command?: string;
        tabUrl?: string;
        fromWorker?: number;
        workerUserAgent?: string;
      }>(
        `[data-web-tab="${optionsTab}"]`,
        `Promise.all([chrome.storage.local.get(null), chrome.storage.sync.get(null)]).then(([l, s]) => ({ ...l, ...s }))`,
      );
      return value?.command ? value : undefined;
    }, 15_000);
    // Imported with its data, it was updated rather than installed (no first-run pages).
    if (stored.installed?.reason !== "update")
      throw new Error(`runtime.onInstalled: ${JSON.stringify(stored.installed)}`);
    if (stored.command !== "bump" || stored.tabUrl !== `${site.url.origin}/`)
      throw new Error(`command: ${JSON.stringify(stored)}`);
    if (stored.fromWorker !== 1) throw new Error("storage.sync didn't keep the value");
    // Service workers don't get the session's user agent, only the app's: it's plain Chrome too.
    if (typeof stored.workerUserAgent !== "string" || !/Chrome\//.test(stored.workerUserAgent))
      throw new Error(`the worker's user agent: ${JSON.stringify(stored.workerUserAgent)}`);
    if (/Electron|RuneBrowser/i.test(stored.workerUserAgent))
      throw new Error(`the worker's user agent names Electron: ${stored.workerUserAgent}`);
    if (siteSeen.length !== before) throw new Error("a blocked request reached the site");

    // chrome.bookmarks is Rune Browser's bookmarks, and the worker hears about changes.
    const options = `[data-web-tab="${optionsTab}"]`;
    const made = await inView<{ id: string; found: number }>(
      options,
      `chrome.bookmarks.create({ title: "From the extension", url: "https://ext.example/" })
        .then(async (node) => ({ id: node.id, found: (await chrome.bookmarks.search("from the extension")).length }))`,
    );
    if (made.found !== 1) throw new Error(`chrome.bookmarks.search found ${made.found}`);
    const saved = await apiCall<{ children: { children: { id: string; title: string }[] }[] }>("/api/bookmarks");
    if (!saved.children.some((f) => f.children.some((b) => b.id === made.id && b.title === "From the extension")))
      throw new Error("the extension's bookmark isn't in Rune Browser's bookmarks");
    await waitForValue(async () => {
      const value = await inView<string | undefined>(
        options,
        `chrome.storage.local.get("bookmarked").then((r) => r.bookmarked)`,
      );
      return value === "From the extension" ? true : undefined;
    }, 10_000).catch(() => {
      throw new Error("chrome.bookmarks.onCreated didn't reach the extension's worker");
    });
    await inView(options, `chrome.bookmarks.remove(${JSON.stringify(made.id)}).then(() => true)`);

    // A site's sign-in: the extension fills it in (webRequest.onAuthRequired), else Rune Browser's dialog asks.
    const titleOf = () => inPage<string>("document.title");
    await page!.eval(
      `document.querySelector('${tab} webview').loadURL("${site.url.origin}/auth/extension").catch(() => {}), true`,
    );
    const byExtension = await waitForValue(
      async () => ((await titleOf())?.startsWith("Signed in") ? titleOf() : undefined),
      15_000,
    );
    if (byExtension !== "Signed in as fixture") throw new Error(`sign-in by the extension: ${byExtension}`);
    await page!.eval(
      `document.querySelector('${tab} webview').loadURL("${site.url.origin}/auth/you").catch(() => {}), true`,
    );
    await page!.waitFor(`!!document.querySelector("[data-auth-dialog]")`, {
      label: "sign-in dialog",
      timeoutMs: 15_000,
    });
    await shot("auth-dialog.png");
    await type("[data-auth-username]", "you");
    await type("[data-auth-password]", "typed");
    await click("[data-auth-submit]");
    const byYou = await waitForValue(
      async () => ((await titleOf())?.startsWith("Signed in") ? titleOf() : undefined),
      15_000,
    );
    if (byYou !== "Signed in as you") throw new Error(`sign-in in the dialog: ${byYou}`);
    return `content script with Chrome's data, badge ${badge}, popup on ${popupUrl}, shortcut → ${stored.command}, onInstalled: ${stored.installed.reason}, bookmarks with their events, sign-ins by the extension and the dialog`;
  });

  await check(
    "extension APIs: history, closed tabs, downloads, site settings, fonts, speech, user scripts, debugger, side panel",
    async () => {
      const id = fixture.extensionId;
      // Its own page in a tab: the chrome.* APIs run there.
      const page_ = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `chrome-extension://${id}/options.html` },
      });
      const ext = `[data-web-tab="${page_.id}"]`;
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${page_.id}"]')`, { label: "its page's tab" });
      await click(`nav li[data-app-id="${page_.id}"]`);
      await waitForValue(
        async () =>
          (await inView<boolean>(ext, `!!(window.chrome && chrome.history && chrome.sidePanel)`)) ? true : undefined,
        20_000,
      );
      const run = <T>(code: string) => inView<T>(ext, `(async () => { ${code} })()`);
      const origin = site.url.origin;

      // History: what this workspace visited, and a visit it adds.
      const history = await run<{ urls: string[]; visits: number; top: number }>(`
        await chrome.history.addUrl({ url: "${origin}/from-extension", title: "Added by the extension" });
        const items = await chrome.history.search({ text: "", startTime: 0, maxResults: 100 });
        const visits = await chrome.history.getVisits({ url: "${origin}/from-extension" });
        const top = await chrome.topSites.get();
        return { urls: items.map((i) => i.url), visits: visits.length, top: top.length };
      `);
      if (!history.urls.includes(`${origin}/from-extension`) || history.visits !== 1 || !history.top)
        throw new Error(`history: ${JSON.stringify(history)}`);

      // A tab it closes is among the recently closed ones, and comes back.
      const sessions = await run<{ closed: string | undefined; restored: string | undefined }>(`
        const tab = await chrome.tabs.create({ url: "${origin}/closed-by-extension", active: false });
        await new Promise((r) => setTimeout(r, 800));
        await chrome.tabs.remove(tab.id);
        await new Promise((r) => setTimeout(r, 300));
        const closed = await chrome.sessions.getRecentlyClosed();
        const restored = await chrome.sessions.restore();
        return { closed: closed[0]?.tab?.url, restored: restored.tab?.url ?? restored.tab?.pendingUrl };
      `);
      if (!sessions.closed?.endsWith("/closed-by-extension") || !sessions.restored?.includes("/closed-by-extension"))
        throw new Error(`sessions: ${JSON.stringify(sessions)}`);
      for (const tab of await apiCall<{ id: string; url: string | null }[]>("/api/apps"))
        if (tab.url?.includes("/closed-by-extension")) await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });

      // A download under a name of its own, followed to the end.
      const download = await run<{ state: string; filename: string; found: number }>(`
        const id = await chrome.downloads.download({ url: "${origin}/download/from-extension.txt", filename: "rune-e2e/by-extension.txt" });
        for (let i = 0; i < 100; i++) {
          const [d] = await chrome.downloads.search({ id });
          if (d && d.state !== "in_progress") return { state: d.state, filename: d.filename, found: (await chrome.downloads.search({ query: ["by-extension"] })).length };
          await new Promise((r) => setTimeout(r, 100));
        }
        return { state: "timed out", filename: "", found: 0 };
      `);
      if (
        download.state !== "complete" ||
        !download.filename.replace(/\\/g, "/").endsWith("rune-e2e/by-extension.txt") ||
        !download.found
      )
        throw new Error(`download: ${JSON.stringify(download)}`);

      // Site settings and fonts are Rune Browser's own (Settings shows the change).
      const before = await run<string>(
        `return (await chrome.contentSettings.javascript.get({ primaryUrl: "${origin}/" })).setting;`,
      );
      await run(
        `await chrome.contentSettings.images.set({ primaryPattern: "https://*.images-off.example/*", setting: "block" });`,
      );
      const font = await run<number>(`return (await chrome.fontSettings.getDefaultFontSize()).pixelSize;`);
      const dnt = await run<unknown>(`return (await chrome.privacy.websites.doNotTrackEnabled.get({})).value;`);
      // Electron's own getInfo would never answer (and hold up the app).
      const storage = await run<number>(`return (await chrome.system.storage.getInfo()).length;`);
      const settingsChange = { before, font, dnt, storage };
      if (settingsChange.before !== "allow" || settingsChange.font !== 16 || settingsChange.dnt !== false || !storage)
        throw new Error(`settings: ${JSON.stringify(settingsChange)}`);
      await waitForValue(async () =>
        (await apiCall<{ browser: { sites: Record<string, { images?: string }> } }>("/api/settings")).browser.sites[
          "images-off.example"
        ]?.images === "block"
          ? true
          : undefined,
      ).catch(() => {
        throw new Error("the site setting didn't reach Settings");
      });
      await run(`await chrome.contentSettings.images.clear({});`);
      await waitForValue(async () =>
        !(await apiCall<{ browser: { sites: Record<string, unknown> } }>("/api/settings")).browser.sites[
          "images-off.example"
        ]
          ? true
          : undefined,
      ).catch(() => {
        throw new Error("clear didn't take the site setting back");
      });
      const voices = await run<number>(`return (await chrome.tts.getVoices()).length;`);

      // A user script runs on the sites it has access to; the debugger and MHTML reach the same tab.
      await run(`
        await chrome.userScripts.unregister();
        await chrome.userScripts.register([{ id: "mark", matches: ["${origin}/*"], js: [{ code: "document.documentElement.dataset.userScript = 'ran'" }] }]);
      `);
      const target = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${origin}/` },
      });
      const targetTab = `[data-web-tab="${target.id}"]`;
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${target.id}"]')`, { label: "site tab" });
      await click(`nav li[data-app-id="${target.id}"]`);
      const marked = await waitForValue(
        async () =>
          (await inView<string>(targetTab, `document.documentElement.dataset.userScript ?? ""`)) === "ran"
            ? "ran"
            : undefined,
        15_000,
      ).catch(() => "no");
      if (marked !== "ran") throw new Error("the user script didn't run");
      // The isolated world it ran in isn't the page's: the page doesn't see the script's variables, only the DOM.
      const debug = await run<{ sum: number; mhtml: number }>(`
        const [tab] = await chrome.tabs.query({ url: "${origin}/" });
        await chrome.debugger.attach({ tabId: tab.id }, "1.3");
        const r = await chrome.debugger.sendCommand({ tabId: tab.id }, "Runtime.evaluate", { expression: "20 + 22", returnByValue: true });
        await chrome.debugger.detach({ tabId: tab.id });
        const blob = await chrome.pageCapture.saveAsMHTML({ tabId: tab.id });
        return { sum: r.result.value, mhtml: blob.size };
      `);
      if (debug.sum !== 42 || debug.mhtml < 100) throw new Error(`debugger/pageCapture: ${JSON.stringify(debug)}`);

      // Its side panel, beside the tabs, from chrome.sidePanel.open.
      await run(
        `const [tab] = await chrome.tabs.query({ active: true }); await chrome.sidePanel.open({ tabId: tab.id });`,
      );
      await page!.waitFor(`!!document.querySelector('[data-extension-side-panel="${id}"] webview')`, {
        label: "side panel",
      });
      const panelText = await waitForValue(async () => {
        const text = await page!
          .eval<string>(
            `document.querySelector('[data-extension-side-panel="${id}"] webview').executeJavaScript("document.body.innerText")`,
          )
          .catch(() => "");
        return text.includes("Fixture side panel") && text.includes("Added by the extension") ? text : undefined;
      }, 15_000).catch(() => "");
      if (!panelText) throw new Error("the side panel's page didn't show the history");
      const beside = await page!.eval<boolean>(`(() => {
        const panel = document.querySelector('[data-extension-side-panel="${id}"]').getBoundingClientRect();
        const content = document.querySelector("[data-content]").getBoundingClientRect();
        return panel.left >= content.right - 1 && panel.width > 300;
      })()`);
      if (!beside) throw new Error("the side panel isn't beside the page");
      await shot("extension-side-panel.png");
      await click(`[data-extension-side-panel="${id}"] [data-close-side-panel]`);
      await page!.waitFor(`!document.querySelector("[data-extension-side-panel]")`, { label: "side panel closed" });
      await run(`await chrome.userScripts.unregister();`);
      for (const tabId of [target.id, page_.id]) await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
      return `history (${history.urls.length} pages), closed and restored a tab, downloaded by-extension.txt, a site setting set and cleared, ${voices} voices, a user script, the debugger, MHTML, the side panel`;
    },
  );

  await check(
    "passkeys: registered and signed in with (Chromium's virtual authenticator), Rune's prompts, the agent refused, a password manager's",
    async () => {
      if (!webTabId) throw new Error("needs the web tab");
      const tabId = webTabId;
      const tab = `[data-web-tab="${tabId}"]`;
      const inPage = <T>(code: string) => inView<T>(tab, code);
      const local = site.url.origin.replace("127.0.0.1", "localhost");
      // Windows shows its own dialog while a request waits (and Rune Browser doesn't); everywhere else, Rune Browser does.
      const ownPrompt = process.platform !== "win32";
      const open = async (path: string) => {
        await inPage(`location.href = ${JSON.stringify(`${local}${path}`)}, true`);
        await waitForValue(
          async () =>
            (await inPage<string>(`location.pathname === ${JSON.stringify(path)} && typeof window.signIn`)) ===
            "function"
              ? true
              : undefined,
          15_000,
        );
      };
      const result = async () => {
        const value = await waitForValue(async () => (await inPage<string | null>("window.r")) ?? undefined, 20_000);
        await inPage("window.r = null, true");
        return value;
      };
      const showing = (kind: string) =>
        page!.waitFor(`document.querySelector('${tab} [data-passkey-prompt]')?.dataset.passkeyPrompt === "${kind}"`, {
          label: `the passkey prompt (${kind})`,
        });
      const failed = (failure: string) =>
        page!.waitFor(`!!document.querySelector('${tab} [data-passkey-failure="${failure}"]')`, {
          label: `the passkey prompt saying why (${failure})`,
        });
      const gone = () =>
        page!.waitFor(`!document.querySelector('${tab} [data-passkey-prompt]')`, { label: "no passkey prompt" });
      const agentRunning = async (running: boolean) => {
        await page!.eval(`window.__runeAgentRunning.set(${JSON.stringify(tabId)}, ${running}), true`);
        // The window tells the main process (an IPC message): give it a moment.
        await Bun.sleep(300);
      };
      await click(`nav li[data-app-id="${tabId}"]`);
      await open("/passkeys");

      // Chromium's virtual authenticator (DevTools' WebAuthn domain) stands in for a security key, without a touch at first.
      const guest = await Page.connect(port, 10_000, (t) => t.type === "webview" && t.url.endsWith("/passkeys"));
      try {
        await guest.send("WebAuthn.enable", { enableUI: false });
        const { authenticatorId } = await guest.send<{ authenticatorId: string }>("WebAuthn.addVirtualAuthenticator", {
          options: {
            protocol: "ctap2",
            transport: "usb",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: false,
          },
        });

        // Waiting for a touch: "Insert your security key and touch it", with Cancel (the page gets Chromium's
        // NotAllowedError, and nothing more is said: the user did it).
        if (ownPrompt) {
          await inPage(`register("ada")`);
          await showing("waiting");
          await shot("passkey-waiting.png");
          await click(`${tab} [data-passkey-cancel]`);
          const cancelled = await result();
          if (cancelled !== "NotAllowedError") throw new Error(`cancelled, the page got ${cancelled}`);
          await gone();
        }

        // Touched: two passkeys made on the key, for ada and bob.
        await guest.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled: true });
        for (const name of ["ada", "bob"]) {
          await inPage(`register(${JSON.stringify(name)})`);
          const made = await result();
          if (made !== `registered ${name}`) throw new Error(`registering ${name}: ${made}`);
        }
        await gone();
        const { credentials } = await guest.send<{ credentials: { rpId: string; isResidentCredential: boolean }[] }>(
          "WebAuthn.getCredentials",
          { authenticatorId },
        );
        if (credentials.length !== 2 || !credentials.every((c) => c.rpId === "localhost" && c.isResidentCredential))
          throw new Error(`the key holds ${JSON.stringify(credentials)}`);

        // Signing in: the key has two accounts for the site, so Rune Browser asks which (Electron refuses without).
        await inPage("signIn()");
        await showing("account");
        await page!.waitFor(
          `document.querySelector('${tab} [data-passkey-prompt]').innerText.includes("bob@example.com")`,
          { label: "the accounts' names" },
        );
        await shot("passkey-accounts.png");
        await click(`${tab} [data-passkey-account="Bob"]`);
        const signedIn = await result();
        if (signedIn !== "signed in as bob") throw new Error(`signing in as bob: ${signedIn}`);
        await gone();

        // Already registered: the key refuses, and Rune Browser says why.
        await inPage(`register("ada", { exclude: true })`);
        const again = await result();
        if (again !== "InvalidStateError") throw new Error(`registering ada again: ${again}`);
        if (ownPrompt) {
          await failed("registered");
          await click(`${tab} [data-passkey-dismiss]`);
          await gone();
        }

        // A passkey kept on this computer: there are none on Linux or macOS, so it's refused right away (Chromium
        // would wait for one forever), with what to use instead.
        if (ownPrompt) {
          const started = Date.now();
          await inPage(`register("carol", { selection: { authenticatorAttachment: "platform" } })`);
          const platform = await result();
          if (platform !== "NotAllowedError") throw new Error(`a passkey on this device: ${platform}`);
          if (Date.now() - started > 5000 * TIMEOUT_SCALE) throw new Error("refused, but not right away");
          await failed("platform");
          await shot("passkey-no-platform.png");
          await click(`${tab} [data-passkey-dismiss]`);
          await gone();
        }

        // While the website agent works in the tab: refused before the key is asked (it would answer at once here),
        // the tab says so with Take over, and the agent's page tools are told.
        await agentRunning(true);
        await inPage("signIn()");
        const refused = await result();
        if (refused !== "NotAllowedError") throw new Error(`with the agent working, the page got ${refused}`);
        await failed("agent");
        await shot("passkey-agent.png");
        const told = await page!.eval<{ blocked?: string }>(
          `window.__runeRpc("page.info", { tabId: ${JSON.stringify(tabId)} })`,
        );
        if (!told.blocked?.includes("passkey")) throw new Error(`the agent was told ${JSON.stringify(told)}`);
        await click(`${tab} [data-passkey-take-over]`);
        await gone();
        await agentRunning(false);
        await inPage("signIn()");
        await showing("account");
        await click(`${tab} [data-passkey-account="Ada"]`);
        const back = await result();
        if (back !== "signed in as ada") throw new Error(`once the agent stopped: ${back}`);

        // A password manager extension's passkeys (its script replaces navigator.credentials in the page's world):
        // it answers, and Rune Browser shows nothing.
        await open("/passkeys-extension");
        if ((await inPage<string | undefined>("document.documentElement.dataset.passkeyShimFirst")) === undefined)
          throw new Error("the extension's script didn't run in the page's world");
        await inPage("signIn()");
        await waitForValue(async () =>
          (await inPage<string | undefined>("document.documentElement.dataset.passkeyExtension")) === "asked"
            ? true
            : undefined,
        );
        if (!(await page!.eval<boolean>(`!document.querySelector('${tab} [data-passkey-prompt]')`)))
          throw new Error("Rune Browser prompted for a request the extension answers");
        const fromExtension = await result();
        if (fromExtension !== "credential from-extension") throw new Error(`with the extension: ${fromExtension}`);
        const shimFirst = await inPage<string>("document.documentElement.dataset.passkeyShimFirst");
        await guest.send("WebAuthn.disable").catch(() => {});
        return `${ownPrompt ? "waiting prompt cancelled, " : ""}two passkeys registered, the account picked and the signature checked, already registered${ownPrompt ? ", no passkey on this device" : ""}, refused while the agent works, a password manager's passkey (Rune's shim ran ${shimFirst === "true" ? "before" : "after"} its script)`;
      } finally {
        await agentRunning(false).catch(() => {});
        guest.close();
      }
    },
  );

  await check(
    "workspaces: icons at the bottom, own tabs and web logins, switching keeps state, reorder, move tabs, shortcuts",
    async () => {
      const tabIds = () =>
        page!.eval<string[]>(`[...document.querySelectorAll("nav li")].map((li) => li.dataset.appId)`);
      const selected = () =>
        page!.eval<string | undefined>(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId`);
      const header = () => page!.eval<string>(currentWorkspaceName);
      const order = () =>
        page!.eval<string[]>(
          `[...document.querySelectorAll("[data-workspace-bar] [data-workspace]")].map((b) => b.dataset.workspace)`,
        );
      const menuOn = async (id: string, label: string) => {
        await page!.eval(`(() => {
        const b = document.querySelector('[data-workspace="${id}"]');
        const r = b.getBoundingClientRect();
        b.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 10, clientY: r.top }));
        return true;
      })()`);
        await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "workspace menu" });
        await click("[data-context-menu] button", label);
      };
      const personal = (await apiCall<{ id: string }[]>("/api/workspaces"))[0]!.id;
      const personalTabs = await tabIds();
      const personalSelected = await selected();

      // "+" at the bottom makes one, and its editor opens next to its icon, the name ready to type.
      await click("[data-new-workspace]");
      await page!.waitFor(`!!document.querySelector("[data-workspace-editor] [data-workspace-name]")`, {
        label: "workspace editor",
      });
      const placement = await page!.eval<{ near: boolean; focused: boolean }>(`(() => {
        const editor = document.querySelector("[data-workspace-editor]").getBoundingClientRect();
        const icon = document.querySelector('[data-workspace="' + document.querySelector("[data-workspace-editor]").dataset.workspaceEditor + '"]').getBoundingClientRect();
        const gap = Math.min(Math.abs(editor.top - icon.bottom), Math.abs(icon.top - editor.bottom));
        return { near: gap < 24 && editor.left <= icon.right && editor.right >= icon.left, focused: document.activeElement?.matches("[data-workspace-name]") };
      })()`);
      if (!placement.near || !placement.focused) throw new Error(`editor: ${JSON.stringify(placement)}`);
      await shot("workspace-new.png");
      await page!.eval(`(() => {
      const input = document.querySelector("[data-workspace-name]");
      input.value = "Client";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return true;
    })()`);
      await page!.waitFor(`${currentWorkspaceName} === "Client"`, { label: "renamed workspace" });
      if ((await tabIds()).length) throw new Error("a new workspace should have no tabs");
      const client = (await apiCall<{ id: string; name: string }[]>("/api/workspaces")).find(
        (w) => w.name === "Client",
      )!;
      if ((await order()).join() !== [personal, client.id].join()) throw new Error(`bar: ${(await order()).join()}`);

      // A web tab here gets its own session: cookies set in Personal's web tab aren't there.
      const tab = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/`, workspaceId: client.id },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab.id}"]')`, {
        label: "tab in the sidebar",
      });
      await click(`nav li[data-app-id="${tab.id}"]`);
      const view = `[data-web-tab="${tab.id}"] webview`;
      await page!.waitFor(
        `document.querySelector('${view}')?.getAttribute("partition") === "persist:web-${client.id}"`,
        { label: "workspace session" },
      );
      await waitForValue(
        async () =>
          (await inView<string>(`[data-web-tab="${tab.id}"]`, `document.querySelector("h1")?.textContent`))
            ? true
            : undefined,
        20_000,
      );
      if (webTabId) await inView(`[data-web-tab="${webTabId}"]`, `document.cookie = "space=personal; path=/"`);
      const clientCookies = await inView<string>(`[data-web-tab="${tab.id}"]`, `document.cookie`);
      if (clientCookies.includes("space=personal")) throw new Error("the Client workspace sees Personal's cookies");

      // An icon in the bar (the same editor, the icon search focused), and Ctrl+Alt+1 / 2.
      await menuOn(client.id, "Change icon…");
      await page!.waitFor(
        `!!document.querySelector('[data-workspace-editor="${client.id}"] [data-icon="briefcase"]') && document.activeElement?.matches("[data-icon-search]")`,
        { label: "workspace editor for the icon" },
      );
      await click(`[data-workspace-editor="${client.id}"] [data-icon="briefcase"]`);
      await waitForValue(async () =>
        (await apiCall<{ id: string; icon: string | null }[]>("/api/workspaces")).find((w) => w.id === client.id)
          ?.icon === "briefcase"
          ? true
          : undefined,
      );
      await page!.waitFor(
        `!!document.querySelector('[data-workspace-editor] [data-workspace-editor-icon] svg') && !!document.querySelector('[data-workspace="${client.id}"] svg')`,
        { label: "the icon shown in the editor and the bar" },
      );
      await shot("workspace-icon.png");
      await click("[data-workspace-editor-done]");
      await page!.waitFor(`!document.querySelector("[data-workspace-editor]")`, { label: "editor closed" });
      // A double-click opens it too; Escape leaves the name as it was.
      await page!.eval(
        `document.querySelector('[data-workspace="${client.id}"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`,
      );
      await page!.waitFor(`!!document.querySelector('[data-workspace-editor="${client.id}"]')`, {
        label: "editor on double-click",
      });
      await page!.eval(`(() => {
        const input = document.querySelector("[data-workspace-name]");
        input.value = "Not this";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      })()`);
      await page!.waitFor(`!document.querySelector("[data-workspace-editor]")`, { label: "editor closed by Escape" });
      await Bun.sleep(300);
      if (
        (await apiCall<{ id: string; name: string }[]>("/api/workspaces")).find((w) => w.id === client.id)?.name !==
        "Client"
      )
        throw new Error("Escape renamed the workspace");
      await shot("workspaces.png");
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", code: "Digit1", ${mod}: true, altKey: true, bubbles: true })), true`,
      );
      await page!.waitFor(`${currentWorkspaceName} === "Personal"`, { label: "Ctrl+Alt+1" });
      const back = await tabIds();
      if (back.join() !== personalTabs.join())
        throw new Error(`Personal's tabs changed: ${back.join()} vs ${personalTabs.join()}`);
      await waitForValue(async () => ((await selected()) === personalSelected ? true : undefined), 5_000).catch(
        () => {},
      );
      if ((await selected()) !== personalSelected) throw new Error("the tab selected in Personal wasn't restored");
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", code: "Digit2", ${mod}: true, altKey: true, bubbles: true })), true`,
      );
      await page!.waitFor(`${currentWorkspaceName} === "Client"`, { label: "Ctrl+Alt+2" });
      await click(`[data-workspace="${personal}"]`);
      await page!.waitFor(`${currentWorkspaceName} === "Personal"`, { label: "clicked Personal" });

      // Reordered from its menu (saved); a tab dropped on a workspace moves there.
      await menuOn(client.id, "Move left");
      await page!.waitFor(
        `[...document.querySelectorAll("[data-workspace-bar] [data-workspace]")][0]?.dataset.workspace === "${client.id}"`,
        { label: "reordered" },
      );
      // The bar reorders right away; the server has it a moment later.
      await waitForValue(async () =>
        (await apiCall<{ id: string }[]>("/api/workspaces"))[0]!.id === client.id ? true : undefined,
      ).catch(() => {
        throw new Error("the order wasn't saved");
      });
      const moving = personalTabs.at(-1)!;
      await page!.eval(`(() => {
      const from = document.querySelector('nav li[data-app-id="${moving}"]');
      const to = document.querySelector('[data-workspace="${client.id}"]');
      const dataTransfer = new DataTransfer();
      const at = { bubbles: true, cancelable: true, dataTransfer };
      from.dispatchEvent(new DragEvent("dragstart", at));
      to.dispatchEvent(new DragEvent("dragover", at));
      to.dispatchEvent(new DragEvent("drop", at));
      from.dispatchEvent(new DragEvent("dragend", at));
      return true;
    })()`);
      await waitForValue(async () =>
        (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find((t) => t.id === moving)
          ?.workspaceId === client.id
          ? true
          : undefined,
      );
      await apiCall(`/api/apps/${moving}/move`, { method: "POST", body: { workspaceId: personal } });
      await menuOn(client.id, "Move right");
      await page!.waitFor(
        `[...document.querySelectorAll("[data-workspace-bar] [data-workspace]")][0]?.dataset.workspace === "${personal}"`,
        { label: "order back" },
      );

      // Deleted from its menu, with its tabs.
      await menuOn(client.id, "Delete workspace");
      await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
      await click("[data-confirm-dialog] [data-confirm]");
      await page!.waitFor(`!document.querySelector('[data-workspace="${client.id}"]')`, { label: "deleted" });
      if ((await apiCall<unknown[]>("/api/workspaces")).length !== 1) throw new Error("the workspace wasn't deleted");
      return `named and given an icon in its editor (next to its icon), separate cookies, shortcuts, reorder, moved a tab by dropping it; ${await header()} restored`;
    },
  );

  await check("command bar: finds tabs and commands, routes free text", async () => {
    const bar = "[data-command-bar]";
    const openBar = async () => {
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ${mod}: true, bubbles: true })), true`,
      );
      await page!.waitFor(`!!document.querySelector("${bar} input")`, { label: "command bar" });
    };
    const key = (k: string) =>
      page!.eval(
        `document.querySelector("${bar} input").dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true })), true`,
      );
    /** Types into the bar; resolves with the first result's id. */
    const search = async (text: string, expected: string) => {
      await type(`${bar} input`, text);
      await page!.waitFor(
        `document.querySelector("${bar} [data-index='0']")?.dataset.command === ${JSON.stringify(expected)}`,
        {
          label: `"${text}" → ${expected}`,
          timeoutMs: 5_000,
        },
      );
    };
    const selected = () =>
      page!.eval<string | undefined>(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId`);

    await openBar();
    await search("open settings", "open.settings");
    await key("Enter");
    await page!.waitFor(`!!document.querySelector("[data-settings]")`, { label: "settings page" });

    const name = (await apiCall<{ id: string; name: string }[]>("/api/apps")).find((a) => a.id === firstTabId)!.name;
    await openBar();
    await search(name, `tab:${firstTabId}`);
    await key("Enter");
    await page!.waitFor(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${firstTabId}"`, {
      label: "the tab selected",
    });

    // Commands that ask for text first.
    await openBar();
    await search("rename tab", "tab.rename");
    await key("Enter");
    await page!.waitFor(`!!document.querySelector("${bar} [data-command-asking]")`, { label: "asks for the name" });
    await type(`${bar} input`, "Renamed from the bar");
    await key("Enter");
    await page!.waitFor(
      `document.querySelector('nav li[data-app-id="${firstTabId}"]')?.innerText.includes("Renamed from the bar")`,
      { label: "renamed" },
    );
    await apiCall(`/api/apps/${firstTabId}`, { method: "PATCH", body: { name } });

    // Free text: a URL opens, a sentence goes to the agent.
    await openBar();
    await search("example.com/docs", "route.open");
    await search("add a dark mode toggle to the header", "route.ask");
    await Bun.sleep(200); // the fade-in
    await shot("command-bar.png");
    await key("Escape");
    await page!.waitFor(`!document.querySelector("${bar}")`, { label: "closed" });
    if ((await selected()) !== firstTabId) throw new Error("the selected tab changed");
    return `opened ${name}, renamed it`;
  });

  await check(
    "full access: switched on in Settings after a warning, shown in the agent sidebar, switched off there",
    async () => {
      await openSettingsAt("agent");
      await page!.waitFor(`!!document.querySelector("[data-permission-mode]")`, { label: "permissions setting" });
      await click("[data-permission-mode] button", "Full access");
      await page!.waitFor(`document.querySelector("[data-confirm-dialog]")?.innerText.includes("A web page can try")`, {
        label: "warning",
      });
      await shot("full-access-warning.png");
      await click("[data-confirm-dialog] [data-confirm]");
      await waitForValue(async () =>
        (await apiCall<{ agent: { permissions: string } }>("/api/settings")).agent.permissions === "full"
          ? true
          : undefined,
      );
      await click(`nav li[data-app-id="${firstTabId}"]`);
      const panel = `[data-agent-for="${firstTabId}"]`;
      if (!(await page!.eval<boolean>(`!!document.querySelector('${panel}')`)))
        await click(`[data-tab-chrome="${firstTabId}"] [data-agent-show]`);
      // Under the composer, the permissions say so; switched back from their menu.
      await page!.waitFor(`!!document.querySelector('${panel} [data-access-picker][data-full-access]')`, {
        label: "full access shown",
      });
      await click(`${panel} [data-access-picker]`);
      await page!.waitFor(
        `!!document.querySelector('[data-access-menu] [data-menu-item="full"][aria-checked="true"]')`,
        {
          label: "permissions menu",
        },
      );
      await shot("access-menu.png");
      await click('[data-access-menu] [data-menu-item="ask"]');
      await page!.waitFor(`!document.querySelector("[data-full-access]")`, { label: "back to asking" });
      await waitForValue(async () =>
        (await apiCall<{ agent: { permissions: string } }>("/api/settings")).agent.permissions === "ask"
          ? true
          : undefined,
      );
      return "on with a warning, badge shown, back to asking";
    },
  );

  await check("settings: categories in a sidebar, theme presets apply and prompt additions are saved", async () => {
    await openSettingsAt("appearance");
    await page!.waitFor(`!!document.querySelector("[data-settings] [data-preset]")`, { label: "settings page" });
    // Its sidebar lists the categories and Rune Browser's pages; only the chosen one is shown.
    const nav = await page!.eval<string[]>(
      `[...document.querySelectorAll("[data-settings-nav]")].map((b) => b.dataset.settingsNav)`,
    );
    for (const id of [
      "general",
      "appearance",
      "workspace",
      "agent",
      "permissions",
      "history",
      "schedules",
      "mods",
      "activity",
    ]) {
      if (!nav.includes(id)) throw new Error(`settings sidebar: ${nav.join(", ")}`);
    }
    if (await page!.eval<boolean>(`!!document.querySelector("[data-provider-row]")`))
      throw new Error("another category is shown too");
    const pageBg = () =>
      page!.eval<string>(`getComputedStyle(document.querySelector("[data-content]")).backgroundColor`);
    await click("[data-preset]", "Ocean");
    await page!.waitFor(`document.querySelector('[data-settings] input[type="color"]')?.value === "#0284c7"`, {
      label: "Ocean accent",
    });
    await Bun.sleep(300); // let color transitions finish
    await shot("settings.png");
    await openSettingsAt("agent");
    await page!.eval(`(() => {
      const t = document.querySelector('textarea[name="webInstructions"]');
      t.value = "Amounts are in EUR.";
      t.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await waitForValue(async () => {
      const s = await apiCall<{ agent: { webInstructions: string }; theme: { accent?: string } }>("/api/settings");
      return s.agent.webInstructions === "Amounts are in EUR." && s.theme.accent === "#0284c7" ? true : undefined;
    });
    await openSettingsAt("providers");
    const rows = await page!.eval<string[]>(
      `[...document.querySelectorAll("[data-provider-row]")].map((r) => r.dataset.providerRow + ":" + r.querySelector("[data-provider-state]")?.dataset.providerState)`,
    );
    if (rows.length !== 3) throw new Error(`provider rows: ${rows.join(", ")}`);
    await shot("settings-providers.png");
    // Searching shows only the matching rows, from every category, and narrows the sidebar to those categories.
    await type("[data-settings-search]", "third-party cookies");
    await page!.waitFor(
      `[...document.querySelectorAll("[data-search-page]")].filter((p) => p.style.display !== "none").map((p) => p.dataset.searchPage).join() === "browser-privacy" && [...document.querySelectorAll('[data-search-page="browser-privacy"] [data-setting-row]')].filter((r) => r.offsetParent).length === 1`,
      { label: "search: one row, in Privacy and security" },
    );
    const navShown = await page!.eval<string>(
      `[...document.querySelectorAll("[data-settings-nav]")].map((b) => b.dataset.settingsNav).join()`,
    );
    if (navShown !== "browser-privacy") throw new Error(`sidebar while searching: ${navShown}`);
    await shot("settings-search.png");
    await type("[data-settings-search]", "nothing matches this");
    await page!.waitFor(`!!document.querySelector("[data-settings-no-results]")`, { label: "no results" });
    await type("[data-settings-search]", "");
    await page!.waitFor(`!document.querySelector("[data-settings-results]")`, { label: "search cleared" });
    // Resetting goes back to Rune's palette (the icon's cream and burnt orange), in light and dark.
    await openSettingsAt("appearance");
    await click("[data-preset]", "Default");
    await click('[data-settings] [role="radio"]', "System");
    const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
    const paletteShown = async (mode: Mode) => {
      // The background is the palette's, and the accent field shows the palette's accent as the default.
      await page!.waitFor(
        `getComputedStyle(document.querySelector("[data-content]")).backgroundColor === ${JSON.stringify(rgb(base[mode].bg))} && document.querySelector('[data-settings] input[type="color"]')?.value === ${JSON.stringify(base[mode].accent)}`,
        { label: `Rune's palette (${mode})` },
      );
      await Bun.sleep(300); // let color transitions finish
      await shot(`settings-${mode}.png`);
    };
    const systemMode = (await page!.eval<boolean>(`matchMedia("(prefers-color-scheme: dark)").matches`))
      ? "dark"
      : "light";
    await paletteShown(systemMode);
    const otherMode = systemMode === "dark" ? "light" : "dark";
    await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: otherMode }] });
    try {
      await paletteShown(otherMode);
    } finally {
      await page!.send("Emulation.setEmulatedMedia", { features: [] });
    }
    return `${nav.length} categories; ${rows.join(", ")}; background ${await pageBg()} after reset`;
  });

  await check(
    "browser settings: their own section, site controls, permissions, JavaScript, Do Not Track, fonts, zoom, search, clearing data, import",
    async () => {
      let step = "start";
      try {
        return await browserChecks();
      } catch (err) {
        throw new Error(`${step}: ${(err as Error).message}`);
      }
      async function browserChecks() {
        type Browser = {
          search: { engine: string };
          sites: Record<string, Record<string, string>>;
          fonts: { size: number };
          languages: { preferred: string[] };
          zoom: { default: number };
        };
        const savedBrowser = async () => (await apiCall<{ browser: Browser }>("/api/settings")).browser;
        const choose = (selector: string, value: string) =>
          page!.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error("not found: " + ${JSON.stringify(selector)});
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`);
        const confirm = async () => {
          await page!.waitFor(`!!document.querySelector("[data-confirm-dialog]")`, { label: "confirm dialog" });
          await click("[data-confirm-dialog] [data-confirm]");
        };

        // Settings: the browser's settings are a group of their own, apart from Rune Browser's.
        step = "settings groups";
        await openSettingsAt("browser-privacy");
        // Each group's categories, with the parts shown on their pages (General: Search engine…).
        const groups = await page!.eval<Record<string, string[]>>(
          `Object.fromEntries([...document.querySelectorAll('[aria-label="Settings categories"] [data-settings-group]')].map((g) => [g.dataset.settingsGroup, [...g.querySelectorAll("[data-settings-nav]")].flatMap((b) => [b.dataset.settingsNav, ...b.dataset.settingsParts.split(" ")])]))`,
        );
        for (const id of [
          "browser-privacy",
          "browser-sites",
          "browser-search",
          "browser-startup",
          "browser-appearance",
          "browser-languages",
          "browser-downloads",
          "browser-import",
          "browser-reset",
          "extensions",
        ])
          if (!groups.browser?.includes(id)) throw new Error(`browser group: ${JSON.stringify(groups)}`);
        if (groups.agents?.some((id) => id.startsWith("browser-")) || !groups.agents?.includes("agent"))
          throw new Error(`Rune Browser's group: ${JSON.stringify(groups)}`);
        await shot("settings-browser-privacy.png");

        // A web tab on the test site: its feed page loads with JavaScript and sets a cookie.
        step = "feed page";
        const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
        await newTab();
        const tabId = await page!.waitFor<string>(
          `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
          { label: "web tab" },
        );
        const tab = `[data-web-tab="${tabId}"]`;
        const inPage = <T>(code: string) => inView<T>(tab, code);
        const go = async (url: string, title: string) => {
          await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
          await page!.eval(`(() => {
          const input = document.querySelector('${chromeFor(tab)} [data-address]');
          input.value = ${JSON.stringify(url)};
          input.dispatchEvent(new InputEvent("input", { bubbles: true }));
          input.form.requestSubmit();
          return true;
        })()`);
          await page!.waitFor(
            `document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes(${JSON.stringify(title)})`,
            {
              timeoutMs: 20_000,
              label: title,
            },
          );
        };
        const status = () => inPage<string>(`document.getElementById("status")?.textContent ?? ""`);
        const reloadFeed = async () => {
          await inPage(`location.reload(), true`);
          await Bun.sleep(300);
          await waitForValue(async () =>
            (await inPage<string>(`document.readyState`)) === "complete" ? true : undefined,
          );
        };
        await go(`${site.url.origin}/feed`, "Feed");
        await waitForValue(async () => ((await status()) === "Loaded 2 items" ? true : undefined), 15_000);
        if (!(await inPage<string>(`document.cookie`)).includes("sid=")) throw new Error("no cookie set");
        // Sites can't use notifications until you allow them.
        step = "notifications refused";
        const before = await inPage<string>(`Notification.permission`);
        if (before === "granted") throw new Error("notifications allowed by default");

        // The site controls in the address bar: allow notifications, block JavaScript.
        step = "site controls";
        await click(`${chromeFor(tab)} [data-site-info-button]`);
        await page!.waitFor(`!!document.querySelector('[data-site-info="127.0.0.1"]')`, { label: "site controls" });
        await choose('[data-site-info-setting="notifications"]', "allow");
        await choose('[data-site-info-setting="javascript"]', "block");
        await page!.waitFor(`!!document.querySelector("[data-site-info-reload]")`, { label: "reload to apply" });
        await shot("site-info.png");
        await waitForValue(async () => {
          const b = await savedBrowser();
          return b.sites["127.0.0.1"]?.javascript === "block" && b.sites["127.0.0.1"]?.notifications === "allow"
            ? true
            : undefined;
        });
        await click("[data-site-info-reload]");
        await Bun.sleep(500);
        await waitForValue(async () =>
          (await inPage<string>(`document.readyState`)) === "complete" ? true : undefined,
        );
        await Bun.sleep(800);
        if ((await status()) !== "Loading…") throw new Error(`JavaScript ran although it's blocked: ${await status()}`);
        const after = await inPage<string>(`Notification.permission`);
        if (after !== "granted") throw new Error(`notifications: ${after}`);
        await page!.eval(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
        );

        // Back to the default: JavaScript runs again.
        step = "JavaScript back";
        await click(`${chromeFor(tab)} [data-site-info-button]`);
        await page!.waitFor(`!!document.querySelector('[data-site-info="127.0.0.1"]')`, { label: "site controls" });
        await choose('[data-site-info-setting="javascript"]', "");
        await click("[data-site-info-reload]");
        await page!.eval(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
        );
        await waitForValue(async () => ((await status()) === "Loaded 2 items" ? true : undefined), 15_000);

        // Do Not Track goes out with requests once it's on.
        step = "Do Not Track";
        await openSettingsAt("browser-privacy");
        await click('[data-do-not-track] [role="switch"]');
        await waitForValue(async () =>
          (await apiCall<{ browser: { privacy: { doNotTrack: boolean } } }>("/api/settings")).browser.privacy.doNotTrack
            ? true
            : undefined,
        );
        await click(`nav li[data-app-id="${tabId}"]`);
        await waitForValue(async () => {
          await reloadFeed();
          return siteSeen.at(-1)?.dnt === "1" ? true : undefined;
        }, 15_000);
        await openSettingsAt("browser-privacy");
        await click('[data-do-not-track] [role="switch"]');

        // Fonts: a bigger default size, in the open page too.
        step = "fonts";
        await openSettingsAt("browser-appearance");
        await choose("[data-font-size]", "20");
        await shot("settings-browser-fonts.png");
        const fontSize = await waitForValue(async () => {
          const size = await inPage<string>(`getComputedStyle(document.body).fontSize`);
          return size === "20px" ? size : undefined;
        }, 10_000).catch(async () => inPage<string>(`getComputedStyle(document.body).fontSize`));
        if (fontSize !== "20px") throw new Error(`font size in the open page: ${fontSize}`);

        // Page zoom: the default applies to open pages; a site's own zoom is remembered.
        step = "page zoom";
        await choose("[data-default-zoom]", "1.25");
        await page!.waitFor(`Math.abs(document.querySelector('${tab} webview').getZoomFactor() - 1.25) < 0.01`, {
          label: "default zoom in the open page",
        });
        await choose("[data-default-zoom]", "1");
        await choose("[data-font-size]", "16");

        // Site settings: all sites (with the test site's cookies), and one site's page.
        step = "site settings";
        await openSettingsAt("browser-sites");
        await page!.waitFor(`!!document.querySelector('[data-site-row="127.0.0.1"]')`, {
          label: "the test site in all sites",
        });
        await shot("settings-browser-sites.png");
        await click('[data-site-row="127.0.0.1"]');
        await page!.waitFor(`!!document.querySelector('[data-site-details="127.0.0.1"]')`, { label: "site details" });
        await page!.waitFor(`document.querySelector('[data-site-details="127.0.0.1"]').innerText.includes("cookie")`, {
          label: "the site's cookies",
        });
        await click("[data-reset-site]");
        await waitForValue(async () => ((await savedBrowser()).sites["127.0.0.1"] ? undefined : true));
        await click("[data-site-back]");

        // Search engine: a custom one is used by the address bar.
        step = "search engine";
        await openSettingsAt("browser-search");
        await choose("[data-search-engine]", "custom");
        await page!.waitFor(`!!document.querySelector("[data-search-url]")`, { label: "custom engine fields" });
        await type("[data-search-name]", "Test search");
        await type("[data-search-url]", `${site.url.origin}/act-done?q=%s`);
        await click(`nav li[data-app-id="${tabId}"]`);
        await go("rune settings", "Searched");
        const results = await inPage<string>(`document.querySelector("h1").textContent`);
        if (results !== "Results for rune settings") throw new Error(`searched: ${results}`);

        // Ctrl+Shift+Delete (macOS Cmd+Shift+Backspace) opens Clear browsing data. For a time range, cookies go
        // for the sites visited in it (Electron can't clear them by time): the test site's, here. Checked on the
        // feed page, whose cookie it is.
        step = "clearing data for a time range";
        await go(`${site.url.origin}/feed`, "Feed");
        await waitForValue(async () => ((await inPage<string>(`document.cookie`)).includes("sid=") ? true : undefined));
        const macKeys = process.platform === "darwin";
        await page!.eval(
          `window.dispatchEvent(new KeyboardEvent("keydown", { key: "${macKeys ? "Backspace" : "Delete"}", code: "${macKeys ? "Backspace" : "Delete"}", ${macKeys ? "metaKey" : "ctrlKey"}: true, shiftKey: true, bubbles: true })), true`,
        );
        await page!.waitFor(`!!document.querySelector('[data-settings-part="browser-clear"] [data-clear-range]')`, {
          label: "Clear browsing data",
        });
        await choose("[data-clear-range]", "hour");
        await click("[data-clear-history]");
        await click("[data-clear-data]");
        await confirm();
        // Back to the defaults (all time, history too) for the clearing below.
        await choose("[data-clear-range]", "all");
        await click("[data-clear-history]");
        await click(`nav li[data-app-id="${tabId}"]`);
        await waitForValue(async () => ((await inPage<string>(`document.cookie`)) === "" ? true : undefined), 10_000);
        await reloadFeed();
        await waitForValue(async () => ((await inPage<string>(`document.cookie`)).includes("sid=") ? true : undefined));

        // Clearing cookies and site data of this workspace.
        step = "clearing data";
        await openSettingsAt("browser-privacy");
        await click("[data-clear-data]");
        await confirm();
        await click(`nav li[data-app-id="${tabId}"]`);
        await waitForValue(async () => ((await inPage<string>(`document.cookie`)) === "" ? true : undefined), 10_000);

        // Import from another browser: the fixture profile's search engine, a site's permission, fonts, languages.
        step = "import";
        await openSettingsAt("browser-import");
        await page!.waitFor(`!!document.querySelector('[data-import-part="search"]:not(:disabled)')`, {
          label: "the profile's settings",
          timeoutMs: 15_000,
        });
        await shot("settings-browser-import.png");
        await click("[data-import-run]");
        const imported = await waitForValue(async () => {
          const b = await savedBrowser();
          return b.search.engine === "google" && b.sites["imported.example.com"]?.notifications === "allow"
            ? b
            : undefined;
        });
        if (imported.fonts.size !== 18 || imported.languages.preferred.join(",") !== "de-DE,en-US")
          throw new Error(`imported: ${JSON.stringify(imported)}`);

        // Reset: the browser settings go back to their defaults.
        step = "reset";
        await openSettingsAt("browser-reset");
        await click("[data-reset-browser]");
        await confirm();
        await waitForValue(async () => {
          const b = await savedBrowser();
          return b.search.engine === "duckduckgo" && !Object.keys(b.sites).length && b.fonts.size === 16
            ? true
            : undefined;
        });
        // Its tab goes, so later checks don't find its pages.
        await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
        await page!.waitFor(`!document.querySelector('nav li[data-app-id="${tabId}"]')`, { label: "tab closed" });
        return `groups ${Object.keys(groups).join(" / ")}; notifications ${before} → ${after}; JavaScript blocked and back; DNT sent; font ${fontSize}; searched; cookies cleared; imported and reset`;
      }
    },
  );

  await check(
    "updates: About shows the version, that runs from source don't update, and the channel is remembered",
    async () => {
      await openSettingsAt("about");
      const version = (await Bun.file("package.json").json()).version as string;
      await page!.waitFor(
        `document.querySelector('[data-section="updates"]')?.innerText.includes("Rune Browser ${version}")`,
        { label: "version" },
      );
      await page!.waitFor(
        `!!document.querySelector('[data-update-state="unsupported"]') && document.querySelector('[data-section="updates"]').innerText.includes("installed builds")`,
        {
          label: "not updating from source",
        },
      );
      await click('[data-section="updates"] [role="radio"]', "Daily");
      await page!.waitFor(
        `document.querySelector('[data-section="updates"] [role="radio"][aria-checked="true"]')?.innerText === "Daily"`,
        { label: "daily selected" },
      );
      const stored = await page!.eval<{ channel: string }>(`window.rune.updates.get()`);
      if (stored.channel !== "daily") throw new Error(`channel: ${stored.channel}`);
      await shot("settings-about.png");
      await click('[data-section="updates"] [role="radio"]', "Stable");
      await page!.waitFor(
        `document.querySelector('[data-section="updates"] [role="radio"][aria-checked="true"]')?.innerText === "Stable"`,
        { label: "stable again" },
      );
      return `${version}, daily remembered`;
    },
  );

  await check(
    "devtools: console, metrics, traces, accessibility, styles, storage, coverage and emulation for agents",
    async () => {
      await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
      const tab = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/devtools` },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab.id}"]')`, {
        label: "web tab in the sidebar",
      });
      await click(`nav li[data-app-id="${tab.id}"]`);
      const rpcOn = <T>(tabId: string, method: string, params: object = {}) =>
        page!.eval<T>(`window.__runeRpc(${JSON.stringify(method)}, ${JSON.stringify({ tabId, ...params })})`);
      const dt = <T>(command: string, params: object = {}) => rpcOn<T>(tab.id, "devtools", { command, params });
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${tab.id}"]')?.innerText.includes("DevTools page")`,
        { timeoutMs: 20_000, label: "devtools page" },
      );

      // A website's console is captured once an agent asks; a reload shows what the page does.
      type Console = { startedNow: boolean; entries: { level: string; text: string }[] };
      const first = await dt<Console>("console");
      if (!first.startedNow) throw new Error("the web tab's console was captured before an agent asked");
      await rpcOn(tab.id, "page.reload");
      const logged = await waitForValue(async () => {
        const c = await dt<Console>("console");
        return c.entries.some((e) => e.level === "exception") ? c : undefined;
      }, 15_000);
      const text = logged.entries.map((e) => `${e.level}: ${e.text}`).join("\n");
      for (const expected of [
        "log: hello from devtools {answer: 42}",
        "warn: careful with",
        "exception: Error: boom from the page",
      ]) {
        if (!text.includes(expected)) throw new Error(`console: ${text}`);
      }
      if (text.includes("c2lnbmF0dXJlLXNlY3JldA")) throw new Error("a token reached the console log");

      // (Offscreen rendering reports no first paint, but the largest one; on macOS neither.)
      const metrics = await dt<{ lcp: number | null; load: number | null; runtime: Record<string, unknown> }>(
        "metrics",
      );
      if (
        (typeof metrics.lcp !== "number" && process.platform !== "darwin") ||
        typeof metrics.load !== "number" ||
        !metrics.runtime.Nodes
      )
        throw new Error(`metrics: ${JSON.stringify(metrics)}`);

      // A trace of an interaction finds the slow function behind it, and is saved for Chrome DevTools.
      type Trace = {
        analysis: {
          hotFunctions: { name: string; selfMs: number }[];
          longTasks: unknown[];
          vitals: Record<string, number | null>;
        };
        file: string;
        events: number;
      };
      const traced = await dt<Trace>("trace", { interaction: `document.getElementById("target").click()`, seconds: 1 });
      const hot = traced.analysis.hotFunctions.find((f) => f.name === "slowWork");
      if (!hot || hot.selfMs < 40)
        throw new Error(`hot functions: ${JSON.stringify(traced.analysis.hotFunctions.slice(0, 5))}`);
      if (!existsSync(traced.file) || !JSON.parse(readFileSync(traced.file, "utf8")).traceEvents.length)
        throw new Error(`no trace file at ${traced.file}`);
      const loaded = await dt<Trace>("trace", { reload: true, seconds: 1 });
      if (typeof loaded.analysis.vitals.loadMs !== "number" || typeof loaded.analysis.vitals.lcpMs !== "number")
        throw new Error(`load trace vitals: ${JSON.stringify(loaded.analysis.vitals)}`);

      // Screenshots of one element and of the whole page, for the agent to look at.
      type Shot = { data: string; width: number; height: number };
      const element = await dt<Shot>("screenshot", { selector: "#target" });
      const whole = await dt<Shot>("screenshot", { fullPage: true });
      if (!element.data || element.width > 200 || element.height > 100 || whole.height < element.height)
        throw new Error(`screenshots: element ${element.width}×${element.height}, page ${whole.width}×${whole.height}`);
      await Bun.write(join(outDir, "devtools-element.jpg"), Buffer.from(element.data, "base64"));
      const ax = await dt<{ lines: string[] }>("accessibility");
      if (!ax.lines.some((l) => l.includes('button "Save the draft"')))
        throw new Error(`accessibility: ${ax.lines.slice(0, 10).join(" | ")}`);
      const styles = await dt<{ rules: { selector: string; props: string[] }[]; computed: Record<string, string> }>(
        "styles",
        { selector: "#target" },
      );
      if (styles.rules[0]?.selector !== "#target.box" || styles.computed.color !== "rgb(1, 2, 3)")
        throw new Error(`styles: ${JSON.stringify(styles).slice(0, 400)}`);

      // Storage: cookie values and credential-like values stay hidden on websites.
      const storage = await dt<{
        cookies: { name: string; value: string }[];
        localStorage: { key: string; value: string }[];
      }>("storage");
      const cookie = storage.cookies.find((c) => c.name === "session");
      const token = storage.localStorage.find((e) => e.key === "authToken");
      const theme = storage.localStorage.find((e) => e.key === "theme");
      if (cookie?.value !== "[redacted]" || token?.value !== "[redacted]" || theme?.value !== "dark")
        throw new Error(`storage: ${JSON.stringify(storage).slice(0, 400)}`);

      const coverage = await dt<{ files: { url: string; type: string }[] }>("coverage", { seconds: 0 });
      if (!coverage.files.some((f) => f.type === "css") || !coverage.files.some((f) => f.type === "js"))
        throw new Error(`coverage: ${JSON.stringify(coverage)}`);

      // Emulating a phone changes the page's viewport, until it's reset.
      // (The page has no viewport meta tag, so like on a real phone its layout is 980px wide: the screen is the device's.)
      const device = () =>
        page!.eval<string>(
          `document.querySelector('[data-web-tab="${tab.id}"] webview').executeJavaScript("screen.width + ' ' + matchMedia('(prefers-color-scheme: dark)').matches + ' ' + navigator.maxTouchPoints")`,
        );
      const normal = await device();
      await dt("emulate", { device: "iphone-15", colorScheme: "dark" });
      if ((await device()) !== "393 true 5") throw new Error(`emulated: ${await device()}`);
      await shot("devtools-emulate.png");
      await dt("emulate", { reset: true });
      if ((await device()) !== normal) throw new Error(`emulation wasn't reset: ${await device()} (was ${normal})`);

      await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
      return `console (${logged.entries.length}), element screenshot ${element.width}×${element.height}, slowWork ${hot.selfMs} ms in a ${traced.events}-event trace, a11y, styles, storage hidden, ${coverage.files.length} coverage files, emulation`;
    },
  );

  await check("sources: code attached to a tab for its agent, shown above the composer, removed again", async () => {
    await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
    const folder = join(mkdtempSync(join(tempDir, "rune-e2e-source-")), "shop-frontend");
    mkdirSync(join(folder, "src"), { recursive: true });
    writeFileSync(join(folder, "src", "cart.ts"), "export const cart = [];\n");
    const tab = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/` },
    });
    await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab.id}"]')`, { label: "tab in the sidebar" });
    await click(`nav li[data-app-id="${tab.id}"]`);
    // The agent sidebar is closed on web tabs until it's opened (Ctrl+I).
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ${mod}: true, bubbles: true })), true`,
    );
    const panel = `[data-agent-for="${tab.id}"]`;
    await page!.waitFor(`!!document.querySelector('${panel} [data-composer-plus]')`, { label: "+ button" });
    const source = await apiCall<{ id: string }>(`/api/apps/${tab.id}/sources`, { method: "POST", body: { folder } });
    await page!.waitFor(
      `document.querySelector('${panel} [data-composer-below] [data-source-chip="${source.id}"]')?.innerText.includes("shop-frontend")`,
      { label: "folder chip under the composer" },
    );
    // The + menu adds folders (and attaches files); there's no repository form.
    await click(`${panel} [data-composer-plus]`);
    await page!.waitFor(`!!document.querySelector('[data-composer-menu] [data-menu-item="add-folder"]')`, {
      label: "+ menu",
    });
    await shot("sources.png");
    const items = await page!.eval<string>(`document.querySelector("[data-composer-menu]").innerText`);
    if (/git|repositor/i.test(items)) throw new Error(`the + menu still offers a repository: ${items}`);
    await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
    await page!.waitFor(`!document.querySelector("[data-composer-menu]")`, { label: "menu closed" });
    await click(`${panel} [data-source-chip="${source.id}"] [data-source-remove]`);
    await page!.waitFor(`!document.querySelector('${panel} [data-source-chip]')`, { label: "chip removed" });
    if ((await apiCall<unknown[]>(`/api/apps/${tab.id}/sources`)).length) throw new Error("the source wasn't removed");
    if (!existsSync(join(folder, "src", "cart.ts"))) throw new Error("removing it touched the folder");
    await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
    rmSync(dirname(folder), { recursive: true, force: true });
    return "folder chip under the composer, the + menu adds folders only, removed (folder untouched)";
  });

  await check(
    "attachments: an image dropped on the agent's composer shows as a thumbnail, and can be removed",
    async () => {
      await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
      const tab = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/` },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab.id}"]')`, {
        label: "tab in the sidebar",
      });
      await click(`nav li[data-app-id="${tab.id}"]`);
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ${mod}: true, bubbles: true })), true`,
      );
      const panel = `[data-agent-for="${tab.id}"]`;
      await page!.waitFor(`!!document.querySelector('${panel} [data-composer]')`, { label: "composer" });
      // A 1×1 PNG and a text file, dropped like from a file manager.
      await page!.eval(`(() => {
      const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([png], "shot.png", { type: "image/png" }));
      data.items.add(new File(["# notes"], "notes.md", { type: "text/markdown" }));
      document.querySelector('${panel} [data-composer]').dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
      return true;
    })()`);
      await page!.waitFor(`document.querySelectorAll('${panel} [data-attachment]').length === 2`, {
        label: "two attachments",
        timeoutMs: 15_000,
      });
      await page!.waitFor(`document.querySelector('${panel} [data-attachment] img')?.naturalWidth === 1`, {
        label: "thumbnail loaded",
      });
      await shot("attachments.png");
      await click(`${panel} [data-attachment] button`);
      await page!.waitFor(`document.querySelectorAll('${panel} [data-attachment]').length === 1`, {
        label: "one removed",
      });
      await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
      return "image thumbnail and a file chip; removed one";
    },
  );

  await check(
    "files: dropped on the tab list they open in tabs, on a tab in that tab; pages can't open files",
    async () => {
      await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
      const dir = mkdtempSync(join(tempDir, "rune-e2e-files-"));
      const note = join(dir, "note.txt");
      const pic = join(dir, "pic.svg");
      writeFileSync(note, "Hello from a dropped file");
      writeFileSync(
        pic,
        `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="12" fill="#6d4aff"/></svg>`,
      );
      type Tab = { id: string; url: string | null; name: string };
      const before = new Set((await apiCall<Tab[]>("/api/apps")).map((t) => t.id));
      // Files on disk (they have paths, like ones from a file manager), dragged in with DOM drag events:
      // offscreen rendering doesn't deliver native drops.
      const filesFor = async (paths: string[]) => {
        await page!.eval(`(() => {
          document.getElementById("e2e-files")?.remove();
          const input = Object.assign(document.createElement("input"), { type: "file", multiple: true, id: "e2e-files", hidden: true });
          document.body.append(input);
          return true;
        })()`);
        const { root } = await page!.send("DOM.getDocument", { depth: 0 });
        const { nodeId } = await page!.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#e2e-files" });
        await page!.send("DOM.setFileInputFiles", { nodeId, files: paths });
      };
      const drag = (type: "dragover" | "drop", selector: string) =>
        page!.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          const r = el.getBoundingClientRect();
          const data = new DataTransfer();
          for (const file of document.getElementById("e2e-files").files) data.items.add(file);
          el.dispatchEvent(new DragEvent(${JSON.stringify(type)}, {
            bubbles: true, cancelable: true, dataTransfer: data,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
          }));
          return true;
        })()`);

      await filesFor([note, pic]);
      await drag("dragover", "[data-new-tab]");
      await page!.waitFor(`!!document.querySelector("[data-drop-slot]")`, { label: "a slot for the new tab" });
      await shot("drop-files.png");
      await drag("drop", "[data-new-tab]");
      const opened = await waitForValue(async () => {
        const fresh = (await apiCall<Tab[]>("/api/apps")).filter((t) => !before.has(t.id));
        return fresh.length === 2 && fresh.every((t) => t.url?.startsWith("file:///")) ? fresh : undefined;
      }, 15_000);
      const noteTab = opened.find((t) => t.url!.endsWith("note.txt"));
      if (!noteTab || !opened.some((t) => t.url!.endsWith("pic.svg"))) throw new Error("the files didn't open");
      await page!.waitFor(`!document.querySelector("[data-drop-slot]")`, { label: "slot gone" });
      const inTab = <T>(id: string, code: string) =>
        page!.eval<T>(
          `document.querySelector('[data-web-tab="${id}"] webview').executeJavaScript(${JSON.stringify(code)})`,
        );
      await click(`nav li[data-app-id="${noteTab.id}"]`);
      const text = await waitForValue(async () => {
        const t = await inTab<string>(noteTab.id, "document.body.innerText");
        return t.includes("Hello from a dropped file") ? t : undefined;
      }, 15_000);
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${noteTab.id}"] svg.lucide-file')`, {
        label: "file icon for the tab",
      });
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${noteTab.id}"]')?.innerText.trim() === "note.txt"`,
        {
          label: "the tab named after the file",
        },
      );
      await shot("file-tab.png");

      // A page can't take itself (or an agent's script) to another local file.
      await inTab(noteTab.id, `location.href = ${JSON.stringify(fileUrl(pic))}; true`);
      await Bun.sleep(800);
      const still = await inTab<string>(noteTab.id, "location.href");
      if (!still.endsWith("note.txt")) throw new Error(`the page navigated itself to ${still}`);

      // Dropped on a web tab, it opens in that tab.
      await filesFor([pic]);
      await drag("dragover", `nav li[data-app-id="${noteTab.id}"]`);
      await page!.waitFor(
        `getComputedStyle(document.querySelector('nav li[data-app-id="${noteTab.id}"]')).boxShadow.includes("inset")`,
        { label: "the tab is highlighted" },
      );
      await shot("drop-on-tab.png");
      await drag("drop", `nav li[data-app-id="${noteTab.id}"]`);
      await waitForValue(
        async () => ((await inTab<string>(noteTab.id, "location.href")).endsWith("pic.svg") ? true : undefined),
        15_000,
      );
      await page!.eval(`document.getElementById("e2e-files")?.remove(), true`);

      // A PDF opens in Chromium's viewer (an extension frame Rune Browser's extension shim must leave alone).
      const pdf = join(dir, "doc.pdf");
      writeFileSync(pdf, minimalPdf("Hello PDF"));
      const pdfTab = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: fileUrl(pdf) },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${pdfTab.id}"]')`, { label: "PDF tab" });
      await click(`nav li[data-app-id="${pdfTab.id}"]`);
      type Target = { targetId: string; type: string; url: string };
      let targets: Target[] = [];
      const viewer = await waitForValue(async () => {
        targets = (await page!.send("Target.getTargets")).targetInfos;
        return targets.find((t) => t.url.startsWith("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/"));
      }, 20_000).catch(() => {
        throw new Error(`no PDF viewer; targets: ${targets.map((t) => `${t.type} ${t.url.slice(0, 80)}`).join(", ")}`);
      });
      const { sessionId } = await page!.send("Target.attachToTarget", { targetId: viewer.targetId, flatten: true });
      // Its toolbar (in shadow roots) names the document once the viewer is up.
      const shown = await waitForValue(async () => {
        const res = await page!.send(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const text = (root) => [...root.querySelectorAll("*")].map((el) => (el.shadowRoot ? text(el.shadowRoot) : "") + (el.children.length ? "" : el.textContent)).join(" ");
              return text(document).includes("doc.pdf");
            })()`,
            returnByValue: true,
          },
          sessionId,
        );
        return res.result?.value === true ? true : undefined;
      }, 15_000).catch(() => false);
      await shot("pdf-tab.png");
      if (!shown) throw new Error("the PDF viewer didn't show the document");
      opened.push(pdfTab as Tab);
      for (const t of opened) await apiCall(`/api/apps/${t.id}`, { method: "DELETE" });
      rmSync(dir, { recursive: true, force: true });
      return `${opened.length} tabs (${text.trim().slice(0, 30)}…), the SVG into the text file's tab, a PDF in the viewer`;
    },
  );

  await check("tabs: address suggestions, pinned tiles, close buttons, reopening closed tabs", async () => {
    await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
    const make = (path: string) =>
      apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}${path}` },
      });
    const a = await make("/");
    const b = await make("/act");
    for (const t of [a, b])
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${t.id}"]')`, {
        label: "tab in the sidebar",
      });
    await click(`nav li[data-app-id="${a.id}"]`);

    // Typing in the address bar suggests open tabs (by name or address); Enter takes the first suggestion.
    await page!.eval(`(() => {
      const input = document.querySelector("[data-address]");
      input.focus();
      input.value = "/act";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector('[data-suggestions] [data-suggestion="tab:${b.id}"]')`, {
      label: "tab suggested",
    });
    await shot("address-suggestions.png");
    await page!.eval(`document.querySelector("[data-address]").form.requestSubmit(), true`);
    await page!.waitFor(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${b.id}"`, {
      label: "switched by the suggestion",
    });

    // From an empty new tab, switching to a tab closes the empty one (like Chrome), from the address bar…
    const blankGone = async (blank: string, label: string) => {
      await page!.waitFor(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${b.id}"`, {
        label: `switched ${label}`,
      });
      await page!.waitFor(`!document.querySelector('nav li[data-app-id="${blank}"]')`, {
        label: `the empty new tab closed ${label}`,
      });
    };
    await click(`nav li[data-app-id="${a.id}"]`);
    const blank = await newTab();
    await page!.waitFor(`document.activeElement?.matches("[data-address]")`, { label: "the new tab's address bar" });
    await page!.eval(`(() => {
      const input = document.activeElement;
      input.value = "/act";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(`!!document.querySelector('[data-suggestions] [data-suggestion="tab:${b.id}"]')`, {
      label: "tab suggested in the new tab",
    });
    await page!.eval(`document.activeElement.form.requestSubmit(), true`);
    await blankGone(blank, "from the address bar");
    // …and from the command bar.
    const blank2 = await newTab();
    await runCommand("Act page", `tab:${b.id}`);
    await blankGone(blank2, "from the command bar");
    // A tab with something in it stays.
    await click(`nav li[data-app-id="${a.id}"]`);
    await runCommand("Act page", `tab:${b.id}`);
    await page!.waitFor(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${b.id}"`, {
      label: "switched from a tab with a page",
    });
    if (!(await page!.eval<boolean>(`!!document.querySelector('nav li[data-app-id="${a.id}"]')`)))
      throw new Error("switching closed a tab that had a page");

    // Pinned: a tile above the list.
    await apiCall(`/api/apps/${a.id}/pinned`, { method: "PUT", body: { pinned: true } });
    await page!.waitFor(`!!document.querySelector('[data-pinned-tiles] li[data-app-id="${a.id}"]')`, {
      label: "pinned tile",
    });
    await shot("sidebar-zen.png");
    await apiCall(`/api/apps/${a.id}/pinned`, { method: "PUT", body: { pinned: false } });

    // × closes a web tab; Ctrl+Shift+T brings it back.
    await click(`nav li[data-app-id="${b.id}"] [data-close-tab]`);
    await page!.waitFor(`!document.querySelector('nav li[data-app-id="${b.id}"]')`, { label: "closed" });
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "T", ${mod}: true, shiftKey: true, bubbles: true })), true`,
    );
    await page!.waitFor(`[...document.querySelectorAll("nav li")].some((li) => li.innerText.includes("Act page"))`, {
      timeoutMs: 20_000,
      label: "reopened",
    });

    await apiCall(`/api/apps/${a.id}`, { method: "DELETE" });
    for (const t of await apiCall<{ id: string; name: string }[]>("/api/apps"))
      if (t.name === "Act page") await apiCall(`/api/apps/${t.id}`, { method: "DELETE" });
    return "suggested and switched (closing an empty new tab), tile, closed and reopened a tab";
  });

  await check("address bar: the search engine's suggestions, picked with the keyboard; what's never sent", async () => {
    await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
    // A fake search engine: its suggestions (OpenSearch JSON, with a cookie it tries to set) and its results.
    const asked: { q: string; cookie: string | null }[] = [];
    const bidiOverride = String.fromCharCode(0x202e);
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const q = url.searchParams.get("q") ?? "";
        if (url.pathname === "/suggest") {
          asked.push({ q, cookie: req.headers.get("cookie") });
          const words = ["forecast", "radar", "tomorrow"].map((w) => `${q} ${w}`);
          return new Response(JSON.stringify([q, [q, ...words, 42, `odd${bidiOverride}text`]]), {
            headers: { "Content-Type": "application/json", "Set-Cookie": "tracker=suggest-cookie; Path=/" },
          });
        }
        return new Response(`<!doctype html><title>Fake results</title><h1>Results for ${q.replace(/</g, "")}</h1>`, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      },
    });
    const origin = `http://127.0.0.1:${engine.port}`;
    type Saved = { browser: { search: { engine: string }; privacy: { searchSuggestions: boolean } } };
    const savedBrowser = async () => (await apiCall<Saved>("/api/settings")).browser;
    const engineBefore = (await savedBrowser()).search.engine;
    const choose = (selector: string, value: string) =>
      page!.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
    const { id: tabId } = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/` },
    });
    try {
      // A custom engine with its suggestions URL (Settings → General → Search engine).
      await openSettingsAt("browser-search");
      await choose("[data-search-engine]", "custom");
      await page!.waitFor(`!!document.querySelector("[data-search-suggest-url]")`, { label: "custom engine fields" });
      await type("[data-search-name]", "Fake");
      await type("[data-search-url]", `${origin}/search?q=%s`);
      await type("[data-search-suggest-url]", `${origin}/suggest?q=%s`);
      await shot("settings-search-suggest-url.png");
      await waitForValue(async () => ((await savedBrowser()).search.engine === "custom" ? true : undefined));

      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabId}"]')`, {
        label: "tab in the sidebar",
      });
      await click(`nav li[data-app-id="${tabId}"]`);
      const address = `${chromeFor(`[data-web-tab="${tabId}"]`)} [data-address]`;
      await page!.waitFor(`!!document.querySelector('${address}')`, { label: "address bar" });
      const typeAddress = (text: string) =>
        page!.eval(`(() => {
          const input = document.querySelector('${address}');
          input.focus();
          input.value = ${JSON.stringify(text)};
          input.dispatchEvent(new InputEvent("input", { bubbles: true }));
          return true;
        })()`);
      const closeAddress = () =>
        page!.eval(
          `document.querySelector('${address}').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
        );
      const rows = () =>
        page!.eval<string[]>(
          `[...document.querySelectorAll("[data-suggestions] [data-suggestion]")].map((b) => b.dataset.suggestion)`,
        );

      // Typing asks the engine; its suggestions come after the rest, each once, without what's typed, what isn't
      // text, or bidi overrides.
      await typeAddress("zebra");
      await page!.waitFor(`!!document.querySelector('[data-suggestion="suggest:zebra radar"]')`, {
        label: "the engine's suggestions",
      });
      const shown = await rows();
      const engineRows = shown.filter((k) => k.startsWith("suggest:"));
      const expected = ["suggest:zebra forecast", "suggest:zebra radar", "suggest:zebra tomorrow", "suggest:odd text"];
      if (JSON.stringify(engineRows) !== JSON.stringify(expected))
        throw new Error(`suggestions: ${JSON.stringify(shown)}`);
      if (shown.indexOf("search") > shown.indexOf(expected[0]!)) throw new Error(`order: ${JSON.stringify(shown)}`);
      await shot("address-search-suggestions.png");
      // No cookies sent, though the engine set one.
      await typeAddress("zebras");
      await page!.waitFor(`!!document.querySelector('[data-suggestion="suggest:zebras radar"]')`, {
        label: "suggestions for more typed",
      });
      if (asked.some((a) => a.cookie)) throw new Error(`a cookie was sent: ${JSON.stringify(asked)}`);

      // The arrow keys reach one; Enter searches for it.
      await typeAddress("zebra");
      await page!.waitFor(`!!document.querySelector('[data-suggestion="suggest:zebra forecast"]')`, {
        label: "suggestions again",
      });
      const index = (await rows()).indexOf("suggest:zebra radar");
      for (let i = 0; i < index; i++)
        await page!.eval(
          `document.querySelector('${address}').dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })), true`,
        );
      await page!.waitFor(
        `document.querySelector('[data-suggestion="suggest:zebra radar"]')?.getAttribute("aria-selected") === "true"`,
        { label: "the suggestion picked with the arrow keys" },
      );
      await page!.eval(`document.querySelector('${address}').form.requestSubmit(), true`);
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Fake results")`,
        {
          timeoutMs: 20_000,
          label: "searched for the suggestion",
        },
      );
      const searched = await waitForValue(async () => {
        const tab = (await apiCall<{ id: string; url: string | null }[]>("/api/apps")).find((t) => t.id === tabId);
        return tab?.url?.startsWith(`${origin}/search`) ? tab.url : undefined;
      });
      if (new URL(searched).searchParams.get("q") !== "zebra radar") throw new Error(`searched: ${searched}`);

      // What's never sent: credentials, local addresses, files, rune:// pages, addresses with a path.
      const sentBefore = asked.length;
      for (const text of [
        "user:hunter2@example.com",
        "localhost:3000",
        "192.168.1.20",
        "file:///etc/passwd",
        "rune://settings",
        "example.com/account?id=7",
      ]) {
        await typeAddress(text);
        await Bun.sleep(400);
        const leaked = (await rows()).filter((k) => k.startsWith("suggest:"));
        if (leaked.length) throw new Error(`suggestions for ${text}: ${JSON.stringify(leaked)}`);
      }
      if (asked.length !== sentBefore) throw new Error(`sent: ${JSON.stringify(asked.slice(sentBefore))}`);
      await closeAddress();

      // Off in Settings → Privacy and security: nothing is asked.
      await openSettingsAt("browser-privacy");
      await page!.waitFor(`!!document.querySelector('[data-search-suggestions-setting] [role="switch"]')`, {
        label: "the switch",
      });
      await shot("settings-search-suggestions.png");
      await click('[data-search-suggestions-setting] [role="switch"]');
      await waitForValue(async () => ((await savedBrowser()).privacy.searchSuggestions === false ? true : undefined));
      await click(`nav li[data-app-id="${tabId}"]`);
      await page!.waitFor(`!!document.querySelector('${address}')`, { label: "address bar" });
      const sentOn = asked.length;
      await typeAddress("giraffe");
      await page!.waitFor(`!!document.querySelector('[data-suggestions] [data-suggestion="search"]')`, {
        label: "suggestions",
      });
      await Bun.sleep(500);
      if (asked.length !== sentOn || (await rows()).some((k) => k.startsWith("suggest:")))
        throw new Error("asked the engine with suggestions off");
      await closeAddress();
      return `${sentOn} requests, no cookies; picked one with the keyboard and searched; none for credentials, local addresses, files, rune:// or with suggestions off`;
    } finally {
      // Back as it was: suggestions on, the engine before.
      await openSettingsAt("browser-privacy");
      if (!(await savedBrowser()).privacy.searchSuggestions) {
        await click('[data-search-suggestions-setting] [role="switch"]');
        await waitForValue(async () => ((await savedBrowser()).privacy.searchSuggestions ? true : undefined));
      }
      await openSettingsAt("browser-search");
      await choose("[data-search-engine]", engineBefore);
      await waitForValue(async () => ((await savedBrowser()).search.engine === engineBefore ? true : undefined));
      await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
      void engine.stop(true);
    }
  });

  await check(
    "web push: subscribe with a prompt and Chrome's errors, a push shows a notification, its click opens and focuses the tab",
    async () => {
      await page!.waitFor(`!!${currentWorkspaceName}`, { label: "workspace loaded" });
      // A stand-in for ntfy (publish, and one JSON stream for several topics, with `since`), like ntfy.sh it refuses
      // UnifiedPush messages for a topic nobody ever listened to.
      type Message = { id: string; time: number; event: "message"; topic: string; message: string; encoding: string };
      const messages: Message[] = [];
      const streams = new Set<{ topics: string[]; send: (line: string) => void }>();
      const listened = new Set<string>();
      let connections = 0;
      const encoder = new TextEncoder();
      const ntfy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(req) {
          const url = new URL(req.url);
          const parts = url.pathname.split("/").filter(Boolean);
          if (req.method === "GET" && parts.length === 2 && parts[1] === "json") {
            const topics = parts[0]!.split(",");
            connections++;
            for (const t of topics) listened.add(t);
            const since = Number(url.searchParams.get("since") ?? NaN);
            const time = () => Math.floor(Date.now() / 1000);
            let entry: { topics: string[]; send: (line: string) => void } | undefined;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                entry = { topics, send: (line) => controller.enqueue(encoder.encode(`${line}\n`)) };
                entry.send(JSON.stringify({ id: "open", time: time(), event: "open", topic: topics.join(",") }));
                if (Number.isFinite(since))
                  for (const m of messages)
                    if (topics.includes(m.topic) && m.time >= since) entry.send(JSON.stringify(m));
                streams.add(entry);
              },
              cancel() {
                if (entry) streams.delete(entry);
              },
            });
            req.signal.addEventListener("abort", () => entry && streams.delete(entry));
            return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
          }
          if ((req.method === "POST" || req.method === "PUT") && parts.length === 1) {
            const topic = parts[0]!;
            if (url.searchParams.get("up") === "1" && !listened.has(topic))
              return Response.json({ code: 50701, http: 507, error: "no subscriber" }, { status: 507 });
            const m: Message = {
              id: `m${messages.length + 1}`,
              time: Math.floor(Date.now() / 1000),
              event: "message",
              topic,
              message: Buffer.from(await req.arrayBuffer()).toString("base64"),
              encoding: "base64",
            };
            messages.push(m);
            for (const s of streams) if (s.topics.includes(topic)) s.send(JSON.stringify(m));
            return Response.json(m);
          }
          return new Response("Not found", { status: 404 });
        },
      });
      const ntfyUrl = `http://127.0.0.1:${ntfy.port}`;
      const openTopics = () => [...streams].flatMap((s) => s.topics);

      // The site: a page that subscribes, and a service worker that shows a notification for each push and opens
      // (or focuses) the page it names when the notification is clicked. What the worker saw comes to /report.
      const reports: string[] = [];
      const pushSite = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/report") {
            reports.push(url.searchParams.get("what") ?? "");
            return new Response("ok");
          }
          if (url.pathname === "/sw.js")
            return new Response(
              `self.addEventListener("install", () => self.skipWaiting());
               self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
               const report = (what) => fetch("/report?what=" + encodeURIComponent(what));
               self.addEventListener("push", (e) => {
                 const d = e.data.json();
                 const bytes = e.data.bytes ? e.data.bytes().length : -1;
                 e.waitUntil(report("push " + d.title + " " + (e.data.text() === JSON.stringify(d)) + " " + e.data.arrayBuffer().byteLength + " " + bytes + " " + (e.data.blob() instanceof Blob))
                   .then(() => self.registration.showNotification(d.title, { body: d.body, tag: d.tag, data: { url: d.url } }))
                   .then(() => self.registration.getNotifications({ tag: d.tag }))
                   .then((list) => report("listed " + list.length + " " + list[0].data.url)));
               });
               self.addEventListener("notificationclick", (e) => {
                 e.notification.close();
                 e.waitUntil((async () => {
                   const url = e.notification.data.url;
                   const open = (await clients.matchAll({ type: "window", includeUncontrolled: true })).find((c) => c.url === url);
                   if (open) { await open.focus(); await report("focused"); }
                   else { const c = await clients.openWindow(url); await report("opened " + (c ? c.url : "null")); }
                 })().catch((err) => report("click failed " + err.message)));
               });
               self.addEventListener("message", (e) => e.waitUntil((async () => {
                 const s = await self.registration.pushManager.getSubscription();
                 const state = await self.registration.pushManager.permissionState({ userVisibleOnly: true });
                 let opened = "";
                 try { await clients.openWindow("/inbox"); opened = "opened"; } catch (err) { opened = err.name; }
                 e.source.postMessage({ endpoint: s && s.endpoint, state, opened });
               })()));`,
              { headers: { "Content-Type": "text/javascript" } },
            );
          return new Response(
            `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Push site ${url.pathname}</title><h1>Push</h1>
             <script>
               window.ready = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);
               window.run = (fn) => { window.r = null; fn().then((v) => (window.r = { ok: v === undefined ? null : v }), (e) => (window.r = { error: e.name + ": " + e.message })); return true; };
               window.subscribe = (options) => run(async () => JSON.parse(JSON.stringify(await (await ready).pushManager.subscribe(options))));
               window.fromWorker = () => run(async () => { const reg = await ready; return new Promise((resolve) => { navigator.serviceWorker.onmessage = (e) => resolve(e.data); reg.active.postMessage("check"); }); });
             </script>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        },
      });
      // A name of its own (*.localhost is this computer, and a secure context): a site with no settings yet.
      const origin = `http://push.localhost:${pushSite.port}`;
      const webpush = await import("web-push");
      const vapid = webpush.generateVAPIDKeys();
      // What the site's server sends (encrypted with aes128gcm, signed with VAPID), posted to the endpoint (web-push
      // itself only speaks https, and the stand-in is plain http).
      const send = async (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: object) => {
        const request = webpush.generateRequestDetails(sub, JSON.stringify(payload), {
          vapidDetails: {
            subject: "mailto:push@example.com",
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
          TTL: 60,
        });
        const res = await fetch(request.endpoint, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          body: Uint8Array.from(request.body as Buffer),
        });
        if (!res.ok) throw new Error(`the push server answered ${res.status}`);
      };
      const notifications = () =>
        page!.eval<{ id: string; title: string; origin: string }[]>("window.rune.web.testNotifications()");
      const choose = (selector: string, value: string) =>
        page!.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        })()`);
      type Saved = { browser: { push: { service: string; server: string } } };
      const savedPush = async () => (await apiCall<Saved>("/api/settings")).browser.push;
      const subscriptions = () =>
        page!.eval<{ id: string; origin: string; workspaceId: string }[]>("window.rune.browser.pushSubscriptions()");
      const opened: string[] = [];
      try {
        // Settings → Privacy and security: your own ntfy server (the stand-in).
        await openSettingsAt("browser-privacy");
        await page!.waitFor(`!!document.querySelector('[data-push-service="custom"]')`, { label: "push settings" });
        await click('[data-push-service="custom"]');
        await page!.waitFor(`!!document.querySelector("[data-push-server]")`, { label: "server address field" });
        await type("[data-push-server]", "ftp://nope");
        if (
          await page!.eval<boolean>(
            `document.querySelector("[data-push-server]").dataset.pushServerValid !== undefined`,
          )
        )
          throw new Error("an ftp address counted as a valid server");
        await type("[data-push-server]", ntfyUrl);
        await page!.waitFor(`document.querySelector("[data-push-server]").dataset.pushServerValid !== undefined`, {
          label: "the address accepted",
        });
        await page!.eval(`document.querySelector('[data-section="browser-push"]').scrollIntoView(), true`);
        await shot("settings-push.png");
        await waitForValue(async () => ((await savedPush()).server === ntfyUrl ? true : undefined));
        // The main process applies a changed server once it stops changing.
        await Bun.sleep(1500);

        const { id: tabId } = await apiCall<{ id: string }>("/api/apps", {
          method: "POST",
          body: { url: `${origin}/` },
        });
        opened.push(tabId);
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabId}"]')`, {
          label: "tab in the sidebar",
        });
        await click(`nav li[data-app-id="${tabId}"]`);
        const tab = `[data-web-tab="${tabId}"]`;
        const inPage = <T>(code: string) => inView<T>(tab, code);
        await waitForValue(
          async () => ((await inPage<string>("typeof window.subscribe")) === "function" ? true : undefined),
          20_000,
        );
        await waitForValue(async () => ((await inPage<boolean>("ready.then(() => true)")) ? true : undefined), 20_000);
        const result = () =>
          waitForValue(
            async () => (await inPage<{ ok?: unknown; error?: string } | null>("window.r")) ?? undefined,
            20_000,
          );
        const subscribeWith = async (options: string) => {
          await inPage(`subscribe(${options})`);
          return result();
        };
        const key = JSON.stringify(vapid.publicKey);

        // Chrome's errors for bad options, before anything is asked.
        const errors = [
          [
            `{ userVisibleOnly: true }`,
            "AbortError: Registration failed - missing applicationServerKey, and manifest empty or missing",
          ],
          [
            `{ userVisibleOnly: true, applicationServerKey: "not base64!" }`,
            "InvalidCharacterError: The provided applicationServerKey is not encoded as base64url without padding.",
          ],
          [
            `{ userVisibleOnly: true, applicationServerKey: new Uint8Array(10) }`,
            "InvalidAccessError: The provided applicationServerKey is not valid.",
          ],
        ];
        for (const [options, expected] of errors) {
          const got = await subscribeWith(options!);
          if (got.error !== expected)
            throw new Error(`subscribe(${options}) gave ${JSON.stringify(got)}, not ${expected}`);
        }
        if (
          (await inPage<string>(`ready.then((r) => r.pushManager.permissionState({ userVisibleOnly: true }))`)) !==
          "prompt"
        )
          throw new Error("before deciding, permissionState isn't prompt");
        if ((await inPage<string>("PushManager.supportedContentEncodings.join()")) !== "aes128gcm,aesgcm")
          throw new Error("supportedContentEncodings isn't Chrome's");

        // Subscribing asks for the notifications permission, like Chrome.
        await inPage(`subscribe({ userVisibleOnly: true, applicationServerKey: ${key} })`);
        await page!.waitFor(
          `document.querySelector('${tab} [data-permission-prompt]')?.dataset.permissionPrompt === "notifications"`,
          { label: "the notifications prompt" },
        );
        await click(`${tab} [data-permission-answer="allow"]`);
        const first = await result();
        const sub = first.ok as { endpoint: string; expirationTime: null; keys: { p256dh: string; auth: string } };
        if (!sub?.endpoint) throw new Error(`subscribing failed: ${JSON.stringify(first)}`);
        const topic = sub.endpoint.slice(ntfyUrl.length + 1).replace(/\?up=1$/, "");
        if (
          !sub.endpoint.startsWith(`${ntfyUrl}/up`) ||
          !/^up[A-Za-z0-9]{12}$/.test(topic) ||
          !sub.endpoint.endsWith("?up=1")
        )
          throw new Error(`unexpected endpoint ${sub.endpoint}`);
        if (sub.expirationTime !== null || !sub.keys.p256dh || !sub.keys.auth)
          throw new Error(`incomplete: ${JSON.stringify(sub)}`);
        const subscriptionOptions = await inPage<string>(
          `ready.then((r) => r.pushManager.getSubscription()).then((s) => s.options.userVisibleOnly + " " + s.options.applicationServerKey.byteLength + " " + s.getKey("auth").byteLength + " " + (s instanceof PushSubscription))`,
        );
        if (subscriptionOptions !== "true 65 16 true")
          throw new Error(`the subscription's options: ${subscriptionOptions}`);

        // Allowed now: silent pushes are refused (Chrome's error), another key too; the same key gives the same one.
        const silent = await subscribeWith(`{ userVisibleOnly: false, applicationServerKey: ${key} }`);
        if (silent.error !== "NotAllowedError: Registration failed - permission denied")
          throw new Error(`userVisibleOnly: false gave ${JSON.stringify(silent)}`);
        const other = webpush.generateVAPIDKeys().publicKey;
        const mismatch = await subscribeWith(
          `{ userVisibleOnly: true, applicationServerKey: ${JSON.stringify(other)} }`,
        );
        if (
          !mismatch.error?.startsWith(
            "InvalidStateError: Registration failed - A subscription with a different applicationServerKey",
          )
        )
          throw new Error(`another key gave ${JSON.stringify(mismatch)}`);
        const again = await subscribeWith(`{ userVisibleOnly: true, applicationServerKey: ${key} }`);
        if ((again.ok as { endpoint?: string })?.endpoint !== sub.endpoint)
          throw new Error("the same key made another subscription");
        // The worker sees the same subscription, and can't open windows without a click.
        await inPage("fromWorker()");
        const worker = (await result()).ok as { endpoint: string; state: string; opened: string };
        if (worker?.endpoint !== sub.endpoint || worker.state !== "granted" || worker.opened !== "InvalidAccessError")
          throw new Error(`in the service worker: ${JSON.stringify(worker)}`);
        // One connection follows the topic.
        await waitForValue(async () => (openTopics().includes(topic) ? true : undefined));

        // A push from the site's server: the worker gets it (PushMessageData) and shows a notification.
        const pushed = (title: string) =>
          waitForValue(async () => (await notifications()).find((n) => n.title === title), 20_000);
        await send(sub, { title: "Hello from push", body: "A new message", url: `${origin}/inbox`, tag: "msg" });
        const hello = await pushed("Hello from push");
        if (hello.origin !== origin) throw new Error(`the notification is from ${hello.origin}`);
        await waitForValue(async () => (reports.some((r) => r.startsWith("listed")) ? true : undefined));
        const seen = reports.find((r) => r.startsWith("push "));
        if (!seen?.match(/^push Hello from push true \d+ \d+ true$/)) throw new Error(`the push event's data: ${seen}`);
        if (!reports.includes(`listed 1 ${origin}/inbox`)) throw new Error(`getNotifications: ${reports.join(" | ")}`);

        // Anybody can post to the topic, but what isn't encrypted for the subscription is dropped.
        await fetch(sub.endpoint, { method: "POST", body: crypto.getRandomValues(new Uint8Array(200)) });
        await send(sub, { title: "Second push", body: "", url: `${origin}/inbox`, tag: "second" });
        await pushed("Second push");
        if ((await notifications()).length !== 2)
          throw new Error(`a forged message showed: ${JSON.stringify(await notifications())}`);

        // A click: the worker's notificationclick opens the page it names in a new tab of the workspace...
        await page!.eval(`window.rune.web.testNotifications({ click: ${JSON.stringify(hello.id)} })`);
        await waitForValue(
          async () => (reports.some((r) => r.startsWith("opened") || r.startsWith("click failed")) ? true : undefined),
          20_000,
        );
        if (!reports.includes(`opened ${origin}/inbox`)) throw new Error(`after the click: ${reports.join(" | ")}`);
        const inboxTab = await waitForValue(async () => {
          const apps = await apiCall<{ id: string; url: string | null }[]>("/api/apps");
          return apps.find((a) => a.url === `${origin}/inbox`)?.id;
        });
        opened.push(inboxTab);
        await page!.waitFor(
          `document.querySelector('nav li[data-app-id="${inboxTab}"]')?.matches('[aria-current], [data-selected], .selected') || document.querySelector('[data-web-tab="${inboxTab}"]')?.checkVisibility()`,
          { label: "the opened tab shown" },
        );
        // ...and once it's open, a click on the next one focuses it.
        await click(`nav li[data-app-id="${tabId}"]`);
        const second = (await notifications()).find((n) => n.title === "Second push")!;
        await page!.eval(`window.rune.web.testNotifications({ click: ${JSON.stringify(second.id)} })`);
        await waitForValue(async () => (reports.includes("focused") ? true : undefined), 20_000);
        await page!.waitFor(`!!document.querySelector('[data-web-tab="${inboxTab}"]')?.checkVisibility()`, {
          label: "the focused tab shown",
        });

        // The tabs closed: the next push still wakes the worker and shows its notification.
        for (const id of opened.splice(0)) await apiCall(`/api/apps/${id}`, { method: "DELETE" });
        await page!.waitFor(`!document.querySelector('nav li[data-app-id="${tabId}"]')`, { label: "tab closed" });
        await send(sub, { title: "While closed", body: "", url: `${origin}/inbox`, tag: "closed" });
        await pushed("While closed");

        // Listed in the site's settings, removable there.
        const { id: tab2 } = await apiCall<{ id: string }>("/api/apps", {
          method: "POST",
          body: { url: `${origin}/` },
        });
        opened.push(tab2);
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab2}"]')`, {
          label: "tab in the sidebar",
        });
        await click(`nav li[data-app-id="${tab2}"]`);
        const tab2Sel = `[data-web-tab="${tab2}"]`;
        const inPage2 = <T>(code: string) => inView<T>(tab2Sel, code);
        await waitForValue(
          async () =>
            (await inPage2<boolean>("typeof ready === 'object' && ready.then(() => true)")) ? true : undefined,
          20_000,
        );
        if ((await subscriptions()).filter((s) => s.origin === origin).length !== 1) throw new Error("not listed once");
        await openSettingsAt("browser-sites");
        await page!.waitFor(`!!document.querySelector('[data-site-row="push.localhost"]')`, {
          label: "the site in All sites",
        });
        await click('[data-site-row="push.localhost"]');
        await page!.waitFor(`!!document.querySelector('[data-site-push-subscription="${origin}"]')`, {
          label: "the site's push subscription",
        });
        await page!.eval(`document.querySelector("[data-site-push]").scrollIntoView({ block: "center" }), true`);
        await shot("settings-site-push.png");
        await click("[data-site-push-remove]");
        await page!.waitFor(`!document.querySelector('[data-site-push-subscription]')`, { label: "removed" });
        await waitForValue(async () => (!openTopics().includes(topic) ? true : undefined));

        // Subscribed again (allowed: no prompt), then unsubscribed by the site: gone, its topic dropped.
        await click(`nav li[data-app-id="${tab2}"]`);
        const run2 = async (code: string) => {
          await inPage2(`run(async () => ${code})`);
          return waitForValue(
            async () => (await inPage2<{ ok?: unknown; error?: string } | null>("window.r")) ?? undefined,
            20_000,
          );
        };
        const resub = await run2(
          `JSON.parse(JSON.stringify(await (await ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ${key} })))`,
        );
        const endpoint2 = (resub.ok as { endpoint?: string })?.endpoint;
        if (!endpoint2 || endpoint2 === sub.endpoint) throw new Error(`subscribing again: ${JSON.stringify(resub)}`);
        const topic2 = endpoint2.slice(ntfyUrl.length + 1).replace(/\?up=1$/, "");
        const unsub = await run2(`(await (await ready).pushManager.getSubscription()).unsubscribe()`);
        if (unsub.ok !== true) throw new Error(`unsubscribe: ${JSON.stringify(unsub)}`);
        if ((await run2(`(await ready).pushManager.getSubscription()`)).ok !== null)
          throw new Error("still subscribed");
        await waitForValue(async () => (!openTopics().includes(topic2) ? true : undefined));

        // Subscribed once more, then the notifications permission taken back (the address's site settings): gone.
        const third = await run2(
          `(await (await ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ${key} })).endpoint`,
        );
        if (typeof third.ok !== "string") throw new Error(`subscribing a third time: ${JSON.stringify(third)}`);
        const bar = chromeFor(tab2Sel);
        await click(`${bar} [data-site-info-button]`);
        await page!.waitFor(`!!document.querySelector('[data-site-info] [data-site-info-setting="notifications"]')`, {
          label: "the site's settings",
        });
        await choose('[data-site-info] [data-site-info-setting="notifications"]', "block");
        await page!.eval(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
        );
        await waitForValue(async () => ((await subscriptions()).some((s) => s.origin === origin) ? undefined : true));
        await click(`${bar} [data-site-info-button]`);
        await page!.waitFor(`!!document.querySelector('[data-site-info] [data-site-info-setting="notifications"]')`, {
          label: "the site's settings",
        });
        await choose('[data-site-info] [data-site-info-setting="notifications"]', "allow");
        await page!.eval(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
        );

        // Push turned off: subscribe() fails like Chrome without a push service.
        await openSettingsAt("browser-privacy");
        await click('[data-push-service="off"]');
        await waitForValue(async () => ((await savedPush()).service === "off" ? true : undefined));
        await Bun.sleep(1500);
        await click(`nav li[data-app-id="${tab2}"]`);
        const off = await run2(
          `(await ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ${key} })`,
        );
        if (off.error !== "AbortError: Registration failed - push service not available")
          throw new Error(`with push off: ${JSON.stringify(off)}`);
        if ((await subscriptions()).length) throw new Error("subscriptions are left with push off");
        return `${connections} connection(s) to the server, ${messages.length} messages`;
      } finally {
        for (const id of opened) await apiCall(`/api/apps/${id}`, { method: "DELETE" }).catch(() => {});
        // Back to the default (which the e2e run never reaches: only local servers are used).
        await openSettingsAt("browser-privacy").catch(() => {});
        await click('[data-push-service="ntfy"]').catch(() => {});
        void ntfy.stop(true);
        void pushSite.stop(true);
      }
    },
  );

  await check(
    "tab cleanup: tabs unused for long close after they sleep; ones in use stay; History and Ctrl+Shift+T bring them back",
    async () => {
      const setCloseAfter = async (hours: number) => {
        const settings = await apiCall<{ tabs: object }>("/api/settings");
        await apiCall("/api/settings", {
          method: "PUT",
          body: { ...settings, tabs: { ...settings.tabs, closeAfterHours: hours } },
        });
      };
      // The setting, off by default, under Performance next to sleeping tabs.
      await openSettingsAt("browser-performance");
      await page!.waitFor(`document.querySelector("[data-close-after]")?.value === "0"`, { label: "the setting, off" });
      await page!.eval(`(() => {
      const select = document.querySelector("[data-close-after]");
      select.value = "24";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
      await waitForValue(async () =>
        (await apiCall<{ tabs: { closeAfterHours: number } }>("/api/settings")).tabs.closeAfterHours === 24
          ? true
          : undefined,
      );
      await page!.eval(`document.querySelector("[data-close-after]").scrollIntoView({ block: "center" }), true`);
      // Each select shows its value (its options aren't made again when it changes).
      const labels = await page!.eval<string[]>(
        `["[data-unload-after]", "[data-close-after]"].map((s) => { const el = document.querySelector(s); return el.options[el.selectedIndex]?.text; })`,
      );
      if (JSON.stringify(labels) !== JSON.stringify(["After 30 minutes", "After a day"]))
        throw new Error(`the selects show ${JSON.stringify(labels)}`);
      await shot("settings-tab-cleanup.png");

      const make = async (path: string) => {
        const tab = await apiCall<{ id: string }>("/api/apps", {
          method: "POST",
          body: { url: `${site.url.origin}${path}` },
        });
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tab.id}"]')`, {
          label: `the ${path} tab`,
        });
        await click(`nav li[data-app-id="${tab.id}"]`);
        await page!.waitFor(`!!document.querySelector('[data-web-tab="${tab.id}"] webview')`, {
          label: `${path} loaded`,
        });
        await page!.waitFor(
          `document.querySelector('[data-web-tab="${tab.id}"] webview').executeJavaScript("document.readyState === 'complete' && !!document.title")`,
          { label: `${path} ready`, timeoutMs: 20_000 },
        );
        return tab.id;
      };
      const unused = await make("/second?cleanup");
      const typed = await make("/form?cleanup");
      // Something typed into the page and not sent: it stays.
      await page!.eval(
        `document.querySelector('[data-web-tab="${typed}"] webview').executeJavaScript("(() => { const el = document.getElementById('note'); el.value = 'half a note'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()")`,
      );
      const pinned = await make("/act?cleanup");
      await apiCall(`/api/apps/${pinned}/pinned`, { method: "PUT", body: { pinned: true } });
      const shown = await make("/?cleanup");
      // Tabs sleep first (the typed text is kept with the sleeping page)…
      const slept = await page!.eval<string[]>(`window.__runeTabs.sweep(2 * 3600_000)`);
      for (const id of [unused, typed]) if (!slept.includes(id)) throw new Error(`${id} didn't sleep first: ${slept}`);
      // …and close when they haven't been used for longer than the setting.
      const { Database } = await import("bun:sqlite");
      const db = new Database(join(profile, "data", "rune.sqlite"));
      db.run("PRAGMA busy_timeout = 5000");
      for (const id of [unused, typed, pinned, shown])
        db.run("UPDATE apps SET last_used_at = ? WHERE id = ?", [
          new Date(Date.now() - 48 * 3_600_000).toISOString(),
          id,
        ]);
      db.close();
      const closed = await page!.eval<string[]>(`window.__runeCleanup()`);
      if (JSON.stringify(closed) !== JSON.stringify([unused]))
        throw new Error(`closed ${JSON.stringify(closed)}, expected only the unused tab ${unused}`);
      await page!.waitFor(`!document.querySelector('nav li[data-app-id="${unused}"]')`, {
        label: "the unused tab gone",
      });
      for (const id of [typed, pinned, shown])
        if (!(await page!.eval<boolean>(`!!document.querySelector('nav li[data-app-id="${id}"]')`)))
          throw new Error(`tab ${id} was closed`);
      const audit = await apiCall<{ action: string }[]>("/api/audit");
      if (!audit.some((e) => e.action === "tab.cleanup")) throw new Error("not in Activity");
      // In History…
      const visits = await apiCall<{ url: string }[]>(`/api/visits?search=${encodeURIComponent("cleanup")}`);
      if (!visits.some((v) => v.url.endsWith("/second?cleanup"))) throw new Error("not in History");
      // …and Ctrl+Shift+T opens it again.
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "T", ${mod}: true, shiftKey: true, bubbles: true })), true`,
      );
      const reopened = await waitForValue(
        async () =>
          (await apiCall<{ id: string; url: string | null }[]>("/api/apps")).find((t) =>
            t.url?.endsWith("/second?cleanup"),
          ),
        20_000,
      );
      await setCloseAfter(0);
      for (const id of [reopened.id, typed, pinned, shown]) await apiCall(`/api/apps/${id}`, { method: "DELETE" });
      return "the unused tab closed (in History, reopened); pinned, on screen and typed-in stayed";
    },
  );

  await check("default browser: links and files from other apps open as tabs in the running window", async () => {
    // Settings says whether Rune Browser is the default (runs from source can't be).
    await openSettingsAt("browser-default");
    await page!.waitFor(`document.querySelector("[data-default-browser]")?.dataset.defaultBrowser === "unsupported"`, {
      label: "default browser row",
    });
    await shot("settings-default-browser.png");
    // Opening a link and a web file launches Rune Browser again, as the system does: that copy
    // hands them to this one and quits.
    const dir = mkdtempSync(join(tempDir, "rune-e2e-links-"));
    const file = join(dir, "From another app.html");
    writeFileSync(file, "<title>A file from another app</title><h1>A file</h1>");
    const link = `${site.url.origin}/second?from=another-app`;
    try {
      const second = await launchElectron({ RUNE_USER_DATA_DIR: profile, RUNE_OFFSCREEN: "1" }, [
        "--ozone-platform=headless",
        "--password-store=basic",
        "--",
        link,
        file,
      ]);
      const exit = await Promise.race([second.exited, Bun.sleep(30_000 * TIMEOUT_SCALE).then(() => "running")]);
      if (exit !== 0) {
        second.kill();
        throw new Error(`the second launch didn't hand over its links and quit (${exit})`);
      }
      type Tab = { id: string; url?: string };
      let tabs: Tab[] = [];
      const opened = await waitForValue(async () => {
        tabs = await apiCall<Tab[]>("/api/apps");
        const fromLink = tabs.find((a) => a.url === link);
        const fromFile = tabs.find((a) => a.url === fileUrl(file));
        return fromLink && fromFile ? { fromLink, fromFile } : undefined;
      }, 20_000).catch((err) => {
        throw new Error(`${err.message}; the web tabs: ${tabs.map((t) => t.url).join(", ")}`);
      });
      // In order: the last one is on screen.
      await page!.waitFor(
        `document.querySelector('nav li[aria-current="page"]')?.dataset.appId === "${opened.fromFile.id}"`,
        { label: "the file's tab selected" },
      );
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${opened.fromLink.id}"]')`, {
        label: "the link's tab in the sidebar",
      });
      // The file's page loaded (its title names the tab).
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${opened.fromFile.id}"]')?.textContent.includes("A file from another app")`,
        { label: "the file's page", timeoutMs: 15_000 },
      );
      await shot("default-browser-links.png");
      for (const tab of [opened.fromLink, opened.fromFile]) await apiCall(`/api/apps/${tab.id}`, { method: "DELETE" });
      return "a second launch with a link and a file opened both here, then quit";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Types into the address bar (the one in the sidebar) and presses Enter. */
  const enterAddress = (text: string) =>
    page!.eval(`(() => {
      const input = document.querySelector("[data-address]");
      input.focus();
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
  const addressShows = (text: string) =>
    page!.waitFor(`document.querySelector("[data-address]")?.value === ${JSON.stringify(text)}`, {
      label: `the address bar showing ${text}`,
    });

  await check("internal pages: rune:// and chrome:// open Rune's pages; version, GPU, flags, the list", async () => {
    await newTab();
    const blankTab = await page!.waitFor<string>(
      `document.activeElement === document.querySelector("[data-address]") && document.querySelector('nav li[aria-current="page"]')?.dataset.appId`,
      { label: "a new tab's address bar" },
    );
    // chrome:// addresses are rune:// pages; the address bar shows where you are.
    await enterAddress("chrome://version");
    await page!.waitFor(
      `document.querySelector('[data-internal-page="version"] [data-row="version:Chromium"]')?.textContent.length > 3`,
      { label: "rune://version with Chromium's version" },
    );
    await addressShows("rune://version");
    const version = await page!.eval<string>(`document.querySelector('[data-internal-page="version"]').innerText`);
    for (const part of ["Electron", "V8", "User agent", "Profile path"])
      if (!version.includes(part)) throw new Error(`rune://version doesn't show ${part}`);
    if (await page!.eval<boolean>(`!document.querySelector('[data-settings-nav="about"][aria-current="page"]')`))
      throw new Error("About isn't highlighted for an internal page");
    await shot("internal-version.png");

    await enterAddress("rune://gpu");
    await page!.waitFor(`!!document.querySelector('[data-internal-page="gpu"] [data-gpu-feature]')`, {
      timeoutMs: 15_000,
      label: "rune://gpu's feature status",
    });
    await addressShows("rune://gpu");
    await shot("internal-gpu.png");

    // Flags: set one, it's saved for the next start, and asks for a relaunch; reset.
    await enterAddress("about:flags");
    await page!.waitFor(`!!document.querySelector('[data-flag="enable-quic"]')`, { label: "rune://flags" });
    await addressShows("rune://flags");
    await page!.eval(`(() => {
      const select = document.querySelector('[data-flag="enable-quic"] select');
      select.value = "disabled";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    await page!.waitFor(
      `document.querySelector('[data-flag="enable-quic"]')?.dataset.flagValue === "disabled" && !!document.querySelector("[data-flags-relaunch]")`,
      { label: "the flag set, and a relaunch asked for" },
    );
    const saved = JSON.parse(readFileSync(join(profile, "flags.json"), "utf8"));
    if (saved["enable-quic"] !== "disabled") throw new Error(`flags.json: ${JSON.stringify(saved)}`);
    await type("[data-flags-search]", "dark mode");
    await page!.waitFor(
      `document.querySelectorAll("[data-flag]").length === 1 && !!document.querySelector('[data-flag="enable-force-dark"]')`,
      { label: "searching the flags" },
    );
    await type("[data-flags-search]", "");
    // The row comes back with its value.
    await page!.waitFor(`document.querySelector('[data-flag="enable-quic"] select')?.value === "disabled"`, {
      label: "the flag's value after the search",
    });
    await shot("internal-flags.png");
    await click("[data-flags-reset]");
    await page!.waitFor(`!document.querySelector("[data-flags-relaunch]")`, { label: "flags reset" });

    // Settings pages: Chromium's sub-pages, and the address of the one shown.
    await enterAddress("chrome://settings/search");
    await page!.waitFor(
      `document.querySelector("[data-settings-shell]")?.dataset.settingsTarget === "browser-search" && !!document.querySelector('[data-settings="general"] [data-settings-part="browser-search"]')`,
      { label: "chrome://settings/search → Settings: General, at Search engine" },
    );
    await addressShows("rune://settings/browser-search");
    await enterAddress("chrome://extensions");
    await page!.waitFor(`document.querySelector("[data-settings-shell]")?.dataset.settingsShell === "extensions"`, {
      label: "chrome://extensions → Settings: Extensions",
    });
    await addressShows("rune://extensions");
    await enterAddress("chrome://history");
    await page!.waitFor(`!!document.querySelector("[data-browsing-history]")`, { label: "chrome://history → History" });
    await addressShows("rune://history");

    // The list of them all; an address that isn't a page lands there.
    await enterAddress("chrome://dino");
    await page!.waitFor(`!!document.querySelector('[data-internal-page="rune-urls"] [data-rune-url="gpu"]')`, {
      label: "rune://rune-urls",
    });
    if (
      await page!.eval<boolean>(
        `document.querySelector('[data-chromium-url="password-manager"]')?.dataset.status !== "not-yet"`,
      )
    )
      throw new Error("chrome://password-manager isn't listed as not there yet");
    await shot("internal-urls.png");
    await click('[data-rune-url="version"] button');
    await page!.waitFor(`!!document.querySelector('[data-internal-page="version"]')`, { label: "a link in the list" });

    // The command bar opens them too.
    await runCommand("chrome://gpu", "route.open");
    await page!.waitFor(`!!document.querySelector('[data-internal-page="gpu"]')`, {
      label: "command bar → rune://gpu",
    });
    await apiCall(`/api/apps/${blankTab}`, { method: "DELETE" });
    return "chrome://, about: and rune:// addresses; version, GPU, flags saved for the next start, settings pages, the list";
  });

  await check("load errors: a certificate that isn't valid warns first, unreachable sites say why", async () => {
    // A site with a self-signed certificate (made with openssl, which CI's machines have).
    const certDir = mkdtempSync(join(tempDir, "rune-e2e-cert-"));
    const made = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(certDir, "key.pem"),
        "-out",
        join(certDir, "cert.pem"),
        "-days",
        "2",
        "-subj",
        "/CN=127.0.0.1",
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const insecure = made.success
      ? Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          tls: {
            cert: readFileSync(join(certDir, "cert.pem"), "utf8"),
            key: readFileSync(join(certDir, "key.pem"), "utf8"),
          },
          fetch: () =>
            new Response(`<!doctype html><title>Self-signed site</title><h1>Behind a self-signed certificate</h1>`, {
              headers: { "Content-Type": "text/html" },
            }),
        })
      : null;
    let tabId: string | undefined;
    try {
      await newTab();
      tabId = await page!.waitFor<string>(`document.querySelector('nav li[aria-current="page"]')?.dataset.appId`, {
        label: "the new tab",
      });
      let tab = `[data-web-tab="${tabId}"]`;
      // Nothing listens on this port: refused, with Chromium's words and a Reload button.
      const closed = await new Promise<number>((resolve) => {
        const srv = createServer().listen(0, "127.0.0.1", () => {
          const { port } = srv.address() as { port: number };
          srv.close(() => resolve(port));
        });
      });
      await enterAddress(`http://127.0.0.1:${closed}/`);
      await page!.waitFor(`document.querySelector('${tab} [data-load-error]')?.dataset.loadError === "network"`, {
        timeoutMs: 20_000,
        label: "the error page for a refused connection",
      });
      const refused = await page!.eval<string>(`document.querySelector('${tab} [data-load-error]').innerText`);
      if (!refused.includes("refused to connect") || !refused.includes("ERR_CONNECTION_REFUSED"))
        throw new Error(`the error page says: ${refused}`);
      await addressShows(`127.0.0.1:${closed}`);
      await shot("load-error-network.png");
      if (!insecure) {
        // CI must cover the certificate warning; a computer without openssl only checks the rest.
        const why = `openssl isn't available (${made.stderr.toString().trim()})`;
        if (process.env.CI) throw new Error(why);
        return `${why}: only the network error`;
      }

      // In a new tab, so the warning is its very first page.
      await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
      await newTab();
      tabId = await page!.waitFor<string>(
        `document.querySelector('nav li[aria-current="page"]')?.dataset.appId !== ${JSON.stringify(tabId)} && document.querySelector('nav li[aria-current="page"]')?.dataset.appId`,
        { label: "another new tab" },
      );
      tab = `[data-web-tab="${tabId}"]`;
      const url = `https://127.0.0.1:${insecure.port}/`;
      await enterAddress(url);
      await page!.waitFor(`document.querySelector('${tab} [data-load-error]')?.dataset.loadError === "certificate"`, {
        timeoutMs: 20_000,
        label: "Your connection is not private",
      });
      const warning = await page!.eval<string>(`document.querySelector('${tab} [data-load-error]').innerText`);
      if (!warning.includes("Your connection is not private") || !warning.includes("NET::ERR_CERT"))
        throw new Error(`the warning says: ${warning}`);
      await page!.waitFor(`document.querySelector("[data-address-bar]")?.dataset.addressIcon === "triangle-alert"`, {
        label: "the address bar warns",
      });
      await click(`${tab} [data-load-error-advanced]`);
      await page!.waitFor(
        `document.querySelector('${tab} [data-certificate-details]')?.innerText.includes("127.0.0.1")`,
        { label: "the certificate's details under Advanced" },
      );
      await shot("load-error-certificate.png");
      await click(`${tab} [data-load-error-proceed]`);
      await page!.waitFor(
        `!document.querySelector('${tab} [data-load-error]') && document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Self-signed site")`,
        { timeoutMs: 20_000, label: "the site, after Proceed" },
      );
      // Still marked as not secure while it's open.
      await page!.waitFor(`document.querySelector("[data-address-bar]")?.dataset.addressIcon === "triangle-alert"`, {
        label: "the address bar still warns",
      });
      return "refused connection, self-signed certificate: warning, details, proceed";
    } finally {
      if (tabId) await apiCall(`/api/apps/${tabId}`, { method: "DELETE" }).catch(() => {});
      insecure?.stop(true);
      rmSync(certDir, { recursive: true, force: true });
    }
  });

  /** Makes a web tab at one of the site's /hist/<n> pages, shows it and waits for the page. */
  const historyTab = async (n: number) => {
    const { id } = await apiCall<{ id: string }>("/api/apps", {
      method: "POST",
      body: { url: `${site.url.origin}/hist/${n}` },
    });
    await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${id}"]')`, { label: "tab in the sidebar" });
    await click(`nav li[data-app-id="${id}"]`);
    await titleIs(`[data-web-tab="${id}"]`, `History ${n}`);
    return id;
  };
  /** Waits until the page in the web tab `tab` has this title. */
  const titleIs = (tab: string, title: string) =>
    waitForValue(async () => ((await inView<string>(tab, "document.title")) === title ? true : undefined), 20_000);

  await check("crashed tabs: Aw, Snap! with the error code, agents are told, Reload brings the page back", async () => {
    const tabId = await historyTab(1);
    const tab = `[data-web-tab="${tabId}"]`;
    let other: string | undefined;
    try {
      // The page's process dies: chrome://kill ends it at once (chrome://crash would wait for its crash dump,
      // which takes far longer than this allows on Linux CI).
      await page!.eval(`document.querySelector('${tab} webview').loadURL("chrome://kill").catch(() => {}), true`);
      await page!.waitFor(`document.querySelector('${tab} [data-load-error]')?.dataset.loadError === "crash"`, {
        timeoutMs: 20_000,
        label: "the sad tab",
      });
      // The crashed page's load can be reported as failed after the crash (on Linux CI it is): the sad tab stays.
      await page!.eval(
        `document.querySelector('${tab} webview').dispatchEvent(Object.assign(new Event("did-fail-load"), { errorCode: -2, errorDescription: "ERR_FAILED", validatedURL: "chrome://kill/", isMainFrame: true })), true`,
      );
      if ((await page!.eval(`document.querySelector('${tab} [data-load-error]')?.dataset.loadError`)) !== "crash")
        throw new Error("a failed load reported after the crash replaced the sad tab");
      const text = await page!.eval<string>(`document.querySelector('${tab} [data-load-error]').innerText`);
      for (const words of ["Aw, Snap!", "Something went wrong while displaying this webpage.", "Error code: "])
        if (!text.includes(words)) throw new Error(`the sad tab says: ${text}`);
      const code = await page!.eval<string>(`document.querySelector('${tab} [data-load-error-code]').innerText`);
      await closeAddress();
      await shot("crashed-tab.png");
      // The agent's page tools say the page crashed rather than waiting for it.
      const told = await page!.eval<string>(
        `Promise.race([window.__runeTabs.eval(${JSON.stringify(tabId)}, "1").then(() => "ran", (e) => String(e)), new Promise((r) => setTimeout(() => r("hung"), 5000))])`,
      );
      if (!told.includes("crashed")) throw new Error(`the agent's eval got: ${told}`);
      // The address stays, and Reload brings the page back.
      await page!.waitFor(`document.querySelector("[data-address]")?.value.includes("/hist/1")`, {
        label: "the address kept",
      });
      await click(`${tab} [data-load-error-reload]`);
      await page!.waitFor(`!document.querySelector('${tab} [data-load-error]')`, { label: "the sad tab gone" });
      await titleIs(tab, "History 1");
      if ((await page!.eval(`window.__runeTabs.eval(${JSON.stringify(tabId)}, "1 + 1")`)) !== 2)
        throw new Error("the page doesn't run the agent's scripts after Reload");

      // In the background: reloaded by itself once it's shown, like Chrome (a tab that wasn't reloaded lately).
      other = await historyTab(3);
      const bg = `[data-web-tab="${other}"]`;
      await click(`nav li[data-app-id="${tabId}"]`);
      const crashInBackground = async () => {
        await page!.eval(`document.querySelector('${bg} webview').loadURL("chrome://kill").catch(() => {}), true`);
        await page!.waitFor(`document.querySelector('${bg} [data-load-error]')?.dataset.loadError === "crash"`, {
          timeoutMs: 20_000,
          label: "the sad tab in the background",
        });
      };
      await crashInBackground();
      await click(`nav li[data-app-id="${other}"]`);
      await page!.waitFor(`!document.querySelector('${bg} [data-load-error]')`, { label: "reloaded once shown" });
      await titleIs(bg, "History 3");
      // Crashing again right after: no more reloading by itself, and what to try.
      await click(`nav li[data-app-id="${tabId}"]`);
      await crashInBackground();
      await click(`nav li[data-app-id="${other}"]`);
      await Bun.sleep(500);
      const again = await page!.eval<string>(`document.querySelector('${bg} [data-load-error]')?.innerText ?? ""`);
      if (!again.includes("Aw, Snap!") || !again.includes("Restarting your computer"))
        throw new Error(`crashing again soon after shows: ${again || "the page"}`);
      await closeAddress();
      await shot("crashed-tab-again.png");
      return `"${code}", the agent told, reloaded; a background tab reloads once shown, but not when it crashes again`;
    } finally {
      await apiCall(`/api/apps/${tabId}`, { method: "DELETE" }).catch(() => {});
      if (other) await apiCall(`/api/apps/${other}`, { method: "DELETE" }).catch(() => {});
    }
  });

  await check(
    "tab history: back/forward comes back after a restart, when an unloaded tab opens, and with Ctrl+Shift+T",
    async () => {
      const tabId = await historyTab(1);
      const tab = `[data-web-tab="${tabId}"]`;
      const li = (id: string) => `nav li[data-app-id="${id}"]`;
      const made: string[] = [tabId];
      /** The page's own back/forward length, and that the back button can go back. */
      const canGoBack = async (t: string, length: number) => {
        const got = await waitForValue(async () => {
          const n = await inView<number>(t, "history.length");
          return n === length ? n : undefined;
        }, 15_000).catch(() => inView<number>(t, "history.length"));
        if (got !== length) throw new Error(`the page has ${got} pages of history, not ${length}`);
        await page!.waitFor(`!document.querySelector("[data-back]")?.disabled`, { label: "the back button on" });
      };
      try {
        for (const n of [2, 3]) {
          await inView(tab, `location.href = "/hist/${n}", true`);
          await titleIs(tab, `History ${n}`);
        }
        // Kept with the tab on the server.
        const saved = await waitForValue(async () => {
          const r = await apiCall<{ history: { entries: { url: string; title: string }[]; index: number } | null }>(
            `/api/apps/${tabId}/history`,
          );
          return r.history?.entries.length === 3 && r.history.index === 2 ? r.history : undefined;
        });
        if (saved.entries[0]!.title !== "History 1") throw new Error(`saved: ${JSON.stringify(saved)}`);

        // A restart: a tab with its address and saved history, opened by a window that never had it (a copy of
        // the tab is exactly that, made by the server).
        const copy = await apiCall<{ id: string }>(`/api/apps/${tabId}/duplicate`, { method: "POST" });
        made.push(copy.id);
        const copyTab = `[data-web-tab="${copy.id}"]`;
        await page!.waitFor(`!!document.querySelector('${li(copy.id)}')`, { label: "the restored tab" });
        await click(li(copy.id));
        await titleIs(copyTab, "History 3");
        await canGoBack(copyTab, 3);
        await closeAddress();
        await shot("tab-history-restored.png");
        await click("[data-back]");
        await titleIs(copyTab, "History 2");
        await inView(copyTab, "history.back(), true");
        await titleIs(copyTab, "History 1");
        await page!.waitFor(`!document.querySelector("[data-forward]")?.disabled`, { label: "the forward button on" });
        await click("[data-forward]");
        await titleIs(copyTab, "History 2");

        // Unloaded, then opened again: the same history.
        await page!.eval(`window.__runeTabs.sweep(4 * 3600_000)`);
        await page!.waitFor(`!document.querySelector('${tab}')`, { label: "the first tab unloaded" });
        await click(li(tabId));
        await titleIs(tab, "History 3");
        await canGoBack(tab, 3);

        // Closed, then Ctrl+Shift+T: the same history.
        await click(`${li(tabId)} [data-close-tab]`);
        await page!.waitFor(`!document.querySelector('${li(tabId)}')`, { label: "closed" });
        made.shift();
        const before = await page!.eval<string[]>(
          `[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId)`,
        );
        await page!.eval(
          `window.dispatchEvent(new KeyboardEvent("keydown", { key: "T", ${mod}: true, shiftKey: true, bubbles: true })), true`,
        );
        const reopened = await page!.waitFor<string>(
          `[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId).find((id) => !${JSON.stringify(before)}.includes(id))`,
          { label: "reopened", timeoutMs: 20_000 },
        );
        made.push(reopened);
        const reopenedTab = `[data-web-tab="${reopened}"]`;
        await titleIs(reopenedTab, "History 3");
        await canGoBack(reopenedTab, 3);
        await click("[data-back]");
        await titleIs(reopenedTab, "History 2");
        return "3 pages back after a restart (back and forward buttons, history.back()), unloading and Ctrl+Shift+T";
      } finally {
        for (const id of made) await apiCall(`/api/apps/${id}`, { method: "DELETE" }).catch(() => {});
      }
    },
  );

  await check(
    "bookmarks: the star and Ctrl+D, the bar and menu, address and command bar, the page, import from Chrome",
    async () => {
      type Node = { id: string; title: string; url?: string; children?: Node[] };
      const tree = () => apiCall<Node>("/api/bookmarks");
      const all = (n: Node): Node[] => [n, ...(n.children ?? []).flatMap(all)];
      const find = async (title: string) => all(await tree()).find((n) => n.title === title);
      const folderOf = async (id: string) => (await tree()).children!.find((f) => all(f).some((n) => n.id === id))?.id;
      const tabApp = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/second` },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabApp.id}"]')`, { label: "tab" });
      await click(`nav li[data-app-id="${tabApp.id}"]`);
      const tab = `[data-web-tab="${tabApp.id}"]`;
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${tabApp.id}"]')?.innerText.includes("Second page")`,
        {
          timeoutMs: 20_000,
          label: "page loaded",
        },
      );
      const star = `[data-address-bar] [data-bookmark-star]`;
      await page!.waitFor(`document.querySelector('${star}')?.dataset.bookmarkStar === "off"`, { label: "empty star" });

      // The star bookmarks the page, and its popover renames it right away.
      await click(star);
      await page!.waitFor(`document.querySelector("[data-bookmark-editor]")?.innerText.includes("Bookmark added")`, {
        label: "popover",
      });
      await type("[data-bookmark-name]", "My second page");
      await shot("bookmark-popover.png");
      await click("[data-bookmark-done]");
      await page!.waitFor(`!document.querySelector("[data-bookmark-editor]")`, { label: "popover closed" });
      const second = await waitForValue(async () => {
        const n = await find("My second page");
        return n?.url === `${site.url.origin}/second` ? n : undefined;
      }).catch(async () => {
        throw new Error(`the star's bookmark wasn't renamed: ${JSON.stringify(await tree())}`);
      });
      if ((await folderOf(second.id)) !== "1") throw new Error("the first bookmark isn't on the bookmarks bar");
      await page!.waitFor(`document.querySelector('${star}')?.dataset.bookmarkStar === "on"`, { label: "filled star" });

      // Ctrl+D in the page bookmarks it (and doesn't pin the tab any more); the popover moves it.
      const press = (keyCode: string, modifiers: string[]) =>
        page!.eval(`(() => {
          const view = document.querySelector('${tab} webview');
          view.focus();
          for (const type of ["keyDown", "keyUp"]) view.sendInputEvent({ type, keyCode: ${JSON.stringify(keyCode)}, modifiers: ${JSON.stringify(modifiers)} });
          return true;
        })()`);
      await page!.eval(`document.querySelector('${tab} webview').loadURL("${site.url.origin}/").catch(() => {}), true`);
      await page!.waitFor(`document.querySelector('${star}')?.dataset.bookmarkStar === "off"`, {
        timeoutMs: 20_000,
        label: "another page",
      });
      await press("D", [modKey]);
      await page!.waitFor(`!!document.querySelector("[data-bookmark-editor]")`, { label: "popover from Ctrl+D" });
      await page!.eval(`(() => {
        const select = document.querySelector("[data-bookmark-folder]");
        select.value = "2";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`);
      await click("[data-bookmark-done]");
      const testSite = await waitForValue(async () => {
        const n = await find("Test site");
        return n && (await folderOf(n.id)) === "2" ? n : undefined;
      }).catch(async () => {
        throw new Error(`Ctrl+D's bookmark isn't in other bookmarks: ${JSON.stringify(await tree())}`);
      });
      if (
        await page!.eval<boolean>(
          `document.querySelector('nav li[data-app-id="${tabApp.id}"]').hasAttribute("data-pinned")`,
        )
      )
        throw new Error("Ctrl+D pinned the tab");

      // The bookmarks bar, from the command bar: the bar's bookmark, and other bookmarks at its end.
      await runCommand("show the bookmarks bar", "bookmarks.bar");
      await page!.waitFor(`!!document.querySelector('[data-bookmarks-bar] [data-bar-item="${second.id}"]')`, {
        label: "bookmark on the bar",
      });
      await click(`[data-bookmarks-bar] [data-bar-item="2"]`);
      await page!.waitFor(`!!document.querySelector('[data-bookmarks-menu] [data-bookmark-item="${testSite.id}"]')`, {
        label: "other bookmarks' menu",
      });
      await shot("bookmarks-bar.png");
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      await page!.waitFor(`!document.querySelector("[data-bookmarks-menu]")`, { label: "menu closed" });
      // Clicking one on the bar opens it in the tab.
      await click(`[data-bookmarks-bar] [data-bar-item="${second.id}"]`);
      await page!.waitFor(`document.querySelector('${star}')?.dataset.bookmarkStar === "on"`, {
        timeoutMs: 20_000,
        label: "opened from the bar",
      });

      // The menu in the sidebar's top row.
      await fromMenu("", "bookmarks");
      await page!.waitFor(`!!document.querySelector('[data-bookmarks-menu] [data-bookmark-item="${second.id}"]')`, {
        label: "bookmarks menu",
      });
      await shot("bookmarks-menu.png");
      await page!.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
      await page!.waitFor(`!document.querySelector("[data-bookmarks-menu]")`, { label: "menu closed again" });

      // The address bar suggests bookmarks while typing; so does the command bar.
      await page!.eval(`(() => {
        const input = document.querySelector("[data-address]");
        input.focus();
        input.value = "my sec";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        return true;
      })()`);
      await page!.waitFor(`!!document.querySelector('[data-suggestions] [data-suggestion="bookmark:${second.id}"]')`, {
        label: "bookmark suggested",
      });
      // A page that's bookmarked and in history is one row, the bookmark's (history answers a moment later).
      await new Promise((r) => setTimeout(r, 300));
      const urls = await page!.eval<string[]>(
        `[...document.querySelectorAll("[data-suggestions] [data-suggestion-url]")].map((e) => e.dataset.suggestionUrl)`,
      );
      if (new Set(urls).size !== urls.length) throw new Error(`the same page suggested twice: ${urls.join(", ")}`);
      await page!.eval(
        `document.querySelector("[data-address]").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
      );
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ${mod}: true, bubbles: true })), true`,
      );
      await page!.waitFor(`!!document.querySelector("[data-command-bar] input")`, { label: "command bar" });
      await type("[data-command-bar] input", "my second page");
      await page!.waitFor(`!!document.querySelector('[data-command-bar] [data-command="bookmark:${second.id}"]')`, {
        label: "bookmark in the command bar",
      });
      await page!.eval(
        `document.querySelector("[data-command-bar] input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`,
      );

      // The bookmarks page (Ctrl+Shift+O): import from the fixture Chrome profile.
      await page!.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "${process.platform === "darwin" ? "b" : "O"}", code: "Key${process.platform === "darwin" ? "B" : "O"}", ${mod}: true, ${process.platform === "darwin" ? "altKey" : "shiftKey"}: true, bubbles: true })), true`,
      );
      await page!.waitFor(`!!document.querySelector("[data-bookmarks-page]")`, { label: "bookmarks page" });
      // Settings → Browser → Import has the same import (it opens the bookmarks page's).
      await openSettingsAt("browser-import");
      await click("[data-import-bookmarks]");
      await page!.waitFor(`!!document.querySelector("[data-bookmarks-page]")`, { label: "bookmarks page again" });
      await page!.waitFor(`!!document.querySelector("[data-bookmarks-import-dialog] [data-import-source]")`, {
        label: "Chrome's profile offered",
      });
      await shot("bookmarks-import.png");
      await click("[data-bookmarks-import-dialog] [data-import-source]");
      await page!.waitFor(`!document.querySelector("[data-bookmarks-import-dialog]")`, { label: "imported" });
      const imported = await waitForValue(async () => {
        const root = await tree();
        const bar = root.children!.find((f) => f.id === "1")!;
        const folder = bar.children!.find((n) => n.title === "Imported from Chromium");
        return folder?.children?.some((n) => n.title === "Chrome docs") ? folder : undefined;
      }).catch(async () => {
        throw new Error(`Chrome's bookmarks didn't come in: ${JSON.stringify(await tree())}`);
      });
      if (!(await find("An essay"))) throw new Error("other bookmarks weren't imported");
      await page!.waitFor(`!!document.querySelector('[data-bookmarks-page] [data-bookmark-row="${imported.id}"]')`, {
        label: "imported folder on the page",
      });
      await shot("bookmarks-page.png");

      // Dragged to the top of the bar, before "My second page".
      await page!.eval(`(() => {
        const from = document.querySelector('[data-bookmark-row="${imported.id}"]');
        const to = document.querySelector('[data-bookmark-row="${second.id}"]');
        const dataTransfer = new DataTransfer();
        from.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer }));
        const r = to.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, dataTransfer, clientX: r.left + 20, clientY: r.top + 3 };
        to.dispatchEvent(new DragEvent("dragover", at));
        to.dispatchEvent(new DragEvent("drop", at));
        from.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer }));
        return true;
      })()`);
      await waitForValue(async () => {
        const bar = (await tree()).children!.find((f) => f.id === "1")!;
        return bar.children![0]?.id === imported.id ? true : undefined;
      }).catch(() => {
        throw new Error("dragging didn't reorder the bar");
      });

      // Renamed in place.
      await click(`[data-bookmark-row="${second.id}"] [data-bookmark-edit]`);
      await page!.waitFor(`!!document.querySelector('[data-bookmark-editing="${second.id}"]')`, { label: "editing" });
      await type(`[data-bookmark-editing="${second.id}"] [data-edit-name]`, "Second, renamed");
      await page!.eval(`document.querySelector('[data-bookmark-editing="${second.id}"]').requestSubmit(), true`);
      await waitForValue(async () => ((await find("Second, renamed")) ? true : undefined));

      // Search finds them in every folder; Delete removes one.
      await type("[data-bookmarks-search]", "essay");
      const essay = (await find("An essay"))!;
      await page!.waitFor(`!!document.querySelector('[data-bookmark-row="${essay.id}"]')`, { label: "search result" });
      await page!.eval(`(() => {
        const row = document.querySelector('[data-bookmark-row="${essay.id}"]');
        row.focus();
        row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
        return true;
      })()`);
      await waitForValue(async () => ((await find("An essay")) ? undefined : true)).catch(() => {
        throw new Error("Delete didn't remove the bookmark");
      });
      await type("[data-bookmarks-search]", "");

      // Turned off again, for the checks after this one.
      await runCommand("hide the bookmarks bar", "bookmarks.bar");
      await page!.waitFor(`!document.querySelector("[data-bookmarks-bar]")`, { label: "bar hidden" });
      return "star, Ctrl+D, popover, bar, menu, suggestions, command bar, import, drag, rename, search, delete";
    },
  );

  await check(
    "page menu: a link in a new or private window; a video's Loop, Show controls, Picture in picture",
    async () => {
      const mainId = await page!.eval<string>("window.rune.window.id");
      const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
      await newTab();
      const tabId = await page!.waitFor<string>(
        `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
        { label: "web tab" },
      );
      const tab = `[data-web-tab="${tabId}"]`;
      await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
      await page!.eval(`(() => {
        const input = document.querySelector('${chromeFor(tab)} [data-address]');
        input.value = "${site.url.origin}/media";
        input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        input.form.requestSubmit();
        return true;
      })()`);
      await page!.waitFor(
        `document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Media page")`,
        {
          timeoutMs: 20_000,
          label: "media page",
        },
      );
      const inPage = <T>(code: string) =>
        page!.eval<T>(`document.querySelector('${tab} webview').executeJavaScript(${JSON.stringify(code)})`);
      await waitForValue(
        async () => ((await inPage<number>(`document.getElementById("clip").readyState`)) >= 1 ? true : undefined),
        15_000,
      ).catch(() => {
        throw new Error("the video didn't load");
      });

      type Item = { label: string; enabled: boolean; checked?: boolean };
      /** Right-clicks an element of the page (real input, through the guest's DevTools) and reads the menu it got. */
      const menuAt = async (guest: Page, selector: string, win: Page = page!) => {
        const at = await guest.eval<{ x: number; y: number }>(
          `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
        );
        for (const type of ["mousePressed", "mouseReleased"])
          await guest.send("Input.dispatchMouseEvent", { type, ...at, button: "right", clickCount: 1 });
        return waitForValue(async () => {
          const items = await win.eval<Item[] | null>("window.rune.web.testContextMenu()");
          return items?.length ? items : undefined;
        }).catch(() => {
          throw new Error(`no menu for ${selector}`);
        });
      };
      const pick = (items: Item[], label: string) => {
        const item = items.find((i) => i.label === label);
        if (!item) throw new Error(`no "${label}" in ${items.map((i) => i.label).join(", ")}`);
        return item;
      };
      const choose = async (label: string, win: Page = page!) => {
        if ((await win.eval<unknown>(`window.rune.web.testContextMenu(${JSON.stringify(label)})`)) === null)
          throw new Error(`"${label}" can't be clicked`);
      };
      const windowTabs = async (windowId: string) =>
        (
          await apiCall<{ id: string; url: string; windowId: string | null; workspaceId: string }[]>("/api/apps")
        ).filter((t) => t.windowId === windowId);
      /** The page of a window opened since, once it has loaded. */
      const openedWindow = async (match: (id: string) => boolean, label: string) => {
        const target = await waitForValue(async () => {
          const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string }[];
          return list.find((t) => {
            const id =
              t.type === "page" && t.url.startsWith("app://") ? new URL(t.url).searchParams.get("window") : null;
            return !!id && id !== mainId && match(id);
          });
        }, 20_000).catch(() => {
          throw new Error(`no ${label} opened`);
        });
        const win = await Page.connect(port, 10_000, (t) => t.url === target.url);
        await win.waitFor(`!!document.querySelector("[data-sidebar-footer] [data-more-menu]")`, {
          label: `${label} to load`,
        });
        return { win, id: new URL(target.url).searchParams.get("window")! };
      };
      const closeWindow = (win: Page) => win.eval("setTimeout(() => window.rune.window.close(), 50), true");

      const guest = await Page.connect(port, 10_000, (t) => t.type === "webview" && t.url.endsWith("/media"));
      const opened: Page[] = [];
      try {
        // A video: Loop and Show controls reflect the element, and act on it; Picture in picture.
        let items = await menuAt(guest, "#clip");
        const labels = items.map((i) => i.label);
        for (const label of [
          "Loop",
          "Show controls",
          "Open video in new tab",
          "Copy video address",
          "Picture in picture",
        ])
          pick(items, label);
        if (labels.indexOf("Loop") > labels.indexOf("Open video in new tab"))
          throw new Error(`Loop comes after the video's address: ${labels.join(", ")}`);
        if (pick(items, "Loop").checked !== false || pick(items, "Show controls").checked !== false)
          throw new Error(`a fresh video's checkboxes: ${JSON.stringify(items.slice(0, 2))}`);
        await choose("Loop");
        await waitForValue(async () =>
          (await inPage<boolean>(`document.getElementById("clip").loop`)) ? true : undefined,
        );
        // The video that was clicked, not another one playing the same address.
        if (await inPage<boolean>(`document.getElementById("decoy").loop`))
          throw new Error("Loop went to another video");
        items = await menuAt(guest, "#clip");
        if (pick(items, "Loop").checked !== true) throw new Error("Loop isn't checked on a looping video");
        await choose("Show controls");
        await waitForValue(async () =>
          (await inPage<boolean>(`document.getElementById("clip").controls`)) ? true : undefined,
        );
        items = await menuAt(guest, "#clip");
        if (pick(items, "Show controls").checked !== true) throw new Error("Show controls isn't checked");
        await choose("Loop");
        await waitForValue(async () =>
          (await inPage<boolean>(`document.getElementById("clip").loop`)) ? undefined : true,
        );
        items = await menuAt(guest, "#clip");
        if (!pick(items, "Picture in picture").enabled) throw new Error("Picture in picture is disabled");
        await choose("Picture in picture");
        await waitForValue(
          async () =>
            (await inPage<string>(`document.pictureInPictureElement?.id ?? ""`)) === "clip" ? true : undefined,
          10_000,
        ).catch(() => {
          throw new Error("the video didn't go picture in picture");
        });
        items = await menuAt(guest, "#clip");
        if (pick(items, "Picture in picture").checked !== true) throw new Error("Picture in picture isn't checked");
        await choose("Picture in picture");
        await waitForValue(async () =>
          (await inPage<boolean>(`!!document.pictureInPictureElement`)) ? undefined : true,
        );
        await shot("context-menu-video.png");

        // A link: in a new window (of the same workspace), and in a private window.
        items = await menuAt(guest, "#link");
        const linkLabels = items.map((i) => i.label);
        const expected = ["Open link in new tab", "Open link in new window", "Open link in private window"];
        if (linkLabels.slice(0, 3).join("|") !== expected.join("|"))
          throw new Error(`the link's menu starts with ${linkLabels.slice(0, 4).join(", ")}`);
        await choose("Open link in new window");
        const normal = await openedWindow((id) => id.startsWith("w-"), "window for the link");
        opened.push(normal.win);
        const workspace = (await apiCall<{ id: string; workspaceId: string }[]>("/api/apps")).find(
          (t) => t.id === tabId,
        )!.workspaceId;
        const normalTab = await waitForValue(async () => {
          const [t] = await windowTabs(normal.id);
          return t?.url.endsWith("/second") ? t : undefined;
        }).catch(() => {
          throw new Error("the new window has no tab with the link");
        });
        if (normalTab.workspaceId !== workspace)
          throw new Error(`the link opened in workspace ${normalTab.workspaceId}, not ${workspace}`);
        await normal.win.waitFor(`document.querySelectorAll("nav li[data-app-id]").length === 1`, {
          label: "the link as the new window's only tab",
        });

        await menuAt(guest, "#link");
        await choose("Open link in private window");
        const priv = await openedWindow((id) => id.startsWith("private-"), "private window for the link");
        opened.push(priv.win);
        await waitForValue(async () => {
          const [t] = await windowTabs(priv.id);
          return t?.url.endsWith("/second") ? true : undefined;
        }).catch(() => {
          throw new Error("the private window has no tab with the link");
        });
        await priv.win.waitFor(
          `document.querySelector("webview")?.getAttribute("partition") === "persist:private-web"`,
          {
            label: "the link's tab in the private session",
          },
        );

        // From a private window: a new window is private too, and there's no other private window to open.
        await closeWindow(normal.win);
        await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
        const [privTab] = await windowTabs(priv.id);
        await priv.win.eval(
          `window.__runeRpc("page.navigate", { tabId: ${JSON.stringify(privTab!.id)}, url: ${JSON.stringify(`${site.url.origin}/media`)} })`,
        );
        const privGuest = await Page.connect(port, 20_000, (t) => t.type === "webview" && t.url.endsWith("/media"));
        opened.push(privGuest);
        await privGuest.waitFor(`!!document.getElementById("link")`, { label: "the private window's page" });
        items = await menuAt(privGuest, "#link", priv.win);
        if (pick(items, "Open link in private window").enabled)
          throw new Error("a private window offers another private window");
        await choose("Open link in new window", priv.win);
        const privAgain = await openedWindow(
          (id) => id.startsWith("private-") && id !== priv.id,
          "private window from a private window",
        );
        opened.push(privAgain.win);
        await closeWindow(privAgain.win);
        await closeWindow(priv.win);
        return "video: Loop, Show controls, Picture in picture; link: new window (same workspace), private window, private from private";
      } finally {
        guest.close();
        for (const win of opened) win.close();
      }
    },
  );

  await check("task manager: Shift+Esc lists the processes, sorted, refreshed; End process crashes a tab", async () => {
    const count = await page!.eval<number>(`document.querySelectorAll("nav li").length`);
    await newTab();
    const tabId = await page!.waitFor<string>(
      `document.querySelectorAll("nav li").length === ${count + 1} && document.querySelector("nav li:last-of-type").dataset.appId`,
      { label: "web tab" },
    );
    const tab = `[data-web-tab="${tabId}"]`;
    await page!.waitFor(`!!document.querySelector('${chromeFor(tab)} [data-address]')`, { label: "address bar" });
    await page!.eval(`(() => {
      const input = document.querySelector('${chromeFor(tab)} [data-address]');
      input.value = "${site.url.origin}/second";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
      input.form.requestSubmit();
      return true;
    })()`);
    await page!.waitFor(`document.querySelector('nav li[data-app-id="${tabId}"]')?.innerText.includes("Second page")`, {
      timeoutMs: 20_000,
      label: "a page",
    });
    const pidOfTab = await page!.eval<number>(
      `window.rune.internals.processes().then((list) => list.find((p) => p.tasks.some((t) => t.contentsId === document.querySelector('${tab} webview').getWebContentsId()))?.pid ?? 0)`,
    );
    if (!pidOfTab) throw new Error("the tab's process isn't listed");

    // Shift+Esc, like Chrome.
    await page!.eval(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", shiftKey: true, bubbles: true })), true`,
    );
    await page!.waitFor(`!!document.querySelector('[data-internal-page="task-manager"] [data-task-pid]')`, {
      label: "rune://task-manager",
    });
    await addressShows("rune://task-manager");
    const kinds = await page!.eval<string[]>(
      `[...document.querySelectorAll("[data-task-kind]")].map((r) => r.dataset.taskKind)`,
    );
    for (const kind of ["browser", "window", "tab"])
      if (!kinds.includes(kind)) throw new Error(`no ${kind} process in ${kinds.join(", ")}`);
    const row = `[data-task-pid="${pidOfTab}"]`;
    const rowText = await page!.eval<string>(`document.querySelector('${row}')?.innerText ?? ""`);
    if (!rowText.includes("Tab: Second page")) throw new Error(`the tab's row: ${rowText}`);
    if (
      !/[1-9][\d,]*K/.test(await page!.eval<string>(`document.querySelector('${row} [data-task-memory]').textContent`))
    )
      throw new Error("the tab's memory isn't shown");

    // Sorted by memory, biggest first.
    await click('[data-task-sort="memory"]');
    await page!.waitFor(
      `(() => { const m = [...document.querySelectorAll("[data-task-memory]")].map((e) => Number(e.textContent.replace(/[^\\d]/g, ""))); return m.length > 2 && m.every((v, i) => i === 0 || m[i - 1] >= v); })()`,
      { label: "rows sorted by memory" },
    );
    // Refreshed: a new page in a tab shows up without reloading the list.
    await page!.eval(`document.querySelector('${tab} webview').executeJavaScript("document.title = 'Renamed page'")`);
    await page!.waitFor(`document.querySelector('${row}')?.innerText.includes("Renamed page")`, {
      label: "the list refreshed",
      timeoutMs: 8_000,
    });
    await shot("task-manager.png");

    // The browser can't be ended; the tab's process can.
    await click('[data-task-kind="browser"]');
    if (await page!.eval<boolean>(`!document.querySelector("[data-task-end]").disabled`))
      throw new Error("End process is offered for the browser");
    await click(row);
    await page!.waitFor(`!document.querySelector("[data-task-end]").disabled`, { label: "End process for the tab" });
    await click("[data-task-end]");
    await page!.waitFor(`!document.querySelector('${row}')`, { label: "the tab's process gone", timeoutMs: 10_000 });
    await page!.waitFor(`document.querySelector('${tab} webview')?.isCrashed?.() !== false`, {
      label: "the tab crashed",
    });

    // chrome://task-manager is the same page.
    await enterAddress("chrome://task-manager");
    await page!.waitFor(`!!document.querySelector('[data-internal-page="task-manager"]')`, {
      label: "chrome://task-manager",
    });
    await addressShows("rune://task-manager");
    await apiCall(`/api/apps/${tabId}`, { method: "DELETE" });
    return "browser, windows and tabs with memory and CPU, sorted by memory, refreshed, End process";
  });

  await check("windows: new and private windows, tabs moved out and back, a closed window reopened", async () => {
    const mainId = await page!.eval<string>("window.rune.window.id");
    /** Closes a window from its own page: a moment later, so the answer gets back before the page is gone. */
    const closeWindow = (win: Page) => win.eval("setTimeout(() => window.rune.window.close(), 50), true");
    /** The page of another window, once it's open (found by the window id in its URL). */
    const windowPage = async (match: (id: string) => boolean, label: string) => {
      const target = await waitForValue(async () => {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; url: string }[];
        return list.find((t) => {
          const id = t.type === "page" && t.url.startsWith("app://") ? new URL(t.url).searchParams.get("window") : null;
          return !!id && id !== mainId && match(id);
        });
      }, 20_000).catch(() => {
        throw new Error(`no ${label} opened`);
      });
      const win = await Page.connect(port, 10_000, (t) => t.url === target.url);
      await win.send("Runtime.enable");
      win.on("Runtime.exceptionThrown", (e) =>
        pageErrors.push(`${label}: ${e.exceptionDetails?.exception?.description ?? e.exceptionDetails?.text}`),
      );
      await win.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await win.waitFor(`!!document.querySelector("[data-sidebar-footer] [data-more-menu]")`, {
        label: `${label} to load`,
      });
      return { win, id: new URL(target.url).searchParams.get("window")! };
    };
    const windowGone = (id: string) =>
      waitForValue(async () => {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { url: string }[];
        return list.some((t) => t.url.includes(`window=${id}`)) ? undefined : true;
      }, 15_000);
    const tabsIn = (win: Page) =>
      win.eval<string[]>(`[...document.querySelectorAll("nav li[data-app-id]")].map((li) => li.dataset.appId)`);
    const keys = (win: Page, key: string, shift = false) =>
      win.eval(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, ${mod}: true, shiftKey: ${shift}, bubbles: true })), true`,
      );
    const opened: Page[] = [];
    try {
      // Ctrl+N: a normal window with a new tab of its own.
      await keys(page!, "n");
      const second = await windowPage((id) => id.startsWith("w-"), "new window");
      opened.push(second.win);
      await second.win.waitFor(`document.querySelectorAll("nav li[data-app-id]").length === 1`, {
        label: "the new window's new tab",
      });
      const [secondTab] = await tabsIn(second.win);
      if ((await tabsIn(page!)).includes(secondTab!)) throw new Error("the new window's tab is in the first one too");
      if (await second.win.eval<boolean>(`!!document.querySelector("[data-private-badge]")`))
        throw new Error("a normal window is marked private");

      // Ctrl+Shift+N: a private window, marked as such, without agents or workspaces.
      await keys(page!, "N", true);
      const priv = await windowPage((id) => id.startsWith("private-"), "private window");
      opened.push(priv.win);
      await priv.win.waitFor(`document.querySelectorAll("nav li[data-app-id]").length === 1`, {
        label: "the private window's new tab",
      });
      const privateUi = await priv.win.eval<Record<string, unknown>>(`({
          badge: !!document.querySelector("[data-private-badge]"),
          tinted: document.querySelector("nav[data-sidebar]")?.hasAttribute("data-private-window"),
          agent: !!document.querySelector("[data-agent-show]"),
          workspaces: !!document.querySelector("[data-workspace-bar]"),
          title: document.title,
        })`);
      if (!privateUi.badge || !privateUi.tinted) throw new Error(`not marked private: ${JSON.stringify(privateUi)}`);
      if (privateUi.agent || privateUi.workspaces)
        throw new Error(`agent or workspaces shown: ${JSON.stringify(privateUi)}`);
      if (!String(privateUi.title).includes("Private")) throw new Error(`title: ${privateUi.title}`);
      await priv.win.screenshot(join(outDir, "window-private.png"));

      // A page in it sets a cookie; agents can't use the tab.
      const [privTab] = await tabsIn(priv.win);
      await priv.win.eval(
        `window.__runeRpc("page.navigate", { tabId: ${JSON.stringify(privTab)}, url: ${JSON.stringify(`${site.url.origin}/second`)} })`,
      );
      await priv.win.waitFor(`document.querySelector("webview")?.getURL?.().includes("/second")`, {
        label: "private page to load",
        timeoutMs: 20_000,
      });
      const partition = await priv.win.eval<string>(`document.querySelector("webview").getAttribute("partition")`);
      if (partition !== "persist:private-web") throw new Error(`private tab's session: ${partition}`);
      await priv.win.eval(
        `document.querySelector("webview").executeJavaScript('document.cookie = "private=1; max-age=3600"; document.cookie')`,
      );
      const refused = await apiCall(`/api/apps/${privTab}/chat`, { method: "POST", body: { prompt: "hi" } }).then(
        () => false,
        (err: Error) => err.message.includes("private"),
      );
      if (!refused) throw new Error("an agent started in a private tab");

      // Extensions run there only when allowed.
      const extensionsInPrivate = () =>
        priv.win.eval<number>(
          `window.rune.extensions.prepare("private").then(() => window.rune.extensions.actions("private", null)).then((a) => a.length)`,
        );
      const ext = (await page!.eval<{ extensions: { id: string }[] }>("window.rune.extensions.list()")).extensions[0];
      if (ext) {
        if ((await extensionsInPrivate()) !== 0) throw new Error("an extension runs in private windows unasked");
        await page!.eval(`window.rune.extensions.setAllowPrivate(${JSON.stringify(ext.id)}, true)`);
        await waitForValue(async () => ((await extensionsInPrivate()) > 0 ? true : undefined));
        await page!.eval(`window.rune.extensions.setAllowPrivate(${JSON.stringify(ext.id)}, false)`);
        await waitForValue(async () => ((await extensionsInPrivate()) === 0 ? true : undefined));
      }

      // Closing it deletes its tabs and its cookies.
      await closeWindow(priv.win);
      await windowGone(priv.id);
      await waitForValue(async () =>
        (await apiCall<{ private: boolean }[]>("/api/apps")).some((t) => t.private) ? undefined : true,
      );
      await keys(page!, "N", true);
      const again = await windowPage((id) => id.startsWith("private-") && id !== priv.id, "second private window");
      opened.push(again.win);
      await again.win.waitFor(`document.querySelectorAll("nav li[data-app-id]").length === 1`, {
        label: "the second private window's tab",
      });
      const [againTab] = await tabsIn(again.win);
      await again.win.eval(
        `window.__runeRpc("page.navigate", { tabId: ${JSON.stringify(againTab)}, url: ${JSON.stringify(`${site.url.origin}/second`)} })`,
      );
      await again.win.waitFor(`document.querySelector("webview")?.getURL?.().includes("/second")`, {
        label: "page in the second private window",
        timeoutMs: 20_000,
      });
      const cookie = await again.win.eval<string>(
        `document.querySelector("webview").executeJavaScript("document.cookie")`,
      );
      if (cookie.includes("private=1")) throw new Error(`a closed private window's cookie is still there: ${cookie}`);
      await closeWindow(again.win);
      await windowGone(again.id);

      // "Move to new window" from a tab's menu (a window's only tab has nothing to move from): it opens there, and leaves this one.
      const staying = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/`, windowId: mainId },
      });
      const moving = await apiCall<{ id: string }>("/api/apps", {
        method: "POST",
        body: { url: `${site.url.origin}/second`, windowId: mainId },
      });
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${moving.id}"]')`, { label: "tab to move" });
      await page!.eval(`(() => {
          const li = document.querySelector('nav li[data-app-id="${moving.id}"]');
          const r = li.getBoundingClientRect();
          li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 }));
          return true;
        })()`);
      await page!.waitFor(`!!document.querySelector("[data-context-menu]")`, { label: "tab menu" });
      await click("[data-context-menu] button", "Move to new window");
      const third = await windowPage((id) => id.startsWith("w-") && id !== second.id, "window of the moved tab");
      opened.push(third.win);
      await third.win.waitFor(`!!document.querySelector('nav li[data-app-id="${moving.id}"][aria-current="page"]')`, {
        label: "the moved tab, shown in its new window",
      });
      await page!.waitFor(`!document.querySelector('nav li[data-app-id="${moving.id}"]')`, {
        label: "the moved tab gone from the first window",
      });

      // And back, by dragging it onto the first window's tabs: its window had only it, so it closes.
      await page!.eval(`(() => {
          const target = document.querySelector("nav li[data-app-id]");
          const dt = new DataTransfer();
          dt.setData("application/x-rune-tab", ${JSON.stringify(moving.id)});
          const r = target.getBoundingClientRect();
          const at = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 20, clientY: r.bottom - 2 };
          target.dispatchEvent(new DragEvent("dragover", at));
          target.dispatchEvent(new DragEvent("drop", at));
          return true;
        })()`);
      await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${moving.id}"]')`, {
        label: "the tab dropped back into the first window",
      });
      await windowGone(third.id);

      // A closed window comes back with its tabs (Ctrl+Shift+T, as it's what was closed last).
      await closeWindow(second.win);
      await windowGone(second.id);
      await keys(page!, "T", true);
      const reopened = await windowPage((id) => id === second.id, "reopened window");
      opened.push(reopened.win);
      await reopened.win.waitFor(`!!document.querySelector('nav li[data-app-id="${secondTab}"]')`, {
        label: "the reopened window's tab",
      });
      await closeWindow(reopened.win);
      await windowGone(second.id);
      for (const id of [moving.id, staying.id]) await apiCall(`/api/apps/${id}`, { method: "DELETE" });
      return "Ctrl+N, Ctrl+Shift+N (marked, no agents, extensions when allowed, cookies gone), moved out by menu and back by drag, reopened";
    } finally {
      for (const win of opened) win.close();
    }
  });

  await check(
    "first-run setup: a new profile walks through it (import, layout, default browser, notifications, agent); skipped, run again",
    async () => {
      // Its own fresh profile and instance, without RUNE_SKIP_ONBOARDING (the rest of the checks have it). Its settings
      // say vertical tabs, like this profile's, so choosing horizontal ones is a change.
      const setupProfile = mkdtempSync(join(tempDir, "rune-e2e-setup-"));
      mkdirSync(join(setupProfile, "data"), { recursive: true });
      {
        const { Database } = await import("bun:sqlite");
        const db = new Database(join(setupProfile, "data", "rune.sqlite"));
        db.run("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)");
        db.run(`INSERT INTO settings (id, value) VALUES (1, '{"tabs":{"layout":"vertical"}}')`);
        db.close();
      }
      const freePort = () =>
        new Promise<number>((resolve) => {
          const srv = createServer().listen(0, "127.0.0.1", () => {
            const { port } = srv.address() as { port: number };
            srv.close(() => resolve(port));
          });
        });
      const launch = async () => {
        const debugPort = await freePort();
        const proc = await launchElectron(
          {
            RUNE_USER_DATA_DIR: setupProfile,
            RUNE_OFFSCREEN: "1",
            RUNE_SKIP_ONBOARDING: undefined,
            RUNE_BROWSER_DIRS: fixture.dirs,
            RUNE_FIREFOX_DIRS: "",
            RUNE_EXTENSION_UPDATES: "0",
            RUNE_DOWNLOADS_DIR: downloadsDir,
            RUNE_SEARCH_SUGGESTIONS_LOCAL_ONLY: "1",
            // Nothing goes to ntfy.sh (the default service): only servers on this computer.
            RUNE_PUSH_LOCAL_ONLY: "1",
          },
          [
            "--ozone-platform=headless",
            "--ozone-override-screen-size=1920,1080",
            "--password-store=basic",
            `--remote-debugging-port=${debugPort}`,
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
          ],
        );
        const win = await Page.connect(debugPort, 30_000 * TIMEOUT_SCALE);
        await win.send("Runtime.enable");
        await win.send("Page.enable");
        win.acceptDialogs();
        await win.send("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await win.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        return { proc, win, debugPort };
      };
      const stop = async (instance: Awaited<ReturnType<typeof launch>>) => {
        instance.win.close();
        instance.proc.kill();
        await instance.proc.exited;
      };
      const mainPage = page;
      let instance = await launch();
      page = instance.win;
      const at = (step: string) =>
        page!.waitFor(`document.querySelector("[data-onboarding]")?.dataset.onboarding === "${step}"`, {
          label: `setup: ${step}`,
          timeoutMs: 20_000,
        });
      /** The step in light and dark (the system's, which the theme follows). */
      const shots = async (name: string) => {
        await page!.eval(`new Promise((r) => setTimeout(r, 350))`); // the step's entrance
        await shot(`onboarding-${name}-light.png`);
        await page!.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
        await page!.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        await shot(`onboarding-${name}-dark.png`);
        await page!.send("Emulation.setEmulatedMedia", { features: [] });
      };
      const settingsNow = () =>
        apiCall<{
          onboarding: string;
          browser: {
            fonts: { size: number };
            push: { service: string; server: string };
            background: { keepRunning: boolean };
          };
        }>("/api/settings");
      try {
        // 1. Bring your stuff: the fixture browser's profile, with all it has checked.
        await at("import");
        await page!.waitFor(`!!document.querySelector('[data-onboarding-profile="Work"]')`, {
          label: "the fixture browser's profile",
          timeoutMs: 20_000,
        });
        const offered = await page!.eval<string[]>(
          `[...document.querySelectorAll("[data-onboarding-import]")].filter((l) => l.querySelector("input:checked")).map((l) => l.dataset.onboardingImport)`,
        );
        if (offered.join() !== "bookmarks,settings,extensions") throw new Error(`offered: ${offered.join()}`);
        // The app behind can't be reached.
        if (!(await page!.eval<boolean>(`document.querySelector("[data-app-root]").hasAttribute("inert")`)))
          throw new Error("the app behind the setup isn't inert");
        await shots("import");
        await click("[data-onboarding-next]");
        await page!
          .waitFor(
            `[...document.querySelectorAll("[data-onboarding-import]")].every((l) => l.dataset.state === "done")`,
            { label: "everything imported", timeoutMs: 60_000 },
          )
          .catch(async (err) => {
            const states = await page!.eval<string>(
              `[...document.querySelectorAll("[data-onboarding-import]")].map((l) => l.dataset.onboardingImport + ": " + l.dataset.state + " " + l.innerText).join("; ")`,
            );
            throw new Error(`${err.message}: ${states}`);
          });
        await shot("onboarding-import-done-light.png");
        const tree = JSON.stringify(await apiCall<unknown>("/api/bookmarks"));
        if (!tree.includes("Chrome docs") || !tree.includes("Reading list")) throw new Error("bookmarks not imported");
        const extensions = await page!.eval<{ name: string }[]>(
          `window.rune.extensions.list().then((r) => r.extensions.map((e) => ({ name: e.name })))`,
        );
        if (!extensions.some((e) => e.name === fixture.name)) throw new Error("the extension wasn't imported");
        await page!.waitFor(`document.querySelector("[data-onboarding-next]")?.textContent.includes("Continue")`, {
          label: "Continue after the import",
        });
        await click("[data-onboarding-next]");

        // 2. Layout: horizontal tabs, at once, without a reload.
        await at("layout");
        await page!.eval(`window.__setupNoReload = true`);
        await click('[data-onboarding-layout="horizontal"]');
        await page!.waitFor(`document.querySelector("[data-app-root]")?.dataset.tabLayout === "horizontal"`, {
          label: "horizontal tabs behind the setup",
        });
        await shots("layout");
        // Enter (off any button) is the step's main button.
        await page!.eval(`document.querySelector("[data-onboarding] h1").focus(), true`);
        await page!.eval(
          `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })), true`,
        );

        // 3. Default browser: runs from source can't be one; skipped.
        await at("default");
        await page!.waitFor(
          `document.querySelector("[data-onboarding-default]")?.dataset.onboardingDefault === "unsupported"`,
          { label: "default browser status" },
        );
        await shots("default");
        await click("[data-onboarding-skip]");

        // 4. Notifications from closed tabs: the setting as it is (ntfy.sh), your own server checked as it's typed,
        // then off; saved through the renderer like Settings does (the main process runs the connection).
        await at("push");
        await page!.waitFor(
          `document.querySelector('[data-onboarding-push="ntfy"]')?.getAttribute("aria-checked") === "true"`,
          { label: "ntfy.sh, the default, chosen" },
        );
        await shots("push");
        // Running in the background so they arrive (not offered on macOS, which keeps apps running anyway): checked
        // by default, saved like the push choice.
        const background = "[data-onboarding-background] input";
        if (process.platform !== "darwin") {
          if (!(await page!.eval<boolean>(`document.querySelector(${JSON.stringify(background)})?.checked === true`)))
            throw new Error("keeping Rune running in the background isn't offered, checked");
          await click(background);
          await waitForValue(async () =>
            (await settingsNow()).browser.background.keepRunning === false ? true : undefined,
          );
          await click(background);
          await waitForValue(async () =>
            (await settingsNow()).browser.background.keepRunning === true ? true : undefined,
          );
        }
        await click('[data-onboarding-push="custom"]');
        await page!.waitFor(`!!document.querySelector("[data-onboarding-push-server]")`, { label: "server field" });
        // Plain http only for this computer.
        await type("[data-onboarding-push-server]", "http://ntfy.example.com");
        await page!.waitFor(
          `document.querySelector("[data-onboarding-push-server]").getAttribute("aria-invalid") === "true"`,
          { label: "a plain http server refused" },
        );
        await page!.eval(`new Promise((r) => setTimeout(r, 300))`); // the cards' transitions
        await shot("onboarding-push-custom-light.png");
        await type("[data-onboarding-push-server]", "http://127.0.0.1:9/");
        await page!.waitFor(
          `document.querySelector("[data-onboarding-push-server]").dataset.pushServerValid !== undefined`,
          { label: "a server on this computer accepted" },
        );
        await waitForValue(async () => {
          const p = (await settingsNow()).browser.push;
          return p.service === "custom" && p.server === "http://127.0.0.1:9/" ? true : undefined;
        });
        await click('[data-onboarding-push="off"]');
        if (await page!.eval<boolean>(`!!document.querySelector("[data-onboarding-push-server]")`))
          throw new Error("the server field stayed for off");
        if (await page!.eval<boolean>(`!!document.querySelector("[data-onboarding-background]")`))
          throw new Error("the background choice stayed for off");
        await waitForValue(async () => ((await settingsNow()).browser.push.service === "off" ? true : undefined));
        await click("[data-onboarding-next]");

        // 5. Agent: skipped, "just a browser", which finishes it.
        await at("agent");
        await page!.waitFor(`document.querySelectorAll("[data-onboarding-agent]").length === 3`, {
          label: "the agents",
        });
        await shots("agent");
        // At a small window size it still fits (no rail, the footer on screen).
        await page!.send("Emulation.setDeviceMetricsOverride", {
          width: 560,
          height: 520,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page!.waitFor(`innerWidth === 560`, { label: "small window" });
        const fits = await page!.eval<boolean>(`(() => {
          const f = document.querySelector("[data-onboarding-next]").getBoundingClientRect();
          return f.bottom <= innerHeight && f.right <= innerWidth && getComputedStyle(document.querySelector('[data-onboarding] nav')).display === "none";
        })()`);
        await shot("onboarding-agent-small.png");
        await page!.send("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });
        if (!fits) throw new Error("the setup doesn't fit a small window");
        const skipText = await page!.eval<string>(`document.querySelector("[data-onboarding-skip]").textContent`);
        if (!skipText.includes("just a browser")) throw new Error(`the agent step's skip says "${skipText}"`);
        await click("[data-onboarding-skip]");
        await page!.waitFor(`!document.querySelector("[data-onboarding]")`, { label: "setup done" });
        if (!(await page!.eval<boolean>(`window.__setupNoReload === true`))) throw new Error("the window reloaded");
        if (await page!.eval<boolean>(`document.querySelector("[data-app-root]").hasAttribute("inert")`))
          throw new Error("the app stayed inert");
        const saved = await waitForValue(async () => {
          const s = await settingsNow();
          return s.onboarding === "completed" ? s : undefined;
        });
        if (saved.browser.fonts.size !== 18)
          throw new Error(`settings not imported (font size ${saved.browser.fonts.size})`);

        // It doesn't come back on the next start.
        await stop(instance);
        instance = await launch();
        page = instance.win;
        await page!.waitFor(`document.querySelector("[data-app-root]")?.dataset.tabLayout === "horizontal"`, {
          label: "the app after a restart",
          timeoutMs: 30_000,
        });
        await page!.waitFor(`!!document.querySelector("[data-tab-strip]")`, { label: "the tab bar" });
        await page!.eval(`new Promise((r) => setTimeout(r, 1000))`);
        if (await page!.eval<boolean>(`!!document.querySelector("[data-onboarding]")`))
          throw new Error("the setup came back after a restart");

        // "Run setup again" (Settings → About) brings it back; "Skip setup" ends it.
        await openSettingsAt("about");
        await click("[data-run-setup]");
        await at("import");
        // Never in a private window, even while it's pending.
        const privateId = await page!.eval<string>(`window.rune.window.open({ private: true })`);
        const privateTarget = await waitForValue(async () => {
          const list = (await (await fetch(`http://127.0.0.1:${instance.debugPort}/json`)).json()) as {
            type: string;
            url: string;
          }[];
          return list.find((t) => t.type === "page" && t.url.includes(`window=${privateId}`));
        }, 20_000);
        const privateWin = await Page.connect(instance.debugPort, 10_000, (t) => t.url === privateTarget.url);
        try {
          await privateWin.waitFor(
            `!!document.querySelector("[data-app-root]") && document.querySelectorAll("nav li[data-app-id], [data-tab-strip] [data-app-id]").length > 0`,
            {
              label: "the private window",
              timeoutMs: 20_000,
            },
          );
          await privateWin.eval(`new Promise((r) => setTimeout(r, 800))`);
          if (await privateWin.eval<boolean>(`!!document.querySelector("[data-onboarding]")`))
            throw new Error("a private window shows the setup");
          await privateWin.eval("setTimeout(() => window.rune.window.close(), 50), true");
        } finally {
          privateWin.close();
        }
        await click("[data-onboarding-skip-all]");
        await page!.waitFor(`!document.querySelector("[data-onboarding]")`, { label: "setup skipped" });
        await waitForValue(async () => ((await settingsNow()).onboarding === "skipped" ? true : undefined));
        // Escape skips it too.
        await click("[data-run-setup]");
        await at("import");
        await page!.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
        await page!.waitFor(`!document.querySelector("[data-onboarding]")`, { label: "setup skipped with Escape" });
        await waitForValue(async () => ((await settingsNow()).onboarding === "skipped" ? true : undefined));
        return "imported bookmarks, settings and an extension; horizontal tabs without a reload; default browser skipped; push: background choice saved, own server checked, then off; agent skipped; not after a restart nor in a private window; run again, skipped (button, Escape)";
      } finally {
        page = mainPage;
        await stop(instance).catch(() => {});
        try {
          rmSync(setupProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        } catch {
          // Windows may hold a file a moment longer.
        }
      }
    },
  );

  await check(
    "background: closing the last window keeps it running (push still delivered), opening again brings back its tabs; at login without a window; off: quits",
    async () => {
      // Its own profile and instance: push through a stand-in for ntfy, notifications allowed for the test site.
      const bgProfile = mkdtempSync(join(tempDir, "rune-e2e-background-"));
      const autostartDir = mkdtempSync(join(tempDir, "rune-e2e-autostart-"));
      // A stand-in for ntfy: publishing, and one JSON stream for the topics.
      const streams = new Set<{ topics: string[]; send: (line: string) => void }>();
      const encoder = new TextEncoder();
      let published = 0;
      const ntfy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(req) {
          const url = new URL(req.url);
          const parts = url.pathname.split("/").filter(Boolean);
          const time = () => Math.floor(Date.now() / 1000);
          if (req.method === "GET" && parts.length === 2 && parts[1] === "json") {
            const topics = parts[0]!.split(",");
            let entry: { topics: string[]; send: (line: string) => void } | undefined;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                entry = { topics, send: (line) => controller.enqueue(encoder.encode(`${line}\n`)) };
                entry.send(JSON.stringify({ id: "open", time: time(), event: "open", topic: topics.join(",") }));
                streams.add(entry);
              },
              cancel() {
                if (entry) streams.delete(entry);
              },
            });
            req.signal.addEventListener("abort", () => entry && streams.delete(entry));
            return new Response(body, { headers: { "Content-Type": "application/x-ndjson" } });
          }
          if (req.method === "POST" && parts.length === 1) {
            const topic = parts[0]!;
            const m = {
              id: `bg${++published}`,
              time: time(),
              event: "message",
              topic,
              message: Buffer.from(await req.arrayBuffer()).toString("base64"),
              encoding: "base64",
            };
            for (const s of streams) if (s.topics.includes(topic)) s.send(JSON.stringify(m));
            return Response.json(m);
          }
          return new Response("Not found", { status: 404 });
        },
      });
      const ntfyUrl = `http://127.0.0.1:${ntfy.port}`;
      // The site: a page that subscribes, and a worker that reports each push and shows a notification.
      const reports: string[] = [];
      const pushSite = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/report") {
            reports.push(url.searchParams.get("what") ?? "");
            return new Response("ok");
          }
          if (url.pathname === "/sw.js")
            return new Response(
              `self.addEventListener("install", () => self.skipWaiting());
               self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
               self.addEventListener("push", (e) => {
                 const d = e.data.json();
                 e.waitUntil(fetch("/report?what=" + encodeURIComponent("push " + d.title))
                   .then(() => self.registration.showNotification(d.title, { body: d.body, tag: d.tag })));
               });`,
              { headers: { "Content-Type": "text/javascript" } },
            );
          return new Response(
            `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Background push</title><h1>Push</h1>
             <script>
               window.ready = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);
               window.subscribe = (key) => ready.then((r) => r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })).then((s) => JSON.parse(JSON.stringify(s)));
             </script>`,
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        },
      });
      const siteHost = "bgpush.localhost";
      const origin = `http://${siteHost}:${pushSite.port}`;
      mkdirSync(join(bgProfile, "data"), { recursive: true });
      {
        const { Database } = await import("bun:sqlite");
        const db = new Database(join(bgProfile, "data", "rune.sqlite"));
        db.run("CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)");
        // Vertical tabs, like the main profile's (the checks find tabs in the sidebar).
        const seeded = {
          tabs: { layout: "vertical" },
          browser: {
            push: { service: "custom", server: ntfyUrl },
            sites: { [siteHost]: { notifications: "allow" } },
          },
        };
        db.run("INSERT INTO settings (id, value) VALUES (1, ?)", [JSON.stringify(seeded)]);
        db.close();
      }
      const webpush = await import("web-push");
      const vapid = webpush.generateVAPIDKeys();
      const send = async (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: object) => {
        const request = webpush.generateRequestDetails(sub, JSON.stringify(payload), {
          vapidDetails: {
            subject: "mailto:push@example.com",
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
          TTL: 60,
        });
        const res = await fetch(request.endpoint, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          body: Uint8Array.from(request.body as Buffer),
        });
        if (!res.ok) throw new Error(`the push server answered ${res.status}`);
      };

      const freePort = () =>
        new Promise<number>((resolve) => {
          const srv = createServer().listen(0, "127.0.0.1", () => {
            const { port } = srv.address() as { port: number };
            srv.close(() => resolve(port));
          });
        });
      const env = {
        RUNE_USER_DATA_DIR: bgProfile,
        RUNE_OFFSCREEN: "1",
        RUNE_SKIP_ONBOARDING: "1",
        RUNE_BROWSER_DIRS: fixture.dirs,
        RUNE_EXTENSION_UPDATES: "0",
        RUNE_DOWNLOADS_DIR: downloadsDir,
        RUNE_SEARCH_SUGGESTIONS_LOCAL_ONLY: "1",
        RUNE_PUSH_LOCAL_ONLY: "1",
        // "Open at login" writes its autostart file here, never to the user's autostart folder.
        RUNE_AUTOSTART_DIR: autostartDir,
      };
      const electronArgs = (debugPort: number) => [
        "--ozone-platform=headless",
        "--ozone-override-screen-size=1920,1080",
        "--password-store=basic",
        `--remote-debugging-port=${debugPort}`,
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ];
      const targets = async (debugPort: number) =>
        (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as { type: string; url: string }[];
      const appWindows = async (debugPort: number) =>
        (await targets(debugPort)).filter((t) => t.type === "page" && t.url.startsWith("app://"));
      /** Rune Browser's window, once there is one. */
      const connect = async (debugPort: number) => {
        await waitForValue(async () => ((await appWindows(debugPort)).length ? true : undefined), 30_000);
        const win = await Page.connect(debugPort, 30_000 * TIMEOUT_SCALE);
        await win.send("Runtime.enable");
        await win.send("Page.enable");
        win.acceptDialogs();
        await win.send("Emulation.setDeviceMetricsOverride", {
          width: 1200,
          height: 800,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await win.send("Emulation.setFocusEmulationEnabled", { enabled: true });
        await win
          .waitFor(`!!document.querySelector("[data-sidebar-footer] [data-more-menu]")`, {
            label: "the window",
            timeoutMs: 30_000,
          })
          .catch(async (err) => {
            const text = await win.eval<string>(`location.href + " " + document.body.innerText.slice(0, 300)`);
            throw new Error(`${err.message} (${text})`);
          });
        return win;
      };
      const launch = async (extra: string[] = []) => {
        const debugPort = await freePort();
        const proc = await launchElectron(env, [...electronArgs(debugPort), ...extra]);
        return { proc, debugPort };
      };
      /** Launching it again: the running one opens (this one hands over and quits). */
      const launchAgain = async () => {
        const again = await launch();
        const code = await Promise.race([again.proc.exited, Bun.sleep(30_000 * TIMEOUT_SCALE).then(() => "timeout")]);
        if (code !== 0) {
          again.proc.kill();
          throw new Error(`the second launch didn't hand over (${code})`);
        }
      };
      const running = (proc: { exitCode: number | null }) => proc.exitCode === null;
      /** The process exits within a while; false if it's still running. */
      const exits = (proc: { exited: Promise<number> }, ms: number) =>
        Promise.race([proc.exited.then(() => true), Bun.sleep(ms * TIMEOUT_SCALE).then(() => false)]);
      const closeWindow = async () => {
        await page!.eval("setTimeout(() => window.rune.window.close(), 50), true").catch(() => {});
        page!.close();
      };
      const keepRunningToggle = `[data-search-label="Keep running in the background when Rune Browser is closed"] [role="switch"]`;
      const loginToggle = `[data-search-label="Open at login"] [role="switch"]`;
      type Saved = { browser: { background: { keepRunning: boolean; openAtLogin: boolean } } };
      const savedBackground = async () => (await apiCall<Saved>("/api/settings")).browser.background;

      const mainPage = page;
      let instance = await launch();
      try {
        page = await connect(instance.debugPort);

        // A site subscribes (notifications allowed in its settings: no prompt).
        const { id: tabId } = await apiCall<{ id: string }>("/api/apps", {
          method: "POST",
          body: { url: `${origin}/` },
        });
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabId}"]')`, {
          label: "tab in the sidebar",
        });
        await click(`nav li[data-app-id="${tabId}"]`);
        const tab = `[data-web-tab="${tabId}"]`;
        await waitForValue(
          async () => ((await inView<string>(tab, "typeof window.subscribe")) === "function" ? true : undefined),
          20_000,
        );
        const sub = await waitForValue(
          () =>
            inView<{ endpoint: string; keys: { p256dh: string; auth: string } }>(
              tab,
              `subscribe(${JSON.stringify(vapid.publicKey)})`,
            ),
          20_000,
        );
        if (!sub.endpoint.startsWith(ntfyUrl)) throw new Error(`unexpected endpoint ${sub.endpoint}`);
        await waitForValue(async () => (streams.size ? true : undefined), 20_000);

        // Settings → General → System: on by default (push is on; macOS has only "Open at login"), which writes the
        // autostart file on Linux (elsewhere a run from the repo never becomes a login item).
        const isMac = process.platform === "darwin";
        await openSettingsAt("browser-system");
        await page!.waitFor(`!!document.querySelector(${JSON.stringify(loginToggle)})`, { label: "System" });
        if (
          !isMac &&
          (await page!.eval<string>(`document.querySelector(${JSON.stringify(keepRunningToggle)})?.ariaChecked`)) !==
            "true"
        )
          throw new Error("keep running isn't on by default");
        await click(loginToggle);
        await waitForValue(async () => ((await savedBackground()).openAtLogin ? true : undefined));
        const autostart = join(autostartDir, "rune-browser.desktop");
        if (process.platform === "linux") {
          await waitForValue(async () => (existsSync(autostart) ? true : undefined));
          const entry = readFileSync(autostart, "utf8");
          if (!/^Exec=.* --background$/m.test(entry) || !entry.includes("X-Rune-Autostart=true"))
            throw new Error(`the autostart file: ${entry}`);
        }
        await page!.eval(`document.querySelector('[data-section="browser-system"]').scrollIntoView(), true`);
        await shot("settings-system.png");
        await click(loginToggle);
        await waitForValue(async () => ((await savedBackground()).openAtLogin ? undefined : true));
        await waitForValue(async () => (!existsSync(autostart) ? true : undefined));
        await click(`nav li[data-app-id="${tabId}"]`);

        // Closing the last window: it keeps running, its tabs' pages are gone, a push still arrives.
        await closeWindow();
        await waitForValue(
          async () => ((await appWindows(instance.debugPort)).length === 0 ? true : undefined),
          20_000,
        );
        await Bun.sleep(2000);
        if (!running(instance.proc)) throw new Error(`it quit (exit code ${instance.proc.exitCode})`);
        const left = (await targets(instance.debugPort)).filter(
          (t) => t.type === "webview" || (t.type === "page" && /^(https?|app):/.test(t.url)),
        );
        if (left.length) throw new Error(`pages left without a window: ${left.map((t) => t.url).join(", ")}`);
        await send(sub, { title: "While closed", body: "Still delivered", tag: "bg" });
        await waitForValue(async () => (reports.includes("push While closed") ? true : undefined), 30_000);

        // Opening it again (launching it, as from the taskbar or a link): its window with its tabs.
        await launchAgain();
        page = await connect(instance.debugPort);
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabId}"]')`, {
          label: "the tab back in the window",
          timeoutMs: 20_000,
        });
        const shown = await page!.eval<{ title: string }[]>("window.rune.web.testNotifications()");
        if (!shown.some((n) => n.title === "While closed")) throw new Error("the notification isn't there");

        // Quitting for real (Ctrl+Q, the tray's Quit): it exits even so.
        await page!.eval("setTimeout(() => window.rune.window.quit(), 50), true");
        page!.close();
        if (!(await exits(instance.proc, 20_000))) throw new Error("quitting didn't quit");
        await waitForValue(async () => (streams.size === 0 ? true : undefined), 10_000);

        // Started at login (in the background): no window, the push connection up; opening it brings the tabs.
        instance = await launch(["--background"]);
        await waitForValue(async () => (streams.size > 0 ? true : undefined), 30_000).catch(() => {
          throw new Error("no push connection in the background");
        });
        await Bun.sleep(1500);
        if ((await appWindows(instance.debugPort)).length) throw new Error("a window opened at login");
        if (!running(instance.proc)) throw new Error("it quit at login");
        await send(sub, { title: "After login", body: "", tag: "login" });
        await waitForValue(async () => (reports.includes("push After login") ? true : undefined), 30_000);
        await launchAgain();
        page = await connect(instance.debugPort);
        await page!.waitFor(`!!document.querySelector('nav li[data-app-id="${tabId}"]')`, {
          label: "the tab in the window opened after login",
          timeoutMs: 20_000,
        });

        // Turned off: closing the last window quits, as before (macOS keeps running anyway, like other Mac apps).
        if (isMac)
          return "kept running without windows or tab pages, push delivered, reopened with its tab; quit; at login: no window, push delivered, opened";
        await openSettingsAt("browser-system");
        await page!.waitFor(`!!document.querySelector(${JSON.stringify(keepRunningToggle)})`, { label: "System" });
        await click(keepRunningToggle);
        await waitForValue(async () => ((await savedBackground()).keepRunning === false ? true : undefined));
        await closeWindow();
        if (!(await exits(instance.proc, 20_000))) throw new Error("closing the last window didn't quit with it off");
        return "kept running without windows or tab pages, push delivered, reopened with its tab; quit; at login: no window, push delivered, opened; off: quits; autostart file written and removed";
      } finally {
        page = mainPage;
        if (running(instance.proc)) {
          instance.proc.kill();
          await instance.proc.exited;
        }
        ntfy.stop(true);
        pushSite.stop(true);
        try {
          rmSync(bgProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
          rmSync(autostartDir, { recursive: true, force: true });
        } catch {
          // Windows may hold a file a moment longer.
        }
      }
    },
  );

  await check("no uncaught errors in the renderer", async () => {
    // Expected noise from Electron itself isn't an app bug.
    const real = pageErrors.filter((e) => !/Electron Security Warning/.test(e));
    if (real.length) throw new Error(real.slice(0, 5).join("\n"));
  });
} finally {
  page?.close();
  site.stop(true);
  insecureSite.stop(true);
  electron.kill();
  await electron.exited;
  // Windows may still hold a file of the profile for a moment after Electron exits (EBUSY).
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (err) {
    console.warn(`Couldn't remove ${profile}:`, err);
  }
  rmSync(browserDir, { recursive: true, force: true });
  rmSync(downloadsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed. Screenshots in ${outDir}/`);
if (skippedShots.length) console.log(`(window wasn't painting, skipped screenshots: ${skippedShots.join(", ")})`);

// The checks build on each other (one slow step fails the ones after it), so a
// failed run is run again as a whole, on a fresh profile. What passes then was flaky.
const retriesIndex = args.indexOf("--retries");
const retries = retriesIndex === -1 ? 0 : Number(args[retriesIndex + 1]) || 0;
if (failed.length && retries > 0) {
  console.log(
    `\nRunning the e2e checks again (${failed.length} failed; ${retries} ${retries === 1 ? "try" : "tries"} left)…\n`,
  );
  const rest = args.filter((_, i) => i !== retriesIndex && i !== retriesIndex + 1);
  const again = Bun.spawn([process.execPath, import.meta.path, ...rest, "--retries", String(retries - 1)], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  const code = await again.exited;
  if (code === 0)
    reportFlaky(
      "e2e checks",
      failed.map((r) => `${r.name} — ${r.detail}`.slice(0, 300)),
    );
  process.exit(code);
}
process.exit(failed.length ? 1 : 0);
