/**
 * The setup pages' look and the per-assistant setup guides. Server-rendered
 * HTML with a few lines of inline script for copy buttons; no framework, so
 * the serverless function stays small.
 */

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** What a guide needs to fill in its steps. */
export interface GuideContext {
  /** The MCP endpoint, e.g. https://…/api/mcp */
  endpoint: string;
  /** The agent's secret key (sat1_…). */
  key: string;
  /** Endpoint with the key at the end, for apps without a key field. */
  urlOnly: string;
  /** Copy-paste handoff text, for assistants without MCP. */
  handoff?: string;
  /** Unique prefix for element ids in this card. */
  id: string;
}

export interface AgentGuide {
  id: string;
  name: string;
  /** How this assistant connects: through MCP, or by copy-paste. */
  method: "mcp" | "paste";
  /** One line shown in the picker. */
  hint: string;
  steps(ctx: GuideContext): string;
}

let copyId = 0;

/** A labelled value with a Copy button. `secret` blurs it until hovered or focused. */
export function field(label: string, value: string, opts: { secret?: boolean; multiline?: boolean; note?: string } = {}): string {
  const id = `v${++copyId}`;
  const box = opts.multiline
    ? `<textarea id="${id}" readonly rows="8">${esc(value)}</textarea>`
    : `<code id="${id}" class="${opts.secret ? "secret" : ""}" tabindex="0">${esc(value)}</code>`;
  return `<div class="field"><div class="field-head"><span>${label}</span><button type="button" class="copy" data-copy="${id}">Copy</button></div>${box}${
    opts.note ? `<p class="small">${opts.note}</p>` : ""
  }</div>`;
}

const SAY_CHECK =
  "Check Satchel at the start of each task. When I tell you a preference, a decision, or something to remember, call satchel_capture with my words so it isn't lost.";

const keyField = (ctx: GuideContext, what = "Secret key") =>
  field(
    `${what} <span class="muted">(also called API key, access token or bearer token)</span>`,
    ctx.key,
    { secret: true, note: "Works like a password for this assistant. You can view it again here, or replace it if it leaks." },
  );

const mcpFallback = (ctx: GuideContext) => `
  <details class="more"><summary>If it asks for a header, or takes only one URL</summary>
    ${field("Full Authorization header", `Authorization: Bearer ${ctx.key}`, { secret: true })}
    ${field("URL with the key built in", ctx.urlOnly, { secret: true, note: "Use this when the app has a URL box and nothing else." })}
  </details>`;

const genericMcp = (name: string) => (ctx: GuideContext) => `
  <ol class="steps">
    <li>In ${esc(name)}, add a remote MCP server (sometimes called a connector or tool server) named <strong>Satchel</strong>.</li>
    <li>Paste this URL and leave any key field blank. ${esc(name)} opens a browser so you can sign in with Google.
      ${field("Server URL", ctx.endpoint)}</li>
    <li>Then tell ${esc(name)}: ${field("Say this", SAY_CHECK)}</li>
  </ol>
  <details class="more"><summary>If it asks for a key instead of signing in</summary>
    ${keyField(ctx)}
    ${mcpFallback(ctx)}
  </details>`;

