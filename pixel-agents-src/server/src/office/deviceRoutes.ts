/**
 * Pantalla externa (p. ej. una ESP32 con LCD táctil) en la red local: ve los
 * agentes y su estado y, al tocar uno, lo abre en el computador.
 *
 * Es un servidor HTTP APARTE y mínimo, nunca el de la oficina: el de la oficina
 * lleva la terminal (una shell) y solo escucha en 127.0.0.1. Este solo expone
 * dos rutas, pide una clave propia (cabecera `X-Cubicle-Key`) y está apagado
 * hasta que `oficina/dispositivo.json` tenga `"enabled": true`.
 *
 *   GET  /device/agents          → { agents: [{ id, name, room, color, status, pokemon?, sprite? }] }
 *   GET  /device/sprite/:n       → sprite animado del Pokémon n, listo para dibujar (deviceSprites.ts)
 *   GET  /device/rest-bg      → fondo de la vista de reposo, 480x320 en RGB565 (deviceRestBg.ts)
 *   GET  /device/summary      → hora, idioma, prompts de hoy y consumo de la semana y de Fable (reposo)
 *   POST /device/evolved {"id": n, "stage": s} → la pantalla ya animó esa evolución
 *   POST /device/open  {"id": n} → la webview abre ese agente y el navegador pasa al frente
 *                                  (con las sesiones en la app de Claude: se abre allí, sessionHost.ts)
 *
 * Responder desde la pantalla (solo con `"voice": true` en dispositivo.json y las sesiones en la
 * app de Claude; apagado por defecto porque deja mandar prompts a los agentes desde la red local):
 *   GET  /device/brief?id=n      → resumen ejecutivo de la última respuesta: { state, need?, summary? }
 *   POST /device/voice           → cuerpo = WAV dictado; devuelve { text } (whisper, en local)
 *   POST /device/prompt {"id": n, "text": "..."} → lo escribe en su conversación (appPrompt.ts)
 *
 * "Te necesita" (terminó o pregunta y aún no lo has mirado) lo decide la webview: lo
 * sube con PUT /api/device/attention (servidor de la oficina, con token) y aquí se marca.
 */
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

import { promptDaysByAgent } from '../agentPromptDays.js';
import type { AgentStateStore } from '../agentStateStore.js';
import { readConfig } from '../configPersistence.js';
import type { HttpServerOptions } from '../httpServer.js';
import { activityFile, officeDir } from '../officePaths.js';
import { sendPromptToClaudeApp, transcriptOf } from './appPrompt.js';
import { restBackground, restBgVersion } from './deviceRestBg.js';
import { spriteFor } from './deviceSprites.js';
import { BriefCache, transcribe, VOICE_MAX_BYTES, voiceConfig } from './deviceVoice.js';
import { getOfficeLang } from './language.js';
import { getSessionHost, openInClaudeApp, sessionIdFor } from './sessionHost.js';
import { bearerAuth } from './shared.js';
import type { AgentSkin } from './skinRoutes.js';
import { markEvolved, resolveSkin } from './skinRoutes.js';
import { accountUsage } from './statsRoutes.js';

export const DEVICE_PORT_DEFAULT = 3101;
/** Color de una sala sin color propio (gris neutro). */
// eslint-disable-next-line pixel-agents/no-inline-colors -- color de datos (salas), no de la UI
const ROOM_COLOR_FALLBACK = '#888888';

interface DeviceConfig {
  enabled: boolean;
  key: string;
  port: number;
  /** Responder a los agentes desde la pantalla (resumen, dictado y envío). Apagado por defecto. */
  voice: boolean;
  /** Idioma en que dictas y en que se escribe el resumen (código de dos letras) o 'auto': no tiene por qué ser el de la interfaz. */
  voiceLang: string;
}

export type DeviceStatus = 'working' | 'permission' | 'question' | 'idle';

