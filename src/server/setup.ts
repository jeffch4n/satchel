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

const SAY_CHECK = "Check Satchel at the start of each task, and save anything I'd want my other assistants to know.";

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
    <li>${field("Server URL", ctx.endpoint)}</li>
    <li>${keyField(ctx)}${mcpFallback(ctx)}</li>
    <li>Then tell ${esc(name)}: ${field("Say this", SAY_CHECK)}</li>
  </ol>`;

export const GUIDES: AgentGuide[] = [
  {
    id: "muse",
    name: "Muse",
    method: "mcp",
    hint: "Connects directly (MCP)",
    steps: (ctx) => `
      <ol class="steps">
        <li>Ask Muse to add a remote MCP server named <strong>Satchel</strong>, or use Muse's add-server command.</li>
        <li>${field("Server URL", ctx.endpoint)}</li>
        <li>When Muse asks for an <strong>API key</strong>, a token or an auth header, paste this: ${keyField(ctx)}${mcpFallback(ctx)}</li>
        <li>Then tell Muse: ${field("Say this", SAY_CHECK)}</li>
      </ol>`,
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
          ${field("Handoff for Dots", ctx.handoff ?? "No shared context yet.", { multiline: true })}</li>
        <li><strong>Ask Dots for a note at the end.</strong>
          ${field("Say this to Dots", "Before we finish, give me a short \"Satchel note\": anything I decided or told you that my other assistants should know.")}</li>
        <li><strong>Save that note to Satchel.</strong> Paste it here and Muse and your other assistants will see it.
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
        <li>Name it <strong>Satchel</strong> and paste this as the URL. It has the key built in, because Claude's form has no key field.
          ${field("Connector URL", ctx.urlOnly, { secret: true })}</li>
        <li>Turn the connector on in a chat, then say: ${field("Say this", SAY_CHECK)}</li>
      </ol>`,
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    method: "mcp",
    hint: "Connects directly (developer mode)",
    steps: (ctx) => `
      <ol class="steps">
        <li>In ChatGPT, open <strong>Settings → Apps &amp; Connectors → Advanced settings</strong> and turn on <strong>Developer mode</strong>.</li>
        <li>Create a new app or connector named <strong>Satchel</strong>, choose <strong>No authentication</strong>, and paste this as the MCP server URL:
          ${field("MCP server URL", ctx.urlOnly, { secret: true })}</li>
        <li>Pick Satchel in a chat's tools menu, then say: ${field("Say this", SAY_CHECK)}</li>
      </ol>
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

const BRAND = `<a class="brand" href="/"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 7V5.5A2.5 2.5 0 0 1 10.5 3h3A2.5 2.5 0 0 1 16 5.5V7"/><rect x="3" y="7" width="18" height="14" rx="3"/><path d="M3 12h18"/><path d="M12 12v3"/></svg>Satchel</a>`;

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
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1c1a;--muted:#6b6862;--card:#fff;--line:#e4e1da;--soft:#f3f1ec;--warn:#8a5a00;--ok:#2f6b3a;--accent:#1d1c1a;--danger:#a3322a}
@media (prefers-color-scheme:dark){:root{--bg:#171614;--fg:#eeece7;--muted:#a19d95;--card:#211f1c;--line:#36332e;--soft:#2a2824;--warn:#e0b25a;--ok:#8cc796;--accent:#eeece7;--danger:#f08a80}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
.wrap{max-width:720px;margin:0 auto;padding:0 18px}
header.top{border-bottom:1px solid var(--line)}
header.top .wrap{display:flex;align-items:center;justify-content:space-between;height:56px}
.brand{display:flex;gap:8px;align-items:center;font-weight:650;text-decoration:none}.brand svg{width:22px;height:22px}
nav{display:flex;gap:16px;align-items:center;font-size:14px}nav a{text-decoration:none;color:var(--muted)}nav a:hover{color:var(--fg)}
nav form{margin:0}nav button{all:unset;cursor:pointer;color:var(--muted);font-size:14px}
main.wrap{padding:32px 18px 64px}
h1{font-size:28px;line-height:1.2;margin:0 0 10px;letter-spacing:-.01em}
h2{font-size:19px;margin:32px 0 10px}h3{font-size:16px;margin:0}
p{margin:8px 0}.lede{color:var(--muted);font-size:17px;margin-bottom:20px}
.muted{color:var(--muted);font-weight:400}.small{font-size:13px;color:var(--muted)}
a{color:inherit}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:14px 0}
.callout{background:var(--soft);border-radius:10px;padding:14px 16px;margin:16px 0;font-size:15px}
.callout.ok{border-left:3px solid var(--ok)}.callout.warn{border-left:3px solid var(--warn)}
.callout ol{margin:6px 0 0;padding-left:20px}.callout li{margin:4px 0}
.picks{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin:12px 0}
.pick{display:flex;gap:10px;align-items:flex-start;border:1px solid var(--line);border-radius:10px;padding:12px;background:var(--card);cursor:pointer}
.pick:has(input:checked){border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.pick input{margin-top:4px;accent-color:var(--accent)}.pick small{display:block;color:var(--muted);font-size:13px}
.label,label[for]{display:block;color:var(--muted);font-size:14px;margin-top:14px}
input[type=text],input:not([type]),input[type=email],input[type=password],textarea{display:block;width:100%;font:inherit;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:inherit;margin-top:4px}
textarea{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;resize:vertical}
button{font:inherit;padding:10px 16px;border-radius:9px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer;font-weight:550}
button.secondary,button.copy{background:transparent;color:var(--fg);border-color:var(--line)}
button.danger{background:transparent;color:var(--danger);border-color:var(--danger)}
button.copy{padding:3px 10px;font-size:13px;border-radius:6px;font-weight:500}button.copy.done{color:var(--ok);border-color:var(--ok)}
.primary-row{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:20px}
.field{margin:8px 0 4px}.field-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px;color:var(--fg);margin-bottom:4px}
code{display:block;overflow-wrap:anywhere;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;padding:9px 10px;border:1px solid var(--line);border-radius:8px;background:var(--soft);user-select:all}
code.secret{filter:blur(4px);transition:filter .15s}code.secret:hover,code.secret:focus{filter:none}
ol.steps{padding-left:22px;margin:10px 0}ol.steps>li{margin:14px 0}
details.more{margin:8px 0}details.more>summary{cursor:pointer;color:var(--muted);font-size:14px}
details.agent{background:var(--card);border:1px solid var(--line);border-radius:12px;margin:12px 0}
details.agent>summary{list-style:none;cursor:pointer;padding:16px 18px;display:flex;justify-content:space-between;align-items:center;gap:10px}
details.agent>summary::-webkit-details-marker{display:none}
details.agent>summary::after{content:"Set up ▾";font-size:13px;color:var(--muted);white-space:nowrap}
details.agent[open]>summary::after{content:"Hide ▴"}
details.agent .body{padding:0 18px 18px;border-top:1px solid var(--line)}
.badge{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:var(--soft);color:var(--muted);margin-left:8px;font-weight:500;vertical-align:2px}
.badge.new{background:var(--ok);color:var(--bg)}
.actions{display:flex;gap:10px;flex-wrap:wrap;border-top:1px solid var(--line);margin-top:16px;padding-top:14px;align-items:center}
.actions form{margin:0}.actions button{padding:6px 12px;font-size:14px}
.note-form button,main>form>button,main form>button:last-child{margin-top:14px}
.warn{color:var(--warn)}
.access{font-size:13px;color:var(--muted);margin:10px 0 0}
`;
