import { spawnSync } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import type { RobloxWindowInfo } from "./windows-screenshot.js";

// WM_CLASS: Wine/Proton "robloxplayerbeta.exe", Continuum's patched Wine "continuum-roblox", Sober "sober".
const ROBLOX_CLASS = /robloxplayerbeta|continuum-roblox|sober/i;

interface XDisplay {
  socketPath: string;
  display: string;
  xauthority?: string;
}

// Background services often start without DISPLAY/XAUTHORITY, so fall back to this user's X socket and auth file.
export function resolveXDisplay(env: NodeJS.ProcessEnv = process.env): XDisplay | null {
  let display = env.DISPLAY;
  if (!display) {
    const uid = os.userInfo().uid;
    const sockets = safeReaddir("/tmp/.X11-unix").filter((name) => /^X\d+$/.test(name));
    const owned = sockets.find((name) => {
      try { return fs.statSync(path.join("/tmp/.X11-unix", name)).uid === uid; } catch { return false; }
    });
    const pick = owned ?? sockets[0];
    if (!pick) return null;
    display = ":" + pick.slice(1);
  }
  const match = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display);
  if (!match) return null; // shortcut: TCP displays (host:N) unsupported, add when someone runs Roblox over remote X.
  let xauthority = env.XAUTHORITY;
  if (!xauthority) {
    const runDir = `/run/user/${os.userInfo().uid}`;
    const candidate = safeReaddir(runDir).find((name) => name.startsWith("xauth_"));
    xauthority = candidate ? path.join(runDir, candidate) : path.join(os.homedir(), ".Xauthority");
  }
  return { socketPath: `/tmp/.X11-unix/X${match[1]}`, display: `:${match[1]}`, xauthority };
}

function safeReaddir(dir: string): string[] {
  try { return fs.readdirSync(dir); } catch { return []; }
}

export function parseXauthority(buf: Buffer, displayNumber: string): Buffer | null {
  let offset = 0;
  const readField = (): Buffer => {
    const len = buf.readUInt16BE(offset);
    const field = buf.subarray(offset + 2, offset + 2 + len);
    offset += 2 + len;
    return field;
  };
  while (offset + 2 <= buf.length) {
    try {
      offset += 2; // family
      readField(); // address
      const number = readField().toString();
      const name = readField().toString();
      const data = readField();
      if (name === "MIT-MAGIC-COOKIE-1" && (number === displayNumber || number === "")) return data;
    } catch {
      return null;
    }
  }
  return null;
}

const pad4 = (n: number) => (4 - (n % 4)) % 4;

class X11Connection {
  private buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private closed: Error | null = null;
  root = 0;

