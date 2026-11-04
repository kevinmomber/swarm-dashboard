import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { DATA_DIR } from './settings.js';

const FILE = path.join(DATA_DIR, 'stacks.json');
const MEDIA_DIR = path.join(DATA_DIR, 'stack-media');
export const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const MAX_IMAGES = 20;
let cache = null;

export async function loadStacks() {
  if (cache) return cache;
  try {
    cache = JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    cache = [];
  }
  return cache;
}

async function persist(list) {
  await mkdir(DATA_DIR, { recursive: true });
  cache = list;
  await writeFile(FILE, JSON.stringify(list, null, 2), 'utf8');
}

export async function getStack(name) {
  return (await loadStacks()).find((s) => s.name === name) || null;
}

export async function saveStack(name, compose) {
  const list = await loadStacks();
  const i = list.findIndex((s) => s.name === name);
  // Beschreibung und Bilder des Templates bleiben beim Speichern erhalten.
  const rec = { description: '', images: [], ...(i >= 0 ? list[i] : {}), name, compose, savedAt: new Date().toISOString() };
  if (i >= 0) list[i] = rec;
  else list.push(rec);
  await persist(list);
  return rec;
}

export async function deleteStack(name) {
  const list = (await loadStacks()).filter((s) => s.name !== name);
  await persist(list);
  await rm(path.join(MEDIA_DIR, name), { recursive: true, force: true });
}

export async function setDescription(name, description) {
  const list = await loadStacks();
  const rec = list.find((s) => s.name === name);
  if (!rec) return null;
  rec.description = String(description || '').slice(0, 20000);
  await persist(list);
  return rec;
}

export async function addImage(name, type, buf, filename) {
  const list = await loadStacks();
  const rec = list.find((s) => s.name === name);
  if (!rec) return null;
  rec.images = rec.images || [];
  if (rec.images.length >= MAX_IMAGES) throw Object.assign(new Error(`Maximal ${MAX_IMAGES} Bilder pro Template`), { status: 400 });
  const id = crypto.randomBytes(8).toString('hex');
  const file = `${id}.${IMAGE_TYPES[type]}`;
  await mkdir(path.join(MEDIA_DIR, name), { recursive: true });
  await writeFile(path.join(MEDIA_DIR, name, file), buf);
  const img = { id, file, type, name: String(filename || file).slice(0, 120), size: buf.length, caption: '' };
  rec.images.push(img);
  await persist(list);
  return img;
}

export async function getImage(name, id) {
  const rec = await getStack(name);
  const img = rec?.images?.find((x) => x.id === id);
  if (!img) return null;
  return { img, buf: await readFile(path.join(MEDIA_DIR, name, img.file)) };
}

export async function removeImage(name, id) {
  const list = await loadStacks();
  const rec = list.find((s) => s.name === name);
  const img = rec?.images?.find((x) => x.id === id);
  if (!img) return false;
  rec.images = rec.images.filter((x) => x.id !== id);
  await persist(list);
  await rm(path.join(MEDIA_DIR, name, img.file), { force: true });
  return true;
}

export async function setImageCaption(name, id, caption) {
  const list = await loadStacks();
  const img = list.find((s) => s.name === name)?.images?.find((x) => x.id === id);
  if (!img) return false;
  img.caption = String(caption || '').slice(0, 300);
  await persist(list);
  return true;
}