export const GUIDES: AgentGuide[] = [
  {
    id: "muse",
    name: "Muse",
    method: "mcp",
    hint: "Connects directly (MCP)",
    steps: (ctx) => `
      <ol class="steps">
        <li>Ask Muse to add a remote MCP server named <strong>Satchel</strong>, or use Muse's add-server command.</li>
        <li>Paste this URL and leave the key blank. Muse opens a browser so you can sign in with Google.
          ${field("Server URL", ctx.endpoint)}</li>
        <li>Then tell Muse: ${field("Say this", SAY_CHECK)}</li>
      </ol>
      <details class="more"><summary>If Muse asks for an API key instead of signing in</summary>
        ${keyField(ctx)}
        ${mcpFallback(ctx)}
      </details>`,
  },
  {
    id: "dots",
    name: "Dots",
    method: "paste",
    hint: "Copy-paste (no MCP yet)",
    steps: (ctx) => `
      <p>Dots can't add MCP servers yet, so you carry context to it by copy-paste. It takes a few seconds per conversation.</p>
      <ol class="steps">
        <li><strong>Give Dots your context.</strong> Copy this and paste it into Dots at the start of a conversation. It's built fresh each time you open this page.
          ${field("Handoff for Dots", ctx.handoff ?? "No shared context yet.", { multiline: true, note: "A short profile, not everything in your Satchel." })}</li>
        <li><strong>Ask Dots for a note at the end.</strong>
          ${field("Say this to Dots", "Before we finish, give me a short \"Satchel note\": anything I decided or told you that my other assistants should know.")}</li>
        <li><strong>Save that note to Satchel.</strong> Paste it here. Satchel turns clear statements into suggestions you can confirm, and your other assistants will see them.
          <form method="post" action="/api/connect/manage" class="note-form">
            <input type="hidden" name="action" value="note"><input type="hidden" name="agent" value="${esc(ctx.id)}">
            <textarea name="text" rows="4" maxlength="4000" required placeholder="Paste Dots' note"></textarea>
            <button>Save to Satchel</button>
          </form></li>
      </ol>
      <details class="more"><summary>If Dots adds MCP support later</summary>${genericMcp("Dots")(ctx)}</details>`,
  },
  {
    id: "claude",
    name: "Claude",
    method: "mcp",
    hint: "Connects directly (custom connector)",
    steps: (ctx) => `
      <ol class="steps">
        <li>In Claude, open <strong>Settings → Connectors</strong> and choose <strong>Add custom connector</strong>.</li>
        <li>Name it <strong>Satchel</strong> and paste only this URL. Claude opens a browser; sign in with Google.
          ${field("Connector URL", ctx.endpoint)}</li>
        <li>Turn the connector on in a chat, then say: ${field("Say this", SAY_CHECK)}</li>
      </ol>
      <details class="more"><summary>If Claude asks you to paste a key</summary>
        ${field("Connector URL with the key built in", ctx.urlOnly, { secret: true, note: "This URL contains your secret key. Treat it like a password and don't share it." })}
        ${keyField(ctx)}
      </details>`,
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    method: "mcp",
    hint: "Connects directly (developer mode)",
    steps: (ctx) => `
      <ol class="steps">
        <li>In ChatGPT, open <strong>Settings → Apps &amp; Connectors</strong> and turn on <strong>Developer mode</strong> if it asks.</li>
        <li>Create a connector named <strong>Satchel</strong> and paste this URL. ChatGPT opens a browser; sign in with Google.
          ${field("MCP server URL", ctx.endpoint)}</li>
        <li>Pick Satchel in a chat's tools menu, then say: ${field("Say this", SAY_CHECK)}</li>
      </ol>
      <details class="more"><summary>If ChatGPT has no sign-in step</summary>
        <p>Choose <strong>No authentication</strong> and paste the URL with the key built in.</p>
        ${field("MCP server URL with the key built in", ctx.urlOnly, { secret: true, note: "This URL contains your secret key. Treat it like a password and don't share it." })}
      </details>
      <p class="small">Menus move around; if yours differ, look for "connectors" or "MCP" in ChatGPT's settings.</p>`,
  },
  {
    id: "grok",
    name: "Grok",
    method: "mcp",
    hint: "Connects directly (MCP)",
    steps: genericMcp("Grok"),
  },
];

export const guideFor = (agent: string): AgentGuide =>
  GUIDES.find((g) => g.id === agent) ?? {
    id: agent,
    name: agent,
    method: "mcp",
    hint: "Connects directly (MCP)",
    steps: genericMcp(agent),
  };

/**
 * The guide to show for a grant. A known assistant keeps its own steps. An
 * OAuth client that isn't in the list is shown under the name it registered
 * with, and gets the URL-first steps.
 */
export function guideForGrant(agent: string, label?: string): AgentGuide {
  const known = GUIDES.find((g) => g.id === agent);
  const name = label?.trim();
  if (known) return name && name !== known.name ? { ...known, name } : known;
  const shown = name || agent;
  return { id: agent, name: shown, method: "mcp", hint: "Connects directly (MCP)", steps: genericMcp(shown) };
}

export const agentName = (agent: string) => guideFor(agent).name;

/** "Muse, Dots and Claude" */
export const listNames = (names: string[]) =>
  names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** Lowercase, dash-separated agent id from what someone typed, or null. */
export function agentId(raw: string): string | null {
  const id = raw.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "");
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(id) ? id : null;
}

/** Checkboxes for the known assistants, plus a box for any other. */
export function agentPicker(opts: { checked?: string[]; exclude?: string[] } = {}): string {
  const checked = new Set(opts.checked ?? []);
  const exclude = new Set(opts.exclude ?? []);
  const boxes = GUIDES.filter((g) => !exclude.has(g.id))
    .map(
      (g) => `<label class="pick"><input type="checkbox" name="agent" value="${g.id}"${checked.has(g.id) ? " checked" : ""}>
        <span><strong>${esc(g.name)}</strong><small>${esc(g.hint)}</small></span></label>`,
    )
    .join("");
  return `<div class="picks">${boxes}</div>
    <label class="label" for="other">Another assistant <span class="muted">(optional, comma separated)</span></label>
    <input id="other" name="other" maxlength="120" placeholder="e.g. Grok Bot">`;
}