export interface DeviceAgent {
  id: number;
  name: string;
  room: string;
  color: string;
  status: DeviceStatus;
  pokemon?: string;
  /** Id del Pokémon: la placa pide su sprite a /device/sprite/:id. */
  sprite?: number;
  /** Seleccionado en la oficina. */
  selected?: boolean;
  /** Desde cuándo está en ese estado (segundos epoch): la pantalla muestra cuánto lleva esperando. */
  since: number;
  /** Experiencia (tema Pokémon): nivel, avance dentro del nivel (0-100) y prompts que faltan para evolucionar. */
  level?: number;
  xp?: number;
  left?: number;
  /** Evolución pendiente de mostrar: la pantalla la anima y la confirma con POST /device/evolved. */
  evolve?: { to: number; toName: string; stage: number; prompts: number };
}

/** Campos de experiencia de un agente para la pantalla. */
export function xpFields(p: Pick<AgentSkin, 'level' | 'xp' | 'levelXp' | 'nextXp' | 'toNext' | 'prompts' | 'evolving'>): Pick<DeviceAgent, 'level' | 'xp' | 'left' | 'evolve'> {
  const span = p.nextXp - p.levelXp;
  return {
    level: p.level,
    xp: span > 0 ? Math.max(0, Math.min(100, Math.round(((p.xp - p.levelXp) / span) * 100))) : 100,
    ...(p.toNext ? { left: p.toNext.prompts } : {}),
    ...(p.evolving ? { evolve: { to: p.evolving.toId, toName: p.evolving.toName, stage: p.evolving.stage, prompts: p.prompts } } : {}),
  };
}

/** Agentes que la oficina muestra como "Te necesita" (pendientes de mirar). */
let attention = new Set<number>();
/** Agente seleccionado en la oficina (la pantalla lo resalta). */
let selectedId: number | null = null;
export function setDeviceAttention(ids: number[], selected: number | null = null): void {
  attention = new Set(ids.filter((n) => Number.isInteger(n)));
  selectedId = selected;
}

/** Estado para la pantalla: el del agente y, si está libre pero pendiente de mirar, "Te necesita". */
export function effectiveStatus(status: DeviceStatus, id: number, pending: ReadonlySet<number> = attention): DeviceStatus {
  return status === 'idle' && pending.has(id) ? 'question' : status;
}

/** PUT /api/device/attention {ids, selected}: la webview sube sus pendientes y el seleccionado. */
export function registerDeviceRoutes(app: FastifyInstance, options: HttpServerOptions): void {
  app.put<{ Body: { ids?: unknown; selected?: unknown } }>('/api/device/attention', { preHandler: bearerAuth(options.token) }, async (request, reply) => {
    const ids = Array.isArray(request.body?.ids) ? (request.body.ids as unknown[]).filter((n): n is number => typeof n === 'number') : [];
    const sel = request.body?.selected;
    setDeviceAttention(ids, typeof sel === 'number' ? sel : null);
    return reply.send({ ok: true });
  });
}

const configFile = (): string => path.join(officeDir(), 'dispositivo.json');

/** Lee la config; si está activada y sin clave, genera una y la guarda. */
export function readDeviceConfig(): DeviceConfig | null {
  let raw: Partial<DeviceConfig>;
  try {
    raw = JSON.parse(fs.readFileSync(configFile(), 'utf8')) as Partial<DeviceConfig>;
  } catch {
    return null;
  }
  if (raw.enabled !== true) return null;
  const cfg: DeviceConfig = {
    enabled: true,
    key: typeof raw.key === 'string' && raw.key.length >= 16 ? raw.key : crypto.randomBytes(16).toString('hex'),
    port: Number.isInteger(raw.port) ? (raw.port as number) : DEVICE_PORT_DEFAULT,
    voice: raw.voice === true,
    voiceLang: typeof raw.voiceLang === 'string' && /^[a-z]{2}$/.test(raw.voiceLang) ? raw.voiceLang : 'auto',
  };
  if (cfg.key !== raw.key || cfg.port !== raw.port) fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
  return cfg;
}

