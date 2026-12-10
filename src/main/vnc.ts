import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { WebSocketServer, WebSocket } from 'ws';

/** Frame-level wire tracing; opt-in via KVM_DEBUG_VNC=1 (it writes per frame). */
const DEBUG_WIRE = process.env.KVM_DEBUG_VNC === '1';

function traceWire(dir: 'c2s' | 's2c', data: Buffer): void {
  if (!DEBUG_WIRE) return;
  try {
    const line = `${new Date().toISOString()} ${dir} len=${data.length} ${data.subarray(0, 48).toString('hex')}\n`;
    fs.appendFileSync(path.join(os.homedir(), '.config', 'kvm-console', 'wire-debug.log'), line);
  } catch {
    /* ignore */
  }
}

/**
 * iDRAC's vconsole mixes RFB with its own 0xF7 control frames. These are the
 * ones a plain RFB client never sends but the firmware relies on.
 */
const DELL_CONTROL = {
  /** keeps the console alive; the vendor viewer sends it every 20 s */
  heartbeat: Buffer.from([0xf7, 0x00, 0xf6]),
  /** releases the console session so the next one gets video */
  windowClose: Buffer.from([0xf7, 0x00, 0xf9]),
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * noVNC speaks WebSocket, iDRAC exposes plain TCP VNC. This bridge serves the
 * bundled noVNC page from localhost and tunnels ws://127.0.0.1:<port>/v1/<token>
 * to the BMC's VNC port, so the console can live inside a normal tile.
 */
export class VncBridge {
  private wss?: WebSocketServer;
  private web?: http.Server;
  private targets = new Map<
    string,
    | { kind: 'tcp'; host: string; port: number }
    | { kind: 'dell'; wsUrl: string; cookie: string; key2: string }
  >();
  proxyPort = 0;
  webPort = 0;

  async start(): Promise<void> {
    if (this.wss && this.web) return;

    const root = path.join(__dirname, '../../src/renderer');
    // noVNC pulls a few dozen small files on every console open; serve them
    // from memory instead of hitting the filesystem each time.
    const staticCache = new Map<string, { body: Buffer; type: string }>();
    this.web = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const file = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
        if (!file.startsWith(root)) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        let entry = staticCache.get(file);
        if (!entry) {
          let stat: fs.Stats;
          try {
            stat = fs.statSync(file);
          } catch {
            res.writeHead(404);
            res.end('not found');
            return;
          }
          if (stat.isDirectory() || stat.size > 4 * 1024 * 1024) {
            res.writeHead(404);
            res.end('not found');
            return;
          }
          entry = {
            body: fs.readFileSync(file),
            type: MIME[path.extname(file)] || 'application/octet-stream',
          };
          staticCache.set(file, entry);
        }
        res.writeHead(200, { 'Content-Type': entry.type, 'Content-Length': entry.body.length });
        res.end(entry.body);
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    await new Promise<void>((resolve) => this.web!.listen(0, '127.0.0.1', resolve));
    const addr = this.web.address();
    this.webPort = typeof addr === 'object' && addr ? addr.port : 0;

    this.wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.wss.on('connection', (ws, req) => {
      const token = /^\/v1\/([a-f0-9]+)/.exec(req.url ?? '')?.[1];
      const target = token ? this.targets.get(token) : undefined;
      if (!target) {
        ws.close();
        return;
      }
      if (target.kind === 'dell') {
        const upstream = new WebSocket(target.wsUrl, 'binary', {
          headers: { Cookie: target.cookie, Origin: `https://${new URL(target.wsUrl).hostname}` },
          rejectUnauthorized: false,
          perMessageDeflate: false,
        });
        const key2Frame = Buffer.alloc(2 + target.key2.length + 8);
        key2Frame[0] = 0xf7;
        key2Frame[1] = 0xb3;
        key2Frame.write(target.key2, 2, 'ascii');
        let heartbeat: NodeJS.Timeout | undefined;
        const stopHeartbeat = () => {
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = undefined;
        };
        const send = (frame: Buffer) => {
          if (upstream.readyState !== WebSocket.OPEN) return;
          try {
            upstream.send(frame);
          } catch {
            /* ignore */
          }
        };
        upstream.on('open', () => {
          // ws keeps the raw socket private; disable Nagle once it is up.
          const raw = (upstream as unknown as { _socket?: net.Socket })._socket;
          raw?.setNoDelay(true);
          // The firmware expects a heartbeat; the vendor viewer sends one every
          // 20 s. Without it the console can be reaped mid-session.
          heartbeat = setInterval(() => send(DELL_CONTROL.heartbeat), 20_000);
        });
        upstream.on('message', (data) => {
          const buf = Buffer.from(data as Buffer);
          if (buf[0] !== 0xf7) traceWire('s2c', buf);
          if (buf[0] === 0xf7) {
            if (buf[1] === 0xb3) send(key2Frame);
            return; // Dell control frames are not RFB
          }
          try {
            ws.send(buf);
          } catch {
            /* ignore */
          }
        });
        ws.on('message', (data) => {
          const buf = Buffer.from(data as Buffer);
          traceWire('c2s', buf);
          send(buf);
        });
        ws.on('close', () => {
          stopHeartbeat();
          // Tell the BMC the window closed, or it keeps the console bound to
          // this connection and every later session connects without video.
          send(DELL_CONTROL.windowClose);
          setTimeout(() => {
            try {
              upstream.close();
            } catch {
              /* ignore */
            }
          }, 400);
        });
        upstream.on('close', () => {
          stopHeartbeat();
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        });
        upstream.on('error', () => {
          stopHeartbeat();
          ws.close();
        });
      } else {
        const tcp = net.connect(target.port, target.host);
        // Nagle adds up to 40 ms to every keystroke in the console.
        tcp.setNoDelay(true);
        tcp.on('data', (data) => {
          try {
            ws.send(data);
          } catch {
            /* ignore */
          }
        });
        ws.on('message', (data) => tcp.write(Buffer.from(data as Buffer)));
        ws.on('close', () => tcp.destroy());
        tcp.on('error', () => ws.close());
        tcp.on('close', () => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        });
      }
    });
    await new Promise<void>((resolve) => this.wss!.on('listening', resolve));
    const wsAddr = this.wss.address();
    this.proxyPort = typeof wsAddr === 'object' && wsAddr ? wsAddr.port : 0;
  }

  /** viewer URL for a BMC VNC endpoint */
  viewerUrl(host: string, port: number, password: string): string {
    const token = crypto.randomBytes(10).toString('hex');
    this.targets.set(token, { kind: 'tcp', host, port });
    return this.viewerForToken(token, password);
  }

  /** Remote WebSocket console (iDRAC): bridge it and drop 0xF7 control frames. */
  viewerUrlForWebSocket(wsUrl: string, cookie: string, key2: string): string {
    const token = crypto.randomBytes(10).toString('hex');
    this.targets.set(token, { kind: 'dell', wsUrl, cookie, key2 });
    return this.viewerForToken(token, '');
  }

  private viewerForToken(token: string, password: string): string {
    const ws = `ws://127.0.0.1:${this.proxyPort}/v1/${token}`;
    const query = new URLSearchParams({ url: ws, password });
    return `http://127.0.0.1:${this.webPort}/novnc.html?${query.toString()}`;
  }
}
