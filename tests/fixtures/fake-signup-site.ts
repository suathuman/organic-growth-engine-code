/** Local fake "platform signup" site for browser-workspace tests: signup form → verification code (human step) → profile page.
 *  Server-side sessions by cookie, so persistence of the browser profile is what makes resume work. */
import http from 'node:http';
import crypto from 'node:crypto';
export function startFakeSignup(): Promise<{ url: string; close: () => Promise<void>; codeFor: (email: string) => string; accounts: Map<string, { email: string; verified: boolean; bio?: string }> }> {
  const sessions = new Map<string, string>(); const accounts = new Map<string, { email: string; verified: boolean; bio?: string }>(); const codes = new Map<string, string>();
  const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
  const srv = http.createServer((req, res) => {
    const sid = /sid=([a-f0-9]+)/.exec(req.headers.cookie ?? '')?.[1];
    const email = sid ? sessions.get(sid) : undefined;
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (html: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(page(html)); };
    const read = () => new Promise<URLSearchParams>(r => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => r(new URLSearchParams(b))); });
    if (u.pathname === '/signup' && req.method === 'POST') return void read().then(f => {
      const e = f.get('email') ?? ''; const s = crypto.randomBytes(8).toString('hex'); sessions.set(s, e); accounts.set(e, { email: e, verified: false }); codes.set(e, String(100000 + crypto.randomInt(899999)));
      res.writeHead(303, { location: '/verify', 'set-cookie': `sid=${s}; Path=/; Max-Age=86400; HttpOnly` }); res.end();
    });
    if (u.pathname === '/verify' && req.method === 'POST') return void read().then(f => {
      if (email && f.get('code') === codes.get(email)) { accounts.get(email)!.verified = true; res.writeHead(303, { location: '/profile' }); return res.end(); }
      send('<p id="err">wrong code</p><form method="post" action="/verify"><input name="code"><button>Verify</button></form>');
    });
    if (u.pathname === '/profile' && req.method === 'POST') return void read().then(f => { if (email && accounts.get(email)?.verified) accounts.get(email)!.bio = f.get('bio') ?? ''; res.writeHead(303, { location: '/profile' }); res.end(); });
    if (!email) return send('<h1 id="state">signup</h1><form method="post" action="/signup"><input name="email"><button>Sign up</button></form>');
    if (!accounts.get(email)?.verified) return send('<h1 id="state">verify</h1><form method="post" action="/verify"><input name="code"><button>Verify</button></form>');
    send(`<h1 id="state">profile</h1><p id="bio">${accounts.get(email)?.bio ?? ''}</p><form method="post" action="/profile"><input name="bio"><button>Save</button></form>`);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => { const a = srv.address() as { port: number };
    r({ url: `http://127.0.0.1:${a.port}`, close: () => new Promise(c => srv.close(() => c())), codeFor: e => codes.get(e)!, accounts }); }));
}