const BRAND = `<a class="brand" href="/"><svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M11 10V7.5a5 5 0 0 1 10 0V10" stroke="var(--accent)" stroke-width="2.6" stroke-linecap="round"/><rect x="4" y="10" width="24" height="17.5" rx="4.5" fill="var(--accent)"/><path d="M4 15.5c4 2.2 8 3 12 3s8-.8 12-3" stroke="var(--bg)" stroke-width="1.8" stroke-opacity="0.38"/><circle cx="16" cy="18.2" r="2.3" fill="var(--brass)"/><path d="M16 20.2v3.3" stroke="var(--brass)" stroke-width="2.2" stroke-linecap="round"/></svg>Satchel</a>`;

const SCRIPT = `<script>
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button.copy");
  if (!b) return;
  const el = document.getElementById(b.dataset.copy);
  const text = el.value ?? el.textContent;
  try { await navigator.clipboard.writeText(text); } catch { const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand("copy"); }
  const was = b.textContent; b.textContent = "Copied"; b.classList.add("done");
  setTimeout(() => { b.textContent = was; b.classList.remove("done"); }, 1500);
});
</script>`;

export function page(body: string, opts: { nav?: string } = {}): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>Satchel</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>${CSS}</style></head>` +
    `<body><header class="top"><div class="wrap">${BRAND}<nav>${opts.nav ?? ""}<a href="/docs/">Docs</a></nav></div></header>` +
    `<main class="wrap">${body}</main>${SCRIPT}</body></html>`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#fbf9f5;--fg:#1b1917;--muted:#6e675f;--card:#fff;--line:#e6e0d6;--soft:#f3efe8;--accent:#a65226;--accent-soft:#f5e7dc;--pine:#2d5a47;--pine-soft:#e7f1ec;--brass:#d99b38;--brass-hi:#fff3c4;--strap-bg:#a65226;--strap-edge:#6f3314;--strap-fg:#fffdf9;--tag-bg:#f4efe4;--warn:#8a5a00;--ok:#2d5a47;--danger:#a3322a;--font-display:Georgia,"Iowan Old Style","Palatino Linotype",Cambria,serif}
@media (prefers-color-scheme:dark){:root{--bg:#141210;--fg:#f2efe9;--muted:#a39c92;--card:#1e1b18;--line:#332e28;--soft:#25211d;--accent:#e39462;--accent-soft:#31251d;--pine:#6fb094;--pine-soft:#1a2d25;--brass:#f0bc5e;--brass-hi:#fff6d6;--strap-bg:#b3592a;--strap-edge:#612c11;--strap-fg:#fffdf9;--tag-bg:#26221d;--warn:#e0b25a;--ok:#6fb094;--danger:#f08a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:760px;margin:0 auto;padding:0 18px}
header.top{border-bottom:1px solid var(--line);background:color-mix(in srgb,var(--bg) 92%,transparent);backdrop-filter:blur(8px);position:sticky;top:0;z-index:10}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;height:58px}
.brand{display:flex;gap:9px;align-items:center;font-family:var(--font-display);font-weight:700;font-size:19px;text-decoration:none;color:var(--fg)}.brand svg{width:24px;height:24px}
nav{display:flex;gap:16px;align-items:center;font-size:14px}nav a{text-decoration:none;color:var(--muted);font-weight:500}nav a:hover{color:var(--fg)}
nav form{margin:0}nav button{all:unset;cursor:pointer;color:var(--muted);font-size:14px;font-weight:500}nav button:hover{color:var(--fg)}
main.wrap{padding:32px 18px 64px}
h1{font-family:var(--font-display);font-size:30px;line-height:1.18;margin:0 0 10px;letter-spacing:-.015em}
h2{font-family:var(--font-display);font-size:21px;margin:34px 0 10px;letter-spacing:-.01em}h3{font-size:16px;margin:0}
p{margin:8px 0}.lede{color:var(--muted);font-size:17px;margin-bottom:20px}
.muted{color:var(--muted);font-weight:400}.small{font-size:13px;color:var(--muted)}
a{color:var(--accent)}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px;margin:14px 0}
.callout{background:var(--accent-soft);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:16px 0;font-size:15px}
.callout.ok{background:var(--pine-soft);border-color:color-mix(in srgb,var(--pine) 35%,var(--line));border-left:3.5px solid var(--pine)}
.callout.warn{background:var(--accent-soft);border-left:3.5px solid var(--warn)}
.callout ol{margin:6px 0 0;padding-left:20px}.callout li{margin:4px 0}
.picks{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin:12px 0}
.pick{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:12px;padding:12px;background:var(--card);cursor:pointer}
.pick:has(input:checked){border-color:var(--accent);background:var(--accent-soft);box-shadow:0 0 0 1px var(--accent)}
.pick input{margin-top:4px;accent-color:var(--accent)}.pick small{display:block;color:var(--muted);font-size:13px}
.label,label[for]{display:block;color:var(--muted);font-size:14px;margin-top:14px;font-weight:500}
input[type=text],input:not([type]),input[type=email],input[type=password],textarea{display:block;width:100%;font:inherit;padding:9px 11px;border:1px solid var(--line);border-radius:9px;background:var(--card);color:inherit;margin-top:4px}
textarea{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
button{position:relative;display:inline-flex;align-items:center;gap:9px;font:inherit;font-size:14.5px;padding:10px 22px 10px 14px;border-radius:7px 24px 24px 7px;border:1.5px solid var(--strap-edge);background:var(--strap-bg);color:var(--strap-fg);cursor:pointer;font-weight:600;box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 2.5px 0 var(--strap-edge);transition:transform 110ms ease,box-shadow 110ms ease}
button::before{content:"";width:10px;height:10px;border-radius:50%;background:radial-gradient(circle at 35% 30%,var(--brass-hi),var(--brass) 56%,#7a4e12 100%);box-shadow:inset 0 1px 1px rgba(255,255,255,.7),0 1px 2px rgba(0,0,0,.4);flex-shrink:0}
button:hover{transform:translateY(-1px);box-shadow:inset 0 1px 0 rgba(255,255,255,.28),0 3.5px 0 var(--strap-edge)}
button:active{transform:translateY(1.5px);box-shadow:0 1px 0 var(--strap-edge)}
button:disabled{opacity:.55;cursor:not-allowed;transform:none}
button.secondary,button.copy,button.danger{border-radius:8px;padding:7px 13px;box-shadow:none;background:var(--tag-bg);color:var(--fg);border:1.5px solid var(--line)}
button.secondary::before,button.copy::before,button.danger::before{display:none}
button.secondary:hover,button.copy:hover{background:var(--accent-soft);transform:none;box-shadow:none}
button.danger{background:transparent;color:var(--danger);border-color:var(--danger)}
button.danger:hover{background:color-mix(in srgb,var(--danger) 10%,transparent);transform:none;box-shadow:none}
button.copy{padding:4px 10px;font-size:13px;border-radius:6px;font-weight:500}button.copy.done{color:var(--ok);border-color:var(--ok);background:var(--pine-soft)}
.primary-row{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:20px}
.field{margin:8px 0 4px}.field-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px;color:var(--fg);margin-bottom:4px}
code{display:block;overflow-wrap:anywhere;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--soft);user-select:all}
code.secret{filter:blur(4px);transition:filter .15s;cursor:pointer}code.secret:hover,code.secret:focus{filter:none}
ol.steps{padding-left:22px;margin:10px 0}ol.steps>li{margin:14px 0}
details.more{margin:8px 0}details.more>summary{cursor:pointer;color:var(--muted);font-size:14px}
details.agent{background:var(--card);border:1px solid var(--line);border-radius:14px;margin:12px 0}
details.agent>summary{list-style:none;cursor:pointer;padding:16px 18px;display:flex;justify-content:space-between;align-items:center;gap:10px}
details.agent>summary::-webkit-details-marker{display:none}
details.agent>summary::after{content:"Set up ▾";font-size:13px;color:var(--muted);white-space:nowrap}
details.agent[open]>summary::after{content:"Hide ▴"}
details.agent .body{padding:0 18px 18px;border-top:1px solid var(--line)}
.badge{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:var(--soft);border:1px solid var(--line);color:var(--muted);margin-left:8px;font-weight:500;vertical-align:2px}
.badge.new{background:var(--pine);border-color:var(--pine);color:#fffdf9}
.badge.ok{background:var(--pine-soft);border-color:color-mix(in srgb,var(--pine) 35%,var(--line));color:var(--pine)}
.actions{display:flex;gap:10px;flex-wrap:wrap;border-top:1px solid var(--line);margin-top:16px;padding-top:14px;align-items:center}
.actions form{margin:0}.actions button{padding:6px 12px;font-size:14px}
.note-form button,main>form>button,main form>button:last-child{margin-top:14px}
.warn{color:var(--warn)}
.access{font-size:13px;color:var(--muted);margin:10px 0 0}
.space-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding:14px 0;border-bottom:1px solid var(--line)}
.space-row:last-child{border-bottom:0;padding-bottom:0}
.space-row:first-child{padding-top:0}
.context-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-top:10px}
.context-card{background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:12px 14px;font-size:14px}
.context-card h4{margin:0 0 6px;font-size:14.5px;color:var(--fg)}
.context-card ul{margin:4px 0 0;padding-left:18px;color:var(--muted)}
.context-card .next{margin-top:8px;font-size:13px;color:var(--pine);font-weight:600}
.suggest{display:block;padding:10px 0;border-bottom:1px solid var(--line);cursor:pointer}
.suggest:last-of-type{border-bottom:0}
.suggest-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.suggest input{width:auto;margin:0;accent-color:var(--accent)}
`;
