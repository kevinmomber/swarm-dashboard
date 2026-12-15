/**
 * GPU-Erkennung und -Metriken eines Nodes (läuft im Agent).
 *
 *  - Erkennung: PCI-Geräte der Klasse 0x03 (Anzeige/3D) von NVIDIA, AMD und Intel über sysfs
 *    (/sys/bus/pci/devices) des Host-Root. Das braucht keine Geräterechte.
 *  - AMD: Auslastung, VRAM, Temperatur und Leistung direkt aus dem amdgpu-sysfs.
 *  - NVIDIA: Live-Werte über das nvidia-smi des Hosts. Der Agent ist unprivilegiert, deshalb läuft
 *    nvidia-smi in einem kurzlebigen, privilegierten Helfer-Container im Host-Namespace (nsenter).
 *    Der Helfer startet nur, wenn ein NVIDIA-Gerät erkannt wurde, höchstens alle 30 s und im
 *    Hintergrund (der /metrics-Aufruf wartet nie darauf). Abschaltbar mit GPU_NVIDIA_SMI=off.
 */
import { readFile, readdir, readlink } from 'node:fs/promises';
import os from 'node:os';

const VENDORS = { '10de': 'nvidia', '1002': 'amd', '8086': 'intel' };
const VENDOR_LABEL = { nvidia: 'NVIDIA', amd: 'AMD', intel: 'Intel' };
const SMI_TTL = 30_000;
const SMI_TIMEOUT = 12_000;

const readText = async (p) => { try { return (await readFile(p, 'utf8')).trim(); } catch { return null; } };
const num = (v) => { const n = Number(String(v ?? '').trim()); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null; };
const smiNum = (v) => (/^\[?\s*(N\/A|Not Supported|Unknown Error)\s*\]?$/i.test(String(v ?? '').trim()) ? null : num(v));

/** "00000000:01:00.0" und "0000:01:00.0" auf eine gemeinsame Form bringen. */
export function normSlot(s) {
  const m = /([0-9a-f]+):([0-9a-f]{2}):([0-9a-f]{2})\.([0-7])\s*$/i.exec(String(s || ''));
  return m ? `${m[1].toLowerCase().padStart(4, '0').slice(-4)}:${m[2].toLowerCase()}:${m[3].toLowerCase()}.${m[4]}` : null;
}

/* ------------------------------ pci.ids -------------------------------- */

let pciIds = null;
async function lookupPci(root, vendor, device) {
  if (pciIds === null) {
    pciIds = '';
    // erst die Datei des Hosts, sonst die im Image mitgelieferte (hwdata-pci)
    outer: for (const base of [root, '']) {
      for (const f of ['/usr/share/hwdata/pci.ids', '/usr/share/misc/pci.ids', '/usr/share/pci.ids']) {
        const t = await readText(base + f);
        if (t) { pciIds = t; break outer; }
      }
    }
  }
  if (!pciIds) return null;
  const vi = pciIds.search(new RegExp(`^${vendor}  `, 'm'));
  if (vi < 0) return null;
  let pos = pciIds.indexOf('\n', vi) + 1;
  while (pos > 0 && pos < pciIds.length) {
    const ne = pciIds.indexOf('\n', pos);
    const line = pciIds.slice(pos, ne < 0 ? undefined : ne);
    if (line && !line.startsWith('\t') && !line.startsWith('#')) break;
    if (line.startsWith(`\t${device}  `)) return line.slice(device.length + 3).trim();
    if (ne < 0) break;
    pos = ne + 1;
  }
  return null;
}

/** "Navi 31 [Radeon RX 7900 XTX]" -> "Radeon RX 7900 XTX" */
const friendly = (n) => { const m = /\[([^\]]+)\]\s*$/.exec(n || ''); return (m ? m[1] : n || '').trim(); };
const withVendor = (label, name) => (name ? (name.toLowerCase().startsWith(label.toLowerCase()) ? name : `${label} ${name}`) : null);