  private constructor(private socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.waiter?.();
    });
    const fail = (err?: Error) => {
      this.closed = err ?? new Error("X11 connection closed");
      this.waiter?.();
    };
    socket.on("error", fail);
    socket.on("close", () => fail());
  }

  static async open(target: XDisplay, timeoutMs = 5000): Promise<X11Connection> {
    const socket = net.createConnection(target.socketPath);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("X11 connection timed out")));
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const conn = new X11Connection(socket);

    let cookie: Buffer | null = null;
    try {
      if (target.xauthority) cookie = parseXauthority(fs.readFileSync(target.xauthority), target.display.slice(1));
    } catch { /* fall back to no auth */ }
    const authName = cookie ? Buffer.from("MIT-MAGIC-COOKIE-1") : Buffer.alloc(0);
    const authData = cookie ?? Buffer.alloc(0);
    const header = Buffer.alloc(12);
    header.write("l", 0); // little-endian
    header.writeUInt16LE(11, 2);
    header.writeUInt16LE(0, 4);
    header.writeUInt16LE(authName.length, 6);
    header.writeUInt16LE(authData.length, 8);
    socket.write(Buffer.concat([
      header, authName, Buffer.alloc(pad4(authName.length)), authData, Buffer.alloc(pad4(authData.length)),
    ]));

    const head = await conn.read(8);
    const extra = await conn.read(head.readUInt16LE(6) * 4);
    if (head[0] !== 1) {
      const reason = extra.subarray(0, head[1]).toString();
      conn.close();
      throw new Error(`X11 connection refused: ${reason || "authentication failed"}`);
    }
    const vendorLen = extra.readUInt16LE(16);
    const formatCount = extra[21]!;
    conn.root = extra.readUInt32LE(32 + vendorLen + pad4(vendorLen) + formatCount * 8);
    return conn;
  }

  private async read(n: number): Promise<Buffer> {
    while (this.buffer.length < n) {
      if (this.closed) throw this.closed;
      await new Promise<void>((resolve) => { this.waiter = resolve; });
      this.waiter = null;
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  // Requests are sent one at a time, so the next non-event packet is this request's reply or error.
  private async request(packet: Buffer): Promise<Buffer | null> {
    this.socket.write(packet);
    for (;;) {
      const head = await this.read(32);
      if (head[0] === 0) return null; // X error (e.g. window vanished)
      if (head[0] === 1) return Buffer.concat([head, await this.read(head.readUInt32LE(4) * 4)]);
      // ignore events
    }
  }

  async internAtom(name: string): Promise<number> {
    const nameBuf = Buffer.from(name);
    const packet = Buffer.alloc(8 + nameBuf.length + pad4(nameBuf.length));
    packet[0] = 16;
    packet[1] = 0;
    packet.writeUInt16LE(packet.length / 4, 2);
    packet.writeUInt16LE(nameBuf.length, 4);
    nameBuf.copy(packet, 8);
    const reply = await this.request(packet);
    return reply ? reply.readUInt32LE(8) : 0;
  }

  async getProperty(window: number, property: number): Promise<{ format: number; data: Buffer } | null> {
    const packet = Buffer.alloc(24);
    packet[0] = 20;
    packet.writeUInt16LE(6, 2);
    packet.writeUInt32LE(window, 4);
    packet.writeUInt32LE(property, 8);
    packet.writeUInt32LE(0, 12); // AnyPropertyType
    packet.writeUInt32LE(0, 16);
    packet.writeUInt32LE(4096, 20);
    const reply = await this.request(packet);
    if (!reply || reply.readUInt32LE(8) === 0) return null;
    const format = reply[1]!;
    const byteLen = reply.readUInt32LE(16) * (format / 8);
    return { format, data: reply.subarray(32, 32 + byteLen) };
  }

  close(): void {
    this.socket.destroy();
  }
}

export async function enumRobloxWindowsX11(): Promise<RobloxWindowInfo[]> {
  const target = resolveXDisplay();
  if (!target) return [];
  const conn = await X11Connection.open(target);
  try {
    const atoms: number[] = [];
    for (const name of ["_NET_CLIENT_LIST", "_NET_WM_PID", "WM_CLASS", "_NET_WM_NAME", "WM_NAME"]) {
      atoms.push(await conn.internAtom(name));
    }
    const [clientList, wmPid, wmClass, netWmName, wmName] = atoms as [number, number, number, number, number];
    const list = await conn.getProperty(conn.root, clientList);
    if (!list) return [];

    const found: RobloxWindowInfo[] = [];
    for (let i = 0; i + 4 <= list.data.length; i += 4) {
      const win = list.data.readUInt32LE(i);
      const cls = await conn.getProperty(win, wmClass);
      if (!cls || !ROBLOX_CLASS.test(cls.data.toString("latin1"))) continue;
      const title = ((await conn.getProperty(win, netWmName)) ?? (await conn.getProperty(win, wmName)))?.data.toString("utf8") ?? "";
      if (!title) continue;
      const pidProp = await conn.getProperty(win, wmPid);
      found.push({
        pid: pidProp && pidProp.data.length >= 4 ? pidProp.data.readUInt32LE(0) : 0,
        hwnd: "0x" + win.toString(16),
        title,
      });
    }
    return found;
  } finally {
    conn.close();
  }
}

// ffmpeg turns any input (an X11 window, a PNG) into a downscaled JPEG on stdout.
function ffmpegJpeg(inputArgs: string[], maxWidth: number, jpegQuality: number, env: NodeJS.ProcessEnv = process.env): string {
  // ffmpeg mjpeg qscale: 2 (best) .. 31 (worst).
  const qscale = Math.round(2 + ((100 - jpegQuality) * 29) / 100);
  const result = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    ...inputArgs,
    "-frames:v", "1",
    "-vf", `scale='min(iw,${maxWidth})':-2:flags=bicubic`,
    "-pix_fmt", "yuvj420p", "-q:v", String(qscale),
    "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
  ], { env, maxBuffer: 64 * 1024 * 1024, timeout: 15000 });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? "ffmpeg is required for screenshots on Linux but was not found on PATH" : result.error.message);
  }
  if (result.status !== 0 || result.stdout.length === 0) {
    const stderr = result.stderr.toString().trim();
    // X11 BadMatch (error_code 8) on GetImage means the window is not viewable.
    if (/error_code:8\b/.test(stderr)) {
      throw new Error("The Roblox window is not viewable. Un-minimize it and switch to its virtual desktop, then retry.");
    }
    throw new Error(`ffmpeg capture failed: ${stderr || `exit ${result.status}`}`);
  }
  return result.stdout.toString("base64");
}

