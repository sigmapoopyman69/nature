import fs from "node:fs";
import path from "node:path";

const root = path.resolve("public/quantm");
const htmlPath = path.join(root, "index.html");
const appPath = path.join(root, "js/app.js");
const bridgeSource = path.resolve("quantm-web/web-native.js");

fs.copyFileSync(bridgeSource, path.join(root, "js/web-native.js"));

let html = fs.readFileSync(htmlPath, "utf8");
html = html.replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>\s*/i, "");
html = html.replace(/<head>/i, '<head>\n  <meta name="viewport" content="width=device-width, initial-scale=1">');
html = html.replace(/^\s*<script src="js\/persist\.js"><\/script>\s*$/m, "");
html = html.replace(/^\s*<script src="js\/local-themes\.js"><\/script>\s*$/m, "");
// Show browser-side startup failures inside the iframe instead of leaving a black screen.
const diagnostics = `
<script>
(() => {
  const show = (label, detail) => {
    const render = () => {
      const app = document.getElementById("app");
      if (!app) return;
      app.innerHTML = "";
      const panel = document.createElement("div");
      panel.style.cssText = "min-height:100vh;display:grid;place-content:center;padding:32px;background:#101014;color:#f2f2f7;font:14px system-ui;white-space:pre-wrap;overflow-wrap:anywhere";
      const title = document.createElement("h2");
      title.textContent = "Quantm couldn't start";
      const message = document.createElement("p");
      message.textContent = label + ": " + String(detail || "Unknown startup error").slice(0, 1200);
      const hint = document.createElement("p");
      hint.textContent = "Reload Autumn and try Music again. If this keeps happening, share this message.";
      panel.append(title, message, hint);
      app.append(panel);
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render, { once: true });
    else render();
  };
  window.addEventListener("error", event => show("Script error", [event.message || "Resource failed to load", event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : ""].filter(Boolean).join("\\n")));
  window.addEventListener("unhandledrejection", event => show("Startup error", event.reason?.stack || event.reason?.message || event.reason));
})();
</script>`;
if (!html.includes("Quantm couldn't start")) html = html.replace('<div id="app"></div>', '<div id="app"></div>\\n' + diagnostics);

if (!html.includes('src="js/web-native.js"')) {
  html = html.replace(
    '<script type="module" src="js/app.js"></script>',
    '<script src="js/web-native.js"></script>\n  <script type="module" src="js/app.js"></script>'
  );
}
fs.writeFileSync(htmlPath, html);

let app = fs.readFileSync(appPath, "utf8");
// Guest-only build: remove account/profile actions from the user menu.
const menuStart = app.indexOf("  const meAvatar = h('button.me-btn'");
const menuEnd = app.indexOf("\n\n  const topbar", menuStart);
if (menuStart !== -1 && menuEnd !== -1) {
  app = app.slice(0, menuStart) + `  const meAvatar = h('button.me-btn', { title: 'Guest mode', onclick: (e) => menu([
    { label: 'Guest mode', icon: 'user' },
    'separator',
    { label: 'Theme & colors', icon: 'palette', onclick: () => go('#/settings/theme') },
    { label: 'Settings', icon: 'settings', onclick: () => go('#/settings') }
  ], e) }, avatar(store.me, 32));` + app.slice(menuEnd);
}
app = app.replace("A desktop app for SoundCloud.", "Quantm player adapted for the Autumn browser workspace.");
app = app.replace("button('Sign in with SoundCloud', async () => {", "button('Open SoundCloud', async () => {");
fs.writeFileSync(appPath, app);