/* ------------------------------- PCI-Scan ------------------------------ */

export async function scanPci(root) {
  const base = `${root}/sys/bus/pci/devices`;
  let names = [];
  try { names = await readdir(base); } catch { return []; }
  const out = [];
  for (const slot of names) {
    const dir = `${base}/${slot}`;
    const cls = await readText(`${dir}/class`);
    if (!cls || !cls.toLowerCase().startsWith('0x03')) continue;
    const vendorId = (await readText(`${dir}/vendor`) || '').replace(/^0x/, '').toLowerCase();
    const vendor = VENDORS[vendorId];
    if (!vendor) continue; // z. B. BMC-Grafik (ASPEED) interessiert nicht
    const deviceId = (await readText(`${dir}/device`) || '').replace(/^0x/, '').toLowerCase();
    let driver = null;
    try { driver = (await readlink(`${dir}/driver`)).split('/').pop(); } catch { /* kein Treiber */ }
    let name = null;
    let uuid = null;
    if (vendor === 'nvidia') {
      const info = await readText(`${root}/proc/driver/nvidia/gpus/${slot}/information`);
      name = /^Model:\s*(.+)$/m.exec(info || '')?.[1]?.trim() || null;
      uuid = /^GPU UUID:\s*(.+)$/m.exec(info || '')?.[1]?.trim() || null;
    }
    if (!name) name = friendly(await lookupPci(root, vendorId, deviceId)) || null;
    out.push({
      slot: normSlot(slot), vendor, vendorLabel: VENDOR_LABEL[vendor], name: withVendor(VENDOR_LABEL[vendor], name) || `${VENDOR_LABEL[vendor]} ${deviceId}`,
      pciId: `${vendorId}:${deviceId}`, driver, uuid, dir,
      integrated: vendor === 'intel' && /^0000:00:/.test(slot),
    });
  }
  return out;
}

/* --------------------------------- AMD --------------------------------- */

async function amdMetrics(dir) {
  const [vt, vu, busy] = await Promise.all([readText(`${dir}/mem_info_vram_total`), readText(`${dir}/mem_info_vram_used`), readText(`${dir}/gpu_busy_percent`)]);
  let temp = null; let power = null; let powerLimit = null;
  try {
    const hw = (await readdir(`${dir}/hwmon`))[0];
    if (hw) {
      const h = `${dir}/hwmon/${hw}`;
      const t = num(await readText(`${h}/temp1_input`)); temp = t == null ? null : Math.round(t / 100) / 10;
      const p = num(await readText(`${h}/power1_average`)) ?? num(await readText(`${h}/power1_input`));
      power = p == null ? null : Math.round(p / 1e5) / 10;
      const c = num(await readText(`${h}/power1_cap`)); powerLimit = c == null ? null : Math.round(c / 1e5) / 10;
    }
  } catch { /* kein hwmon */ }
  return { vramTotal: num(vt), vramUsed: num(vu), util: num(busy), temp, power, powerLimit };
}

/* ------------------------------ nvidia-smi ----------------------------- */

const SMI_SCRIPT = [
  'nvidia-smi --query-gpu=index,uuid,name,pci.bus_id,driver_version,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>&1',
  'echo ===',
  "nvidia-smi -q 2>/dev/null | grep -m1 'CUDA Version'",
  'echo ===',
  'nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory,process_name --format=csv,noheader,nounits 2>/dev/null',
].join('; ');