/** Comparación en tiempo constante de la clave. */
export function keyMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Estado de cada agente tal como lo ve la oficina: se deduce de los mismos mensajes
 * que recibe la webview (sin mensajes aún = Libre, como el punto vacío de la ficha).
 * Leer `isWaiting` del agente no sirve: al reanudar vale false y salían todos "Trabajando".
 */
export class DeviceStatusTracker {
  private readonly statuses = new Map<number, DeviceStatus>();
  private readonly sinceMs = new Map<number, number>();
  private readonly startedAt = Date.now();
  /**
   * Terminaron un turno y nadie los ha atendido aún (ver `isPending`): nombre del Directorio →
   * desde cuándo (ms). Por nombre y guardado en disco: los ids cambian en cada arranque y, solo
   * en memoria, un reinicio de la oficina borraba todos los pendientes.
   */
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly nameOf: (id: number) => string | undefined = () => undefined,
    private readonly file?: string,
  ) {
    if (!file) return;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [name, at] of Object.entries(saved)) if (typeof at === 'number') this.pending.set(name, at);
    } catch {
      /* sin pendientes guardados */
    }
  }

  /** Clave de un agente: su Directorio; sin él, su id (no se guarda). */
  private key(id: number): string {
    return this.nameOf(id) ?? `#${id}`;
  }

  private save(): void {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries([...this.pending].filter(([k]) => !k.startsWith('#'))), null, 2));
    } catch {
      /* se reintenta en el próximo cambio */
    }
  }

  private set(id: number, status: DeviceStatus): void {
    if (this.statuses.get(id) === status) return;
    const before = this.statuses.get(id);
    if (status === 'idle' && (before === 'working' || before === 'permission')) {
      this.pending.set(this.key(id), Date.now());
      this.save();
      if (this.file) console.log(`[Cubicle] Pantalla: ${this.key(id)} queda pendiente (terminó su turno)`);
    } else if (status !== 'idle' && this.pending.delete(this.key(id))) {
      this.save();
      if (this.file) console.log(`[Cubicle] Pantalla: ${this.key(id)} deja de estar pendiente (volvió a trabajar)`);
    }
    this.statuses.set(id, status);
    this.sinceMs.set(id, Date.now());
  }

  /** Segundos epoch desde que el agente está en su estado actual. */
  since(id: number): number {
    return Math.floor((this.sinceMs.get(id) ?? this.startedAt) / 1000);
  }

  onMessage(m: Record<string, unknown>): void {
    const id = m.id;
    if (typeof id !== 'number') return;
    switch (m.type) {
      case 'agentStatus':
        if (m.status === 'active') this.set(id, 'working');
        else if (m.status === 'waiting') this.set(id, 'idle');
        break;
      case 'agentToolStart':
        if (m.runInBackground !== true) this.set(id, m.permissionActive === true ? 'permission' : 'working');
        break;
      case 'agentToolPermission':
        this.set(id, 'permission');
        break;
      case 'agentToolPermissionClear':
        if (this.statuses.get(id) === 'permission') this.set(id, 'working');
        break;
      case 'agentClosed':
        this.statuses.delete(id);
        this.sinceMs.delete(id);
        // El pendiente de un Directorio sobrevive a que su sesión deje de observarse.
        this.pending.delete(`#${id}`);
        break;
    }
  }

  get(id: number): DeviceStatus {
    return this.statuses.get(id) ?? 'idle';
  }

  /**
   * Terminó y sigue sin atender: lo está hasta que vuelve a trabajar (le escribiste) o se abre
   * desde la pantalla. Con las sesiones en la app de Claude la webview no sabe qué has mirado,
   * así que "Te necesita" sale de aquí.
   */
  isPending(id: number): boolean {
    return this.pending.has(this.key(id));
  }

  isPendingName(name: string): boolean {
    return this.pending.has(name);
  }

  /** Segundos epoch desde que ese Directorio espera, o undefined. */
  pendingSince(name: string): number | undefined {
    const at = this.pending.get(name);
    return at === undefined ? undefined : Math.floor(at / 1000);
  }

  attended(id: number): void {
    if (this.pending.delete(this.key(id))) this.save();
  }

  attendedName(name: string): void {
    if (!this.pending.delete(name)) return;
    this.save();
    if (this.file) console.log(`[Cubicle] Pantalla: ${name} deja de estar pendiente (abierto desde la pantalla)`);
  }
}