// Guest playlist mode: keep Quantm's on-device playlists available, and route
// the SoundCloud "Playlists" library tab to that local collection.
const uiPath = path.join(root, "js/ui.js");
let ui = fs.readFileSync(uiPath, "utf8");
const guestPlaylistPatch = [
  ["export async function addToPlaylistDialog(track) {\n  if (!track) return;\n  const external = isExternal(track);", "export async function addToPlaylistDialog(track) {\n  if (!track) return;\n  const external = isExternal(track);\n  const guestOnly = !!(window.native && window.native.guestOnly === true);"],
  ["    external ? null : h('h3', 'SoundCloud playlists'),", "    external || guestOnly ? null : h('h3', 'SoundCloud playlists'),"],
  ["    external ? null : filter,", "    external || guestOnly ? null : filter,"],
  ["    external ? null : listEl,", "    external || guestOnly ? null : listEl,"],
  ["    external ? null : h('div.atp-create',", "    external || guestOnly ? null : h('div.atp-create',"],
  ["  if (external) return;", "  if (external || guestOnly) return;"]
];
for (const [from,to] of guestPlaylistPatch) {
  if (!ui.includes(from)) throw new Error("Missing expected Quantm guest playlist UI fragment: "+from);
  ui = ui.replace(from,to);
}
fs.writeFileSync(uiPath, ui);


const libraryPath = path.join(root, "js/views/library.js");
let library = fs.readFileSync(libraryPath, "utf8");
const libraryRoute = "  if (active === 'quantm') return quantmTab(content);";
if (!library.includes(libraryRoute)) throw new Error("Guest playlist library insertion point not found");
library = library.replace(libraryRoute, "  if (active === 'quantm' || (active === 'playlists' && window.native?.guestOnly)) return quantmTab(content);");
fs.writeFileSync(libraryPath, library);
 
// Add guest-friendly import of public playlists from a SoundCloud profile.
const localPlaylistPath = path.join(root, "js/views/local-playlist.js");
let localPlaylist = fs.readFileSync(localPlaylistPath, "utf8");
const localPlaylistMarker = "export function quantmTab(content) {";
const publicImportFunction = String.raw`
async function importSoundCloudProfile() {
  const entered = await promptDialog('Import public SoundCloud playlists', { label: 'SoundCloud username or profile URL', confirmLabel: 'Find playlists' });
  if (!entered) return;
  const value = entered.trim().replace(/^@/, '');
  if (!value || value.length > 300) return toast('Enter a valid SoundCloud username or profile URL', 'error');
  let profileUrl;
  try {
    profileUrl = /^https?:\\/\\//i.test(value) ? new URL(value) : new URL('https://soundcloud.com/' + encodeURIComponent(value));
    if (profileUrl.protocol !== 'https:' || !(profileUrl.hostname === 'soundcloud.com' || profileUrl.hostname.endsWith('.soundcloud.com'))) throw new Error('Use a SoundCloud profile URL or username.');
  } catch (error) { return toast(error.message || 'Invalid SoundCloud profile', 'error'); }
  try {
    const user = await api.resolve(profileUrl.href);
    if (!user || user.kind !== 'user' || !Number.isSafeInteger(user.id)) throw new Error('Could not find that public SoundCloud profile.');
    const pager = api.userPlaylists(user.id);
    const playlists = [];
    for (let page = 0; !pager.done && page < 20; page++) playlists.push(...await pager.next());
    const unique = playlists.filter((item, index, all) => item && Number.isSafeInteger(item.id) && all.findIndex(other => other && other.id === item.id) === index && item.sharing !== 'private');
    if (!unique.length) return toast('No public playlists found on that profile.');
    const limit = unique.slice(0, 30);
    let imported = 0;
    let failed = 0;
    for (const item of limit) {
      try {
        const full = await api.playlist(item.id);
        if (!full || !Array.isArray(full.tracks) || !full.tracks.length) continue;
        local.create(full.title || item.title || 'SoundCloud playlist', full.tracks);
        imported++;
      } catch { failed++; }
    }
    if (imported) toast('Imported ' + imported + ' public playlist' + (imported === 1 ? '' : 's') + ' from ' + (user.username || 'SoundCloud'));
    else toast(failed ? 'Could not import those playlists. Try again later.' : 'No playable tracks found in those public playlists.', 'error');
    if (unique.length > 30) toast('Imported up to 30 playlists at a time.');
  } catch (error) { toast(error.message || 'Could not import SoundCloud playlists', 'error'); }
}
`;
if (!localPlaylist.includes(localPlaylistMarker)) throw new Error("Public playlist import insertion point missing in Quantm local playlist view");
localPlaylist = localPlaylist.replace(localPlaylistMarker, publicImportFunction + "\\n" + localPlaylistMarker);
const importButton = "button('Import from Spotify', openSpotifyImport, 'btn-outline', 'download'), button('Import', () => input.click(), 'btn-outline')";
const importButtonReplacement = "button('Import from SoundCloud', importSoundCloudProfile, 'btn-outline', 'users'), button('Import from Spotify', openSpotifyImport, 'btn-outline', 'download'), button('Import', () => input.click(), 'btn-outline')";
if (!localPlaylist.includes(importButton)) throw new Error("Public playlist import button insertion point missing in Quantm local playlist view");
localPlaylist = localPlaylist.replace(importButton, importButtonReplacement);
fs.writeFileSync(localPlaylistPath, localPlaylist);


