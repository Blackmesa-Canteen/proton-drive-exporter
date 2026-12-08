import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PAGE_DIR = fileURLToPath(new URL('./page', import.meta.url));

/** Path the mock "account.proton.me" login lives under on 127.0.0.1 (see the login rule). */
export const LOGIN_PATH = '/account.proton.me/login';

/** Mock SSO hop: a spinner page without a form that returns to `?to=` (a `/doc` URL) after 1 s. */
export const BOUNCE_PATH = LOGIN_PATH.replace('login', 'bounce');

export interface Hit {
  path: string;
  params: Record<string, string>;
}

export interface MockServer {
  origin: string;
  hits: Hit[];
  events: Record<string, unknown>[];
  state: { loggedIn: boolean };
  close(): Promise<void>;
}

const STATIC: Readonly<Record<string, [file: string, contentType: string]>> = {
  '/doc': ['doc.html', 'text/html; charset=utf-8'],
  '/editor.html': ['editor.html', 'text/html; charset=utf-8'],
  '/sheet-editor.html': ['sheet-editor.html', 'text/html; charset=utf-8'],
  '/mock.js': ['mock.js', 'text/javascript; charset=utf-8'],
  [LOGIN_PATH]: ['login.html', 'text/html; charset=utf-8'],
  [BOUNCE_PATH]: ['bounce.html', 'text/html; charset=utf-8'],
};

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function listen(server: Server, host = '127.0.0.1'): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://${host}:${port}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * Tiny static server for the mock Docs page. `/doc?redirect=login` answers with a 302 to the
 * mock login page until `state.loggedIn` is set, like an expired Proton session.
 * `/doc?redirect=bounce` answers with a 302 to the bounce page, which returns to the same `/doc`
 * URL without `redirect` after 1 s, like Proton's SSO hop through account.proton.me on a valid
 * session. `/doc?redirect=stuck` sends to the bounce page without a target: a login URL without a
 * form that never leaves.
 */
export async function startMockServer(): Promise<MockServer> {
  const hits: Hit[] = [];
  const events: Record<string, unknown>[] = [];
  const state = { loggedIn: false };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      hits.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });
      if (url.pathname === '/__event' && request.method === 'POST') {
        events.push(JSON.parse(await body(request)) as Record<string, unknown>);
        response.writeHead(204).end();
        return;
      }
      if (url.pathname === '/doc' && url.searchParams.get('redirect') === 'login') {
        if (!state.loggedIn) {
          response.writeHead(302, { location: `${LOGIN_PATH}?product=docs` }).end();
          return;
        }
      }
      const redirect = url.pathname === '/doc' ? url.searchParams.get('redirect') : null;
      if (redirect === 'bounce' || redirect === 'stuck') {
        const back = new URL(url);
        back.searchParams.delete('redirect');
        const location =
          redirect === 'bounce'
            ? `${BOUNCE_PATH}?to=${encodeURIComponent(`${back.pathname}${back.search}`)}`
            : BOUNCE_PATH;
        response.writeHead(302, { location }).end();
        return;
      }
      const entry = STATIC[url.pathname];
      if (entry === undefined) {
        response.writeHead(404).end();
        return;
      }
      const [file, contentType] = entry;
      response
        .writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' })
        .end(await readFile(path.join(PAGE_DIR, file)));
    })();
  });
  const origin = await listen(server);
  return { origin, hits, events, state, close: () => closeServer(server) };
}

/**
 * A second origin that only counts what reaches it: "an external host". It listens on
 * 127.0.0.2 (Linux routes all of 127.0.0.0/8 to loopback), a host name the allowlist used in
 * the tests (`127.0.0.1`) does not cover.
 */
export async function startCountingServer(): Promise<{
  origin: string;
  hits: () => number;
  close(): Promise<void>;
}> {
  let count = 0;
  const server = createServer((_request, response) => {
    count += 1;
    response.writeHead(204).end();
  });
  const origin = await listen(server, '127.0.0.2');
  return { origin, hits: () => count, close: () => closeServer(server) };
}
