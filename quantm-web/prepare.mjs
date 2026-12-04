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