// Bust stale browser/module caches after updating the generated Quantm UI.
const uiVersion = "036cba2";
fs.copyFileSync(path.join(root, "js/ui.js"), path.join(root, "js/ui-" + uiVersion + ".js"));
for (const dir of [path.join(root, "js"), path.join(root, "js/views"), path.join(root, "js/packs")]) {
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".js") || name === "ui.js" || name === "ui-" + uiVersion + ".js") continue;
    const file = path.join(dir, name);
    let source = fs.readFileSync(file, "utf8");
    source = source.replaceAll("'./ui.js'", "'./ui-" + uiVersion + ".js'")
                   .replaceAll('"./ui.js"', '"./ui-' + uiVersion + '.js"')
                   .replaceAll("'../ui.js'", "'../ui-" + uiVersion + ".js'")
                   .replaceAll('"../ui.js"', '"../ui-' + uiVersion + '.js"');
    fs.writeFileSync(file, source);
  }
}
html = fs.readFileSync(htmlPath, "utf8").replace('src="js/app.js"', 'src="js/app.js?v=' + uiVersion + '"');
fs.writeFileSync(htmlPath, html);

// HLS.js resolves playlist segments independently of the initial stream URL.
// Wrap its loader so every manifest, key and media-segment request also uses Autumn.
const playerPath = path.join(root, "js/player.js");
let player = fs.readFileSync(playerPath, "utf8");
const hlsMarker = "      const hls = new window.Hls(options);";
const hlsPatch = `      if (window.native?.proxyUrl && window.Hls.DefaultConfig.loader && !window.Hls.__autumnLoaderInstalled) {
        const BaseLoader = window.Hls.DefaultConfig.loader;
        class AutumnRoutedLoader extends BaseLoader {
          load(context, config, callbacks) {
            window.native.proxyUrl(context.url).then(routedUrl => {
              context.url = routedUrl;
              super.load(context, config, callbacks);
            }).catch(error => {
              callbacks.onError({ code: 0, text: error?.message || "Autumn proxy failed" }, context, null);
            });
          }
        }
        window.Hls.DefaultConfig.loader = AutumnRoutedLoader;
        window.Hls.__autumnLoaderInstalled = true;
      }
      const hls = new window.Hls(options);`;
if (!player.includes(hlsMarker)) throw new Error("HLS loader insertion point not found in Quantm player.js");
player = player.replace(hlsMarker, hlsPatch);
fs.writeFileSync(playerPath, player);

const notice = [
  "# Quantm browser port",
  "",
  "This directory is generated from https://github.com/quantm-app/Quantm.",
  "",
  "- Upstream revision: 33e5ee8259f1399c585d267f2a5038f02e96bfa4",
  "- License: GNU GPL v3.0; see LICENSE.",
  "- Browser adaptation: js/web-native.js replaces Electron's window.native bridge.",
  "- Desktop-only OS integrations are unavailable in the browser version.",
  "- The SoundCloud session token is stored in this tab's sessionStorage and is not sent to Autumn's backend.",
  "",
  "The original upstream README is retained as UPSTREAM-README.md.",
  ""
].join("\n");
fs.writeFileSync(path.join(root, "UPSTREAM.md"), notice);