function rooms(): Map<string, string> {
  try {
    const of = JSON.parse(fs.readFileSync(path.join(officeDir(), 'oficinas.json'), 'utf8')) as { salas?: Array<{ label: string; color?: string }> };
    return new Map((of.salas ?? []).map((s) => [s.label, s.color ?? ROOM_COLOR_FALLBACK]));
  } catch {
    return new Map();
  }
}

const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Resumen para la pantalla en reposo. Porcentajes CONSUMIDOS; null = sin dato. */
/** Lienzo de la pantalla (apaisada). */
const REST_BG_W = 480;
const REST_BG_H = 320;

export function deviceSummary(): { epoch: number; tz: number; date: string; lang: string; promptsToday: number; week: number | null; weekAt: number; fable: number | null; bg: number } {
  const now = new Date();
  const lang = getOfficeLang();
  usageByAgent();
  const u = accountUsage();
  const fableLeftPct = u?.fable.remaining;
  return {
    // Versión del fondo de reposo (0 = no hay): la placa lo vuelve a pedir si cambia.
    bg: restBgVersion(),
    epoch: Math.floor(now.getTime() / 1000),
    tz: -now.getTimezoneOffset() * 60,
    date: now.toLocaleDateString(lang === 'es' ? 'es' : 'en', { weekday: 'long', day: 'numeric', month: 'long' }),
    lang,
    promptsToday: usageCache?.today ?? 0,
    week: u?.weekUsed ?? null,
    // Cuándo se midió (epoch s; 0 = sin dato): la placa avisa si el dato es viejo.
    weekAt: u?.at ?? 0,
    fable: typeof fableLeftPct === 'number' ? 100 - fableLeftPct : null,
  };
}

/** Uso de cada agente: prompts de los últimos 30 días y en total. */
export interface Usage {
  recent: number;
  total: number;
}
const USAGE_TTL_MS = 60_000;
const RECENT_DAYS = 30;
let usageCache: { at: number; usage: Map<string, Usage>; today: number } | null = null;

function usageByAgent(): Map<string, Usage> {
  if (usageCache && Date.now() - usageCache.at < USAGE_TTL_MS) return usageCache.usage;
  const usage = new Map<string, Usage>();
  let today = 0;
  try {
    const todayKey = localDay(new Date());
    const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10);
    const days = promptDaysByAgent(readConfig().directories, activityFile());
    for (const [name, byDay] of Object.entries(days)) {
      let recent = 0;
      let total = 0;
      for (const [day, n] of Object.entries(byDay)) {
        total += n;
        if (day >= since) recent += n;
        if (day === todayKey) today += n;
      }
      usage.set(name, { recent, total });
    }
  } catch {
    /* sin actividad: todos a cero */
  }
  usageCache = { at: Date.now(), usage, today };
  return usage;
}

/**
 * Orden de la pantalla: salas de más a menos usadas (prompts recientes y luego totales)
 * y, dentro de cada sala, sus agentes igual; los agentes de una sala quedan juntos.
 */
export function sortByUsage<T extends { name: string; room: string }>(list: T[], usage: Map<string, Usage>): T[] {
  const zero: Usage = { recent: 0, total: 0 };
  const rooms = new Map<string, Usage>();
  for (const a of list) {
    const u = usage.get(a.name) ?? zero;
    const r = rooms.get(a.room) ?? { recent: 0, total: 0 };
    rooms.set(a.room, { recent: r.recent + u.recent, total: r.total + u.total });
  }
  const cmp = (x: Usage, y: Usage) => y.recent - x.recent || y.total - x.total;
  return [...list].sort(
    (a, b) =>
      cmp(rooms.get(a.room) ?? zero, rooms.get(b.room) ?? zero) ||
      a.room.localeCompare(b.room) ||
      cmp(usage.get(a.name) ?? zero, usage.get(b.name) ?? zero) ||
      a.name.localeCompare(b.name),
  );
}

