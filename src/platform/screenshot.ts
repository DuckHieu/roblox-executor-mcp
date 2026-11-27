import {
  captureWindowKWin,
  captureWindowX11,
  enumRobloxWindowsKWin,
  enumRobloxWindowsX11,
  KWIN_HANDLE_PREFIX,
} from "./linux-screenshot.js";
import {
  captureWindowPNG,
  DEFAULT_SCREENSHOT_JPEG_QUALITY,
  DEFAULT_SCREENSHOT_MAX_WIDTH,
  enumRobloxWindows as enumRobloxWindowsWin32,
  type RobloxWindowInfo,
  type ScreenshotResult,
} from "./windows-screenshot.js";

export type { RobloxWindowInfo, ScreenshotResult };

export function isSupported(): boolean {
  return process.platform === "win32" || process.platform === "linux";
}

export async function enumRobloxWindows(): Promise<RobloxWindowInfo[]> {
  if (process.platform !== "linux") return enumRobloxWindowsWin32();
  let windows: RobloxWindowInfo[] = [];
  try {
    windows = await enumRobloxWindowsX11();
  } catch (err) {
    console.error("[Screenshot] enumRobloxWindowsX11 failed:", (err as Error).message);
  }
  // X11 capture needs no focus change, so KWin only adds windows X11 cannot see (native Wayland).
  try {
    const seen = new Set(windows.map((w) => w.pid));
    windows.push(...enumRobloxWindowsKWin().filter((w) => !seen.has(w.pid)));
  } catch (err) {
    if (process.env.WAYLAND_DISPLAY) console.error("[Screenshot] enumRobloxWindowsKWin failed:", (err as Error).message);
  }
  return windows;
}

export async function performScreenshot(pid?: number, maxWidth?: number): Promise<ScreenshotResult> {
  const windows = await enumRobloxWindows();

  if (windows.length === 0) {
    return {
      error: process.platform === "linux"
        ? "No Roblox windows found. Make sure Roblox (Wine/Proton, Continuum or Sober) is running. X11/XWayland windows must not be minimized; native Wayland windows need KDE Plasma."
        : "No visible Roblox windows found. Make sure Roblox is running and not minimized.",
    };
  }

  let targets = windows;
  if (pid !== undefined) {
    targets = windows.filter((w) => w.pid === pid);
    if (targets.length === 0) {
      return {
        error: `No Roblox window found for PID ${pid}. Available windows:\n` +
          windows.map((w) => `  PID ${w.pid} — "${w.title}"`).join("\n"),
      };
    }
  }

  if (targets.length > 1 && pid === undefined) {
    return { needsDisambiguation: true, windows: targets };
  }

  const target = targets[0]!;
  const width = Math.max(320, Math.min(Math.floor(maxWidth ?? 0) || DEFAULT_SCREENSHOT_MAX_WIDTH, 3840));
  const imageBase64 = process.platform !== "linux"
    ? captureWindowPNG(target.hwnd, width)
    : target.hwnd.startsWith(KWIN_HANDLE_PREFIX)
      ? await captureWindowKWin(target.hwnd, width, DEFAULT_SCREENSHOT_JPEG_QUALITY)
      : captureWindowX11(target.hwnd, width, DEFAULT_SCREENSHOT_JPEG_QUALITY);
  return { imageBase64, mimeType: "image/jpeg" };
}