/** Ausgabe von SMI_SCRIPT zerlegen (reine Funktion, testbar). */
export function parseSmi(out) {
  const [gpuPart = '', cudaPart = '', procPart = ''] = String(out || '').split('===');
  const gpus = [];
  let error = null;
  for (const line of gpuPart.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const f = line.split(',').map((s) => s.trim());
    if (f.length < 11) { error = error || line.slice(0, 200); continue; }
    const mib = (v) => { const n = smiNum(v); return n == null ? null : Math.round(n * 1048576); };
    gpus.push({
      index: num(f[0]), uuid: f[1], name: f[2], slot: normSlot(f[3]), driverVersion: f[4],
      vramTotal: mib(f[5]), vramUsed: mib(f[6]), util: smiNum(f[7]), temp: smiNum(f[8]), power: smiNum(f[9]), powerLimit: smiNum(f[10]),
    });
  }
  const cuda = /CUDA Version\s*:\s*([\d.]+)/.exec(cudaPart)?.[1] || null;
  const processes = [];
  for (const line of procPart.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const f = line.split(',').map((s) => s.trim());
    if (f.length < 4) continue;
    const mem = smiNum(f[2]);
    processes.push({ gpuUuid: f[0], pid: num(f[1]), vram: mem == null ? null : Math.round(mem * 1048576), process: f.slice(3).join(',') });
  }
  return { gpus, cuda, processes, error };
}

async function runOnHost(docker, image, script) {
  const c = await docker.createContainer({
    Image: image, Entrypoint: [''], Tty: true,
    Cmd: ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '-p', '--', 'sh', '-c', script],
    Labels: { 'swarmdash.helper': 'gpu' },
    HostConfig: { Privileged: true, PidMode: 'host', AutoRemove: false },
  });
  try {
    await c.start();
    let timer;
    const done = await Promise.race([
      c.wait().then((r) => ({ code: r.StatusCode })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), SMI_TIMEOUT); }),
    ]);
    clearTimeout(timer);
    if (done.timeout) throw new Error('nvidia-smi: Zeitüberschreitung');
    const buf = await c.logs({ stdout: true, stderr: true });
    return (Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)).replace(/\r/g, '');
  } finally {
    await c.remove({ force: true }).catch(() => {});
  }
}

async function helperImage(docker) {
  const cands = [];
  try { cands.push((await docker.getContainer(os.hostname()).inspect()).Config?.Image); } catch { /* nicht ermittelbar */ }
  cands.push(process.env.HELPER_IMAGE, 'swarm-dashboard:latest');
  for (const img of cands.filter(Boolean)) {
    try { await docker.getImage(img).inspect(); return img; } catch { /* nächster Kandidat */ }
  }
  return null;
}