export function captureWindowX11(windowId: string, maxWidth: number, jpegQuality: number): string {
  const target = resolveXDisplay();
  if (!target) throw new Error("No X11 display found");
  return ffmpegJpeg(
    ["-f", "x11grab", "-draw_mouse", "0", "-window_id", windowId, "-i", target.display],
    maxWidth,
    jpegQuality,
    { ...process.env, DISPLAY: target.display, ...(target.xauthority ? { XAUTHORITY: target.xauthority } : {}) },
  );
}

// Native Wayland windows (KDE Plasma): KWin's KRunner window search finds and focuses them over D-Bus,
// and Spectacle (already authorized for KWin screenshots) captures the active window without a prompt.
export const KWIN_HANDLE_PREFIX = "kwin:";

function gdbus(objectPath: string, method: string, ...args: string[]): string {
  const result = spawnSync("gdbus", ["call", "--session", "--dest", "org.kde.KWin", "--object-path", objectPath, "--method", method, ...args], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || "gdbus call failed");
  return result.stdout;
}

// gdbus prints GVariant text; strings use '...' or "..." with backslash escapes.
export function gvariantField(text: string, key: string): string | undefined {
  const match = new RegExp(`'${key}': <(?:'((?:\\\\.|[^'\\\\])*)'|"((?:\\\\.|[^"\\\\])*)"|([^>]*))>`).exec(text);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  return raw.replace(/\\(.)/g, "$1");
}

export function enumRobloxWindowsKWin(): RobloxWindowInfo[] {
  const uuids = new Set<string>();
  for (const query of ["roblox", "sober"]) {
    for (const m of gdbus("/WindowsRunner", "org.kde.krunner1.Match", query).matchAll(/'0_(\{[0-9a-f-]+\})'/gi)) uuids.add(m[1]!);
  }
  const found: RobloxWindowInfo[] = [];
  for (const uuid of uuids) {
    let info: string;
    try { info = gdbus("/KWin", "org.kde.KWin.getWindowInfo", uuid); } catch { continue; }
    const title = gvariantField(info, "caption") ?? "";
    const classes = ["resourceClass", "resourceName", "desktopFile"].map((k) => gvariantField(info, k) ?? "").join(" ");
    if (!ROBLOX_CLASS.test(classes) && title !== "Roblox") continue;
    found.push({ pid: Number(gvariantField(info, "pid")) || 0, hwnd: KWIN_HANDLE_PREFIX + uuid, title });
  }
  return found;
}

export async function captureWindowKWin(handle: string, maxWidth: number, jpegQuality: number): Promise<string> {
  const uuid = handle.slice(KWIN_HANDLE_PREFIX.length);
  gdbus("/WindowsRunner", "org.kde.krunner1.Run", `0_${uuid}`, ""); // focus (and un-minimize) the window
  await new Promise((resolve) => setTimeout(resolve, 400));
  const pngPath = path.join(os.tmpdir(), `roblox_wayland_${process.pid}_${Date.now()}.png`);
  try {
    const shot = spawnSync("spectacle", ["-b", "-n", "-a", "-e", "-S", "-o", pngPath], { timeout: 15000 });
    if (shot.error) {
      const code = (shot.error as NodeJS.ErrnoException).code;
      throw new Error(code === "ENOENT" ? "spectacle is required for Wayland window screenshots on KDE but was not found on PATH" : shot.error.message);
    }
    if (!fs.existsSync(pngPath)) throw new Error(`spectacle did not produce a screenshot: ${shot.stderr?.toString().trim() || `exit ${shot.status}`}`);
    return ffmpegJpeg(["-i", pngPath], maxWidth, jpegQuality);
  } finally {
    try { fs.unlinkSync(pngPath); } catch { /* ignore */ }
  }
}
