/**
 * Photos, videos and invoices for the store module. Kept outside the public
 * /media folder and served only to someone signed in who may see that kind
 * of file: an invoice or a quotation is not for anyone who has the link.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pool } from '../db.js';
import { config } from '../config.js';
import { type Who, StockError, need, one, may, text } from './core.js';

const KINDS = ['indent', 'quotation', 'invoice', 'other'] as const;
type Kind = typeof KINDS[number];
const EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/3gpp': '.3gp', 'application/pdf': '.pdf'
};
const MAX_IMAGE = 15 * 1024 * 1024, MAX_VIDEO = 80 * 1024 * 1024;

export async function saveFile(who: Who, kind: string, name: string, mime: string, data: Buffer): Promise<{ id: string; name: string; mime: string }> {
  need((KINDS as readonly string[]).includes(kind), 'Unknown kind of file.');
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  need(EXT[m], 'Only photos, videos and PDFs can be attached.');
  need(kind === 'indent' || !m.startsWith('video/'), 'A photo or a PDF is needed here, not a video.');
  need(data.length > 0, 'That file is empty.');
  need(data.length <= (m.startsWith('video/') ? MAX_VIDEO : MAX_IMAGE), m.startsWith('video/') ? 'That video is too large (80 MB at most). Record a shorter one.' : 'That file is too large (15 MB at most).');
  /* Free space is checked before anything is written. */
  try { const st = fs.statfsSync(config.dataDir); need(st.bavail * st.bsize > 1024 * 1024 * 1024, 'The server is nearly out of space. Tell your administrator.', 507); } catch (e) { if (e instanceof StockError) throw e; }
  const id = crypto.randomBytes(15).toString('base64url');
  const dir = path.join(config.dataDir, 'store-files', new Date().toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + EXT[m]);
  fs.writeFileSync(file, data);
  const clean = text(name, 120).replace(/[^\w. ()-]/g, '_') || 'file' + EXT[m];
  await pool.query('INSERT INTO st_files(id, person_id, kind, name, mime, size, path) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, who.id, kind as Kind, clean, m, data.length, file]);
  return { id, name: clean, mime: m };
}

/** The file, if this person may see it. */
export async function openFile(who: Who, id: string): Promise<{ path: string; name: string; mime: string; size: number }> {
  const f = await one<any>(pool, 'SELECT * FROM st_files WHERE id = $1', [String(id)]);
  need(f && fs.existsSync(f.path), 'That file does not exist.', 404);
  const ok = f.person_id === who.id
    || (f.kind === 'indent' && may(who, 'any'))
    || (f.kind === 'quotation' && (may(who, 'purchase') || may(who, 'approver') || may(who, 'store_manager')))
    || (f.kind === 'invoice' && (may(who, 'store') || may(who, 'store_manager') || may(who, 'purchase')))
    || who.control;
  need(ok, 'You do not have access to this.', 403);
  return { path: f.path, name: f.name, mime: f.mime, size: f.size };
}
