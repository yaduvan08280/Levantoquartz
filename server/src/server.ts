import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { config } from './config.js';
import { formsRoutes } from './routes/forms.js';
import { adminRoutes } from './routes/admin.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { ssoRoutes } from './routes/sso.js';
import { monoRoutes } from './routes/mono.js';
import { marketingRoutes } from './routes/marketing.js';
import { connectorRoutes } from './routes/connector.js';
import { wb } from './app.js';

export async function buildServer(): Promise<FastifyInstance> {
  /* A dashboard sign-in travels in the address (?s=...); it must not sit in the logs. */
  const quiet = (url: string) => String(url || '').replace(/([?&](?:s|k|key|token)=)[^&]*/gi, '$1…');
  const app = Fastify({
    logger: process.env.LOG === 'off' ? false : {
      level: process.env.LOG_LEVEL || 'info',
      serializers: {
        req(req: any) { return { method: req.method, url: quiet(req.url), remoteAddress: req.ip }; }
      }
    },
    /* Small by default; the few routes that take uploads raise it themselves. */
    bodyLimit: 1024 * 1024,
    trustProxy: config.trustProxy as any
  });
  /* Compressed request bodies are only inflated where a route asks for it
     (the sheet editor's saves, after its sign-in has been checked). */
  await app.register(compress, { threshold: 1024, globalDecompression: false });
  await app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024, files: 1 } });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    /* Other sites are told which site a request comes from, never the page or
       its address (a dashboard sign-in can be in the address). The map
       service (OpenStreetMap) refuses requests that do not say where they
       are from, so 'same-origin' here leaves the Marketing maps blank. */
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    /* No other site may put these screens in a frame. */
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', "frame-ancestors 'self'");
    reply.header('X-Frame-Options', 'SAMEORIGIN');
  });

  app.get('/healthz', async () => ({ ok: true, tabs: wb.tabs.length, loadedAt: wb.loadedAt }));

  const media = path.join(config.dataDir, 'media');
  fs.mkdirSync(media, { recursive: true });
  /* Uploaded files. Photos, videos and PDFs open in the browser; anything
     else (a web page, an SVG — files that could run script as this site) is
     only ever offered as a download, and boxed in if opened anyway. */
  const SHOWN = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.mp4', '.mov', '.webm', '.m4v', '.3gp', '.mp3', '.m4a', '.ogg', '.wav', '.pdf']);
  await app.register(fastifyStatic, {
    root: media, prefix: '/media/', index: false, decorateReply: false, maxAge: '30d', dotfiles: 'ignore',
    setHeaders: (res, file) => {
      if (SHOWN.has(path.extname(file).toLowerCase())) return;
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    }
  });

  /* The dashboard posts JSON as text/plain (it did so to avoid a CORS preflight). */
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  await app.register(formsRoutes);
  await app.register(dashboardRoutes);
  await app.register(ssoRoutes);
  await app.register(marketingRoutes);
  await app.register(monoRoutes);
  await app.register(adminRoutes);
  /* The Claude connector: its own address (/mcp) and sign-in. Off until switched on in the admin panel. */
  await app.register(connectorRoutes);

  if (fs.existsSync(config.adminDir)) {
    await app.register(fastifyStatic, { root: config.adminDir, prefix: '/admin/', decorateReply: false, redirect: true });
  }
  return app;
}
