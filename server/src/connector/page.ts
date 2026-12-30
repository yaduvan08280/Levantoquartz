/**
 * The page a person sees when Claude asks to be connected: the app's own
 * sign-in, on the app's own address. The password is typed here and nowhere
 * else; Claude never sees it, only a one-time code after the sign-in.
 */
const esc = (s: unknown) => String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const STYLE = `
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%;background:#121110;color:#EFEBDF;font:16px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
  body{display:flex;align-items:center;justify-content:center;min-height:100vh;min-height:100dvh;padding:20px 18px}
  .card{width:100%;max-width:440px}
  .brand{display:flex;align-items:center;gap:14px;margin-bottom:26px}
  .brand img{width:58px;height:58px;border-radius:15px}
  .brand b{display:block;font-size:23px;letter-spacing:-.01em}.brand span{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#8F8A7C}
  h1{font-size:20px;margin:0 0 4px}p.sub{margin:0 0 16px;color:#A8A294;font-size:14px}
  .what{margin:0 0 18px;padding:13px 15px;border-radius:12px;background:#1D1B19;border:1px solid #37332D;font-size:13.5px;color:#C9C5B7}
  .what b{color:#EFEBDF}.what ul{margin:8px 0 0;padding-left:18px}.what li{margin:3px 0}
  .who{margin:0 0 16px;font-size:13.5px;color:#A8A294}.who b{color:#F2C14E}
  label{display:block;font-size:13px;font-weight:600;color:#C9C5B7;margin-bottom:14px}
  input{display:block;width:100%;margin-top:6px;padding:13px 14px;border-radius:12px;border:1px solid #37332D;background:#1D1B19;color:#fff;font:inherit;font-size:16px;outline:none}
  input:focus{border-color:#F2C14E;box-shadow:0 0 0 3px rgba(242,193,78,.18)}
  button{width:100%;padding:14px;border-radius:12px;border:0;font-family:inherit;font-size:16px;font-weight:700;cursor:pointer}
  button.go{margin-top:6px;background:#F2C14E;color:#121110}
  button.no{margin-top:10px;background:none;color:#A8A294;border:1px solid #37332D;font-weight:600}
  .err{margin:0 0 14px;padding:11px 13px;border-radius:10px;background:#3A1D1A;border:1px solid #6B2E28;color:#FFB4A9;font-size:14px}
  .foot{margin-top:20px;font-size:12.5px;color:#6F6A5E;text-align:center}
`;

const frame = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#121110"><meta name="robots" content="noindex">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<title>${esc(title)} — Levanto</title><style>${STYLE}</style></head>
<body><div class="card">
<div class="brand"><img src="/icons/icon-192.png" alt=""><div><b>Levanto</b><span>Quartz</span></div></div>
${body}
</div></body></html>`;

export interface Ask {
  /** Hidden fields carried through the sign-in, exactly as Claude sent them. */
  fields: Record<string, string>;
  /** Who is asking, in words that can be checked: the site it will return to. */
  app: string; returnsTo: string; local: boolean;
  error?: string; username?: string;
}

export function signInPage(a: Ask): string {
  const hidden = Object.entries(a.fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return frame('Connect Claude', `
<h1>Connect Claude to Levanto</h1>
<p class="sub">Sign in to let Claude work with the plant's data for you.</p>
<p class="who">Asked for by <b>${esc(a.app)}</b>. After you sign in, you go back to <b>${esc(a.returnsTo)}</b>${a.local ? ', a program on this computer' : ''}.</p>
<p class="who">Carry on only if you started this yourself, in Claude, just now. If a link or a message brought you here, close this page.</p>
<div class="what"><b>What this allows</b>
<ul>
<li>Claude can read the data workbooks.</li>
<li>Claude can propose corrections. Nothing changes until you have seen the before-and-after and agreed.</li>
<li>Every change is in the change log under your name, and can be undone.</li>
<li>Accounts, passwords and settings stay out of reach.</li>
</ul></div>
${a.error ? `<div class="err" role="alert">${esc(a.error)}</div>` : ''}
<form method="post" action="/connector/authorize" autocomplete="on">
${hidden}
<label>Username<input name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${esc(a.username || '')}"${a.username ? '' : ' autofocus'}></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required${a.username ? ' autofocus' : ''}></label>
<button class="go" name="decision" value="allow">Sign in and connect</button>
</form>
<form method="post" action="/connector/authorize">${hidden}<button class="no" name="decision" value="deny" formnovalidate>Cancel</button></form>
<div class="foot">Your password is typed here, on Levanto's own page. It is never given to Claude.<br>You can end this connection at any time in the admin panel.</div>`);
}

export function messagePage(title: string, text: string): string {
  return frame(title, `<h1>${esc(title)}</h1><p class="sub">${esc(text)}</p>`);
}
