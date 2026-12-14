import { createServer, type IncomingMessage } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import * as core from './core.js';
import { WITHOUT_ENV_ALIAS } from './legacy.js';
import { complain, say } from './text.js';

/**
 * Local JSON API: the main operations of the CLI and of the MCP server.
 *
 * It listens on loopback only. With GIT_INFRA_TOKEN set it requires
 * `Authorization: Bearer <token>`. Without it, any program on this machine that can open a
 * connection to the port can read and write the registry. A web page cannot: see `fromHere`.
 */

const MAX_BODY = 1024 * 1024;

/** The request cannot be served as it is, and the caller can correct it. */
class BadRequest extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** Same length whatever goes in, so the comparison neither throws nor tells the length. */
const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * The browser of this machine reaches loopback too, on behalf of any page it has open. Three
 * headers that a page cannot forge tell it apart from a local client: Origin, sent with every
 * cross-site write; Host, which keeps the name of the site when that name is made to resolve
 * to 127.0.0.1; and Sec-Fetch-Site, which is there also for an image, a script or a link,
 * where Origin is not.
 */
function fromHere(req: IncomingMessage, host: string, port: number): boolean {
  const names = [`${host}:${port}`, `localhost:${port}`];
  if (!names.includes((req.headers.host ?? '').toLowerCase())) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  const { origin } = req.headers;
  return origin === undefined || names.some((n) => origin.toLowerCase() === `http://${n}`);
}

/** The JSON object in the body. Anything else is an error: ignoring it would look like a success. */
function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) { chunks.push(c); return; }
      req.pause();
      fail(new BadRequest(413, `the body is larger than ${MAX_BODY} bytes`));
    });
    req.on('error', fail);
    req.on('end', () => {
      if (size === 0) { done({}); return; }
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(new BadRequest(400, 'the body is not valid JSON: nothing was done')); return; }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) fail(new BadRequest(400, 'the body must be a JSON object: nothing was done'));
      else done(parsed as Record<string, unknown>);
    });
  });
}

export function serve(wantedPort = 7777, host = '127.0.0.1'): void {
  const token = process.env.GIT_INFRA_TOKEN;
  const server = createServer(async (req, res) => {
    const port = (server.address() as AddressInfo).port;
    const send = (code: number, body: unknown) => {
      // The rest of a body that is too large is not read: the connection ends with the answer.
      if (code === 413) { res.setHeader('connection', 'close'); res.once('finish', () => req.destroy()); }
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body, null, 2));
    };
    const found = (v: unknown) => (v ? send(200, v) : send(404, { error: 'not found' }));

    if (!fromHere(req, host, port)) {
      return send(403, { error: 'refused: the request comes from a web page, or its Host is not this local server' });
    }
    if (token) {
      const header = req.headers.authorization ?? '';
      const offered = header.startsWith('Bearer ') ? header.slice(7) : '';
      // Constant-time comparison: one that stops at the first different byte tells how many
      // characters were right.
      if (!timingSafeEqual(digest(token), digest(offered))) return send(401, { error: 'missing or wrong token' });
    }
    try {
      const url = new URL(req.url ?? '/', `http://${host}:${port}`);
      const p = url.pathname.replace(/\/+$/, '') || '/';
      const repoMatch = /^\/repos\/(.+)$/.exec(p);

      if (p === '/health') return send(200, { ok: true, ...core.summary() });
      if (p === '/repos' && req.method === 'GET') {
        const status = url.searchParams.get('status');
        if (status !== null && status !== '0' && status !== '1') throw new BadRequest(400, 'status must be 0 or 1');
        return send(200, core.list({
          status: status === null ? undefined : (Number(status) as 0 | 1),
          kind: url.searchParams.get('kind') ?? undefined,
          query: url.searchParams.get('q') ?? undefined,
          candidates: url.searchParams.get('candidates') === '1',
          judgedNoEnv: (url.searchParams.get('without_env') ?? url.searchParams.get(WITHOUT_ENV_ALIAS)) === '1',
        }));
      }
      if (p === '/scan' && req.method === 'POST') {
        const { repo } = await readBody(req);
        if (repo !== undefined && typeof repo !== 'string') throw new BadRequest(400, 'repo must be the name of a repo');
        const r = await core.scan({ repo });
        return found(repo && r.scanned === 0 ? undefined : r);
      }
      if (repoMatch) {
        const name = decodeURIComponent(repoMatch[1]);
        const [base, sub] = [name.replace(/\/(interview|where|clear)$/, ''), /\/(interview|where|clear)$/.exec(name)?.[1]];
        // An answer sent to a route that only reads would get a 200 and be lost.
        const allowed = sub === 'clear' ? ['POST'] : sub ? ['GET'] : ['GET', 'POST', 'PATCH'];
        if (!allowed.includes(req.method ?? '')) {
          res.setHeader('allow', allowed.join(', '));
          throw new BadRequest(405, `${req.method} is not for this route: nothing was done`);
        }
        if (sub === 'where') return found(core.where(base));
        if (sub === 'interview') return found(core.interview(base));
        if (sub === 'clear') return found(core.clear(base));
        if (req.method === 'GET') return found(core.show(base));
        const { skip = [], answers, ...fields } = await readBody(req);
        if (answers !== undefined && Object.keys(fields).length) throw new BadRequest(400, `${Object.keys(fields).join(', ')}: write it inside "answers", or leave "answers" out. Nothing was done`);
        const given = (answers ?? fields) as Record<string, string | string[]>;
        if (Object.keys(given).length === 0 && Array.isArray(skip) && skip.length === 0) throw new BadRequest(400, 'no answers in the body: nothing was done');
        return found(core.answer(base, given, skip as string[]));
      }
      send(404, { error: 'not found', routes: ['/health', '/repos', '/repos/:name', '/repos/:name/where', '/repos/:name/interview', '/repos/:name/clear', 'POST /scan'] });
    } catch (err) {
      const code = err instanceof BadRequest ? err.code : err instanceof core.InputError || err instanceof URIError ? 400 : 500;
      send(code, { error: (err as Error).message });
    }
  });
  server.once('error', (err: NodeJS.ErrnoException) => {
    complain(`git-infra: ${err.code === 'EADDRINUSE' ? `port ${wantedPort} is already in use. Choose another one with --port, or 0 for any free port` : err.message}`);
    process.exitCode = 1;
  });
  server.listen(wantedPort, host, () => {
    say(`git-infra API on http://${host}:${(server.address() as AddressInfo).port}  (registry: ${core.registryPath()})`);
    say(token
      ? 'Protected by GIT_INFRA_TOKEN: Authorization: Bearer <token> is required.'
      : 'No authentication, loopback only. Set GIT_INFRA_TOKEN to require a Bearer token.');
  });
}