/** Con las sesiones en la app de Claude, cada Directorio tiene un id fijo en la pantalla (base + su posición). */
const APP_ID_BASE = 100_000;

/** Nombre del Directorio de un id de pantalla en modo app, o null. */
export function directoryForDeviceId(id: number): string | null {
  return readConfig().directories[id - APP_ID_BASE]?.name ?? null;
}

/**
 * Agentes con nombre (uno por Directorio: el de id más bajo), agrupados por sala y ordenados por uso.
 * Con las sesiones en la app de Claude salen TODOS los Directorios, con id fijo: una sesión de la app
 * solo existe para la oficina mientras trabaja, y la pantalla debe poder abrir también las quietas.
 */
export function listDeviceAgents(store: AgentStateStore, tracker: DeviceStatusTracker, areaOf: (name: string) => string | undefined): DeviceAgent[] {
  const colors = rooms();
  let pokemon: Record<string, AgentSkin> = {};
  try {
    const skin = resolveSkin();
    if (skin.theme !== 'classic') pokemon = skin.agents;
  } catch {
    /* sin skin */
  }
  const live = new Map<string, number>();
  for (const a of store.values()) {
    const name = a.directoryName;
    if (name && (live.get(name) ?? Infinity) > a.id) live.set(name, a.id);
  }
  const inApp = getSessionHost() === 'claude-app';
  const names = inApp ? readConfig().directories.map((d, i) => ({ name: d.name, id: APP_ID_BASE + i })) : [...live].map(([name, id]) => ({ name, id }));
  const list = names.map(({ name, id }): DeviceAgent => {
    const liveId = live.get(name);
    const room = areaOf(name) ?? '';
    const pend = inApp && tracker.isPendingName(name);
    return {
      id,
      name,
      room,
      color: colors.get(room) ?? ROOM_COLOR_FALLBACK,
      // En modo app el pendiente va por Directorio: sigue ahí aunque su sesión ya no se observe.
      status: liveId === undefined ? (pend ? 'question' : 'idle') : effectiveStatus(tracker.get(liveId), liveId, pend ? new Set([...attention, liveId]) : attention),
      since: (pend ? tracker.pendingSince(name) : undefined) ?? tracker.since(liveId ?? id),
      ...(pokemon[name] ? { pokemon: pokemon[name].name, sprite: pokemon[name].id, ...xpFields(pokemon[name]) } : {}),
      ...(liveId !== undefined && liveId === selectedId ? { selected: true } : {}),
    };
  });
  return sortByUsage(list, usageByAgent());
}

/** macOS: pone al frente la pestaña de Cubicle en Chrome (o lo abre en el navegador). */
function raiseBrowser(officePort: number): void {
  // OFICINA_NO_RAISE=1 en pruebas: no tocar el navegador del usuario.
  if (process.platform !== 'darwin' || process.env.OFICINA_NO_RAISE === '1') return;
  const script = `
    set found to false
    if application "Google Chrome" is running then
      tell application "Google Chrome"
        repeat with w in windows
          set i to 0
          repeat with t in tabs of w
            set i to i + 1
            if (URL of t contains "127.0.0.1:${officePort}") or (URL of t contains "localhost:${officePort}") then
              set active tab index of w to i
              set index of w to 1
              activate
              set found to true
              exit repeat
            end if
          end repeat
          if found then exit repeat
        end repeat
      end tell
    end if
    return found`;
  execFile('osascript', ['-e', script], { timeout: 5000 }, (err, stdout) => {
    if (err || stdout.trim() !== 'true') execFile('open', [`http://127.0.0.1:${officePort}/`], () => undefined);
  });
}