/* PID -> Container (Name, Swarm-Service) über die cgroup des Host-Prozesses. */
const ctrCache = new Map();
async function containerOfPid(root, docker, pid) {
  const cg = await readText(`${root}/proc/${pid}/cgroup`);
  const id = /([0-9a-f]{64})/.exec(cg || '')?.[1];
  if (!id) return null;
  const hit = ctrCache.get(id);
  if (hit && Date.now() - hit.at < 300_000) return hit.v;
  let v = null;
  try {
    const i = await docker.getContainer(id).inspect();
    v = { id: id.slice(0, 12), name: String(i.Name || '').replace(/^\//, ''), service: i.Config?.Labels?.['com.docker.swarm.service.name'] || null };
  } catch { /* Container nicht (mehr) lokal */ }
  ctrCache.set(id, { at: Date.now(), v });
  return v;
}

/* -------------------------------- Haupt ------------------------------- */

const live = { at: 0, running: false, data: null };

function refreshSmi(root, docker) {
  if (live.running || Date.now() - live.at < SMI_TTL) return;
  live.running = true;
  (async () => {
    try {
      const image = await helperImage(docker);
      if (!image) throw new Error('Kein lokales Helfer-Image für nvidia-smi gefunden');
      const parsed = parseSmi(await runOnHost(docker, image, SMI_SCRIPT));
      for (const p of parsed.processes) p.container = p.pid ? await containerOfPid(root, docker, p.pid) : null;
      live.data = { ...parsed, ok: parsed.gpus.length > 0, at: new Date().toISOString() };
    } catch (e) {
      live.data = { gpus: [], processes: [], cuda: null, ok: false, error: e.message, at: new Date().toISOString() };
    } finally {
      live.at = Date.now(); live.running = false;
    }
  })();
}

/**
 * @returns {Promise<{devices:Array, driver:object, runtime:object, processes:Array, notes:string[]}>}
 */
export async function collectGpu({ root, docker, daemonJson }) {
  const found = await scanPci(root);
  if (!found.length) return { devices: [], notes: [] };
  const notes = [];
  const hasNvidia = found.some((d) => d.vendor === 'nvidia' && d.driver === 'nvidia');
  const smiOff = String(process.env.GPU_NVIDIA_SMI || '').toLowerCase() === 'off';

  let smi = null;
  if (hasNvidia && !smiOff) { refreshSmi(root, docker); smi = live.data; }
  const nvVersion = /(\d+\.\d+(?:\.\d+)?)\s/.exec(await readText(`${root}/proc/driver/nvidia/version`) || '')?.[1] || null;

  const devices = [];
  for (const d of found) {
    const dev = { slot: d.slot, vendor: d.vendor, vendorLabel: d.vendorLabel, name: d.name, pciId: d.pciId, driver: d.driver, uuid: d.uuid, integrated: d.integrated,
      index: null, vramTotal: null, vramUsed: null, util: null, temp: null, power: null, powerLimit: null, metrics: false };
    if (d.vendor === 'amd' && d.driver === 'amdgpu') {
      Object.assign(dev, await amdMetrics(d.dir), { metrics: true });
    } else if (d.vendor === 'nvidia' && smi?.ok) {
      const g = smi.gpus.find((x) => x.slot === d.slot) || smi.gpus.find((x) => x.uuid && x.uuid === d.uuid);
      if (g) Object.assign(dev, { name: withVendor('NVIDIA', g.name), uuid: g.uuid, index: g.index, vramTotal: g.vramTotal, vramUsed: g.vramUsed, util: g.util, temp: g.temp, power: g.power, powerLimit: g.powerLimit, metrics: true });
    }
    devices.push(dev);
  }
  devices.sort((a, b) => (a.index ?? 99) - (b.index ?? 99) || a.slot.localeCompare(b.slot));

  if (found.some((d) => d.vendor === 'nvidia' && d.driver !== 'nvidia')) {
    notes.push(`NVIDIA-GPU gefunden, aber der proprietäre Treiber ist nicht geladen (aktuell: ${found.find((d) => d.vendor === 'nvidia').driver || 'kein Treiber'}).`);
  } else if (hasNvidia && smiOff) {
    notes.push('Live-Werte für NVIDIA sind abgeschaltet (GPU_NVIDIA_SMI=off).');
  } else if (hasNvidia && !smi) {
    notes.push('NVIDIA-Live-Werte werden gerade zum ersten Mal ermittelt …');
  } else if (hasNvidia && !smi.ok) {
    notes.push(`nvidia-smi lieferte keine Werte: ${smi.error || 'keine Ausgabe'}`);
  }
  if (found.some((d) => d.vendor === 'amd' && d.driver !== 'amdgpu')) notes.push('AMD-GPU gefunden, aber der amdgpu-Treiber ist nicht geladen.');

  let runtimes = [];
  let defaultRuntime = null;
  try { const info = await docker.info(); runtimes = Object.keys(info.Runtimes || {}); defaultRuntime = info.DefaultRuntime || null; } catch { /* ignorieren */ }

  return {
    devices,
    driver: { nvidia: smi?.gpus?.[0]?.driverVersion || nvVersion, cuda: smi?.cuda || null, smi: Boolean(smi?.ok) },
    runtime: { nvidia: runtimes.includes('nvidia'), default: defaultRuntime },
    daemonGeneric: Array.isArray(daemonJson?.['node-generic-resources']) ? daemonJson['node-generic-resources'] : [],
    processes: smi?.processes || [],
    notes,
  };
}