/** Cuerpo binario (el WAV dictado), con tope de tamaño. null si se pasa. */
function readBinary(req: http.IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) over = true;
      else chunks.push(c);
    });
    req.on('end', () => resolve(over ? null : Buffer.concat(chunks)));
    req.on('error', () => resolve(null));
  });
}

function readBody(req: http.IncomingMessage, max = 4096): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString();
      if (body.length > max) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', () => resolve(''));
  });
}

/** Arranca el servidor de la pantalla si está activado. Devuelve el servidor o null. */
export function startDeviceServer(store: AgentStateStore, officePort: number, areaOf: (name: string) => string | undefined): http.Server | null {
  const cfg = readDeviceConfig();
  if (!cfg) return null;
  const tracker = new DeviceStatusTracker((id) => store.get(id)?.directoryName, path.join(officeDir(), 'pendientes.json'));
  store.on('broadcast', (m: Record<string, unknown>) => tracker.onMessage(m));
  const briefs = new BriefCache();
  // Responder desde la pantalla: activado, con las sesiones en la app de Claude y con whisper instalado.
  const voiceOn = (): boolean => cfg.voice && getSessionHost() === 'claude-app' && process.platform === 'darwin' && voiceConfig() !== null;
  /** Directorio, conversación y si está a mitad de un turno, para un id de la pantalla. */
  const resolveAgent = (id: number): { name: string; sessionId: string | null; working: boolean } | null => {
    if (!Number.isInteger(id)) return null;
    const name = directoryForDeviceId(id) ?? store.get(id)?.directoryName;
    if (!name) return null;
    const live = [...store.values()].filter((a) => a.directoryName === name);
    const sessionId = sessionIdFor(store, name);
    // Solo cuenta el turno de ESA conversación: una bifurcación trabajando en la misma carpeta no la ocupa.
    const mine = live.filter((a) => a.sessionId === sessionId);
    return { name, sessionId, working: (mine.length ? mine : live).some((a) => tracker.get(a.id) !== 'idle') };
  };
  const send = (res: http.ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      if (!keyMatches(req.headers['x-cubicle-key'], cfg.key)) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && req.url === '/device/agents') {
        // `voice`: la pantalla ofrece la vista del agente (resumen y responder) solo si se puede usar.
        return send(res, 200, { agents: listDeviceAgents(store, tracker, areaOf), voice: voiceOn() });
      }
      if (req.url?.startsWith('/device/brief') || req.url === '/device/voice' || req.url === '/device/prompt') {
        if (!voiceOn()) return send(res, 403, { error: 'voice disabled' });
        if (req.method === 'GET' && req.url.startsWith('/device/brief?')) {
          const target = resolveAgent(Number(new URL(req.url, 'http://x').searchParams.get('id')));
          if (!target?.sessionId) return send(res, 404, { error: 'agent not found' });
          // El resumen va en el idioma en que dictas (el del contenido), no en el de la interfaz.
          const b = briefs.get(target.sessionId, transcriptOf(target.sessionId), cfg.voiceLang === 'auto' ? getOfficeLang() : cfg.voiceLang);
          return send(res, 200, b.state === 'ready' ? { state: 'ready', ...b.brief } : { state: b.state });
        }
        if (req.method === 'POST' && req.url === '/device/voice') {
          const wav = await readBinary(req, VOICE_MAX_BYTES);
          const text = wav ? await transcribe(wav, cfg.voiceLang) : null;
          if (text === null) return send(res, wav ? 500 : 413, { error: wav ? 'transcription failed' : 'too large' });
          return send(res, 200, { text });
        }
        if (req.method === 'POST' && req.url === '/device/prompt') {
          let body: { id?: unknown; text?: unknown } = {};
          try {
            body = JSON.parse(await readBody(req, 16_384)) as typeof body;
          } catch {
            /* cuerpo no válido */
          }
          const target = typeof body.id === 'number' ? resolveAgent(body.id) : null;
          if (!target?.sessionId) return send(res, 404, { error: 'agent not found' });
          const result = await sendPromptToClaudeApp(target.sessionId, body.text, target.working);
          console.log(`[Cubicle] Pantalla: prompt dictado a ${target.name}: ${result.ok ? (result.queued ? 'en cola' : 'enviado') : `no enviado (${result.reason})`}`);
          if (result.ok) tracker.attendedName(target.name);
          return send(res, result.ok ? 200 : 409, result);
        }
        return send(res, 404, { error: 'not found' });
      }
      const sprite = req.method === 'GET' ? /^\/device\/sprite\/(\d+)$/.exec(req.url ?? '') : null;
      if (sprite) {
        const id = Number(sprite[1]);
        // El de un agente o la forma a la que está por evolucionar.
        const skins = Object.values(resolveSkin().agents);
        const url = skins.find((a) => a.id === id)?.sprite ?? skins.find((a) => a.evolving?.toId === id)?.evolving?.to;
        const data = url ? await spriteFor(url) : null;
        if (!data) return send(res, 404, { error: 'sprite not found' });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'max-age=86400' });
        return res.end(data);
      }
      if (req.method === 'GET' && req.url === '/device/summary') return send(res, 200, deviceSummary());
      if (req.method === 'GET' && (req.url === '/device/rest-bg' || req.url?.startsWith('/device/rest-bg?'))) {
        // ?skip=n: la n-ésima siguiente a la que toca (toques en la vista de reposo).
        const skip = Number(new URL(req.url, 'http://x').searchParams.get('skip') ?? 0);
        const data = restBackground(REST_BG_W, REST_BG_H, Number.isInteger(skip) && skip > 0 && skip < 10000 ? skip : 0);
        if (!data) return send(res, 404, { error: 'no background' });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length });
        return res.end(data);
      }
      if (req.method === 'POST' && req.url === '/device/evolved') {
        // La pantalla ya mostró la evolución: el agente pasa a su nueva forma.
        let body: { id?: unknown; stage?: unknown } = {};
        try {
          body = JSON.parse(await readBody(req)) as typeof body;
        } catch {
          /* cuerpo no válido */
        }
        const name = typeof body.id === 'number' ? (store.get(body.id)?.directoryName ?? directoryForDeviceId(body.id)) : null;
        if (!name || typeof body.stage !== 'number' || !Number.isInteger(body.stage) || body.stage < 1 || body.stage > 3) return send(res, 400, { error: 'bad request' });
        // Solo confirma una evolución que de verdad está pendiente.
        if (resolveSkin().agents[name]?.evolving?.stage !== body.stage) return send(res, 409, { error: 'no pending evolution' });
        markEvolved(name, body.stage);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && req.url === '/device/open') {
        let id: unknown;
        try {
          id = (JSON.parse(await readBody(req)) as { id?: unknown }).id;
        } catch {
          id = undefined;
        }
        if (typeof id === 'number' && getSessionHost() === 'claude-app') {
          // Sesiones en la app de Claude: abrir el agente = abrir su conversación allí.
          const name = directoryForDeviceId(id) ?? store.get(id)?.directoryName;
          const sessionId = name ? sessionIdFor(store, name) : null;
          if (!sessionId || !openInClaudeApp(sessionId)) return send(res, 404, { error: 'agent not found' });
          if (name) tracker.attendedName(name);
          return send(res, 200, { ok: true });
        }
        if (typeof id !== 'number' || !store.has(id)) return send(res, 404, { error: 'agent not found' });
        store.broadcast({ type: 'deviceOpenAgent', id });
        raiseBrowser(officePort);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    })().catch((e) => {
      // Un fallo al atender a la pantalla nunca debe tumbar la oficina.
      console.error('[Cubicle] Pantalla externa: fallo al atender', req.url, e);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    });
  });
  server.on('error', (e) => console.error(`[Cubicle] Pantalla externa: no se pudo abrir el puerto ${cfg.port}: ${e.message}`));
  server.listen(cfg.port, '0.0.0.0', () => console.log(`[Cubicle] Pantalla externa escuchando en el puerto ${cfg.port}`));
  return server;
}
