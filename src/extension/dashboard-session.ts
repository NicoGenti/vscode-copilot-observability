import { startServer } from "../server/index.ts";
import type { RunningServer, ServerOptions } from "../server/index.ts";

/**
 * Dashboard session: a single in-process instance of the existing loopback
 * server (`startServer`), reused by every open until it is closed.
 *
 * Phase 2 keeps the server's defaults for the scan root (Windows-first
 * `%APPDATA%/Code/User`); Phase 3 adds the VS Code storage root and the
 * `copilotHome` passthrough. The server is bound to an ephemeral loopback port
 * and the token file lives in the server's own profile directory, cleaned by
 * the server's close path.
 */

export interface DashboardSession {
  /** One-time login URL (``<origin>/?token=<token>` ``) the webview iframe loads. */
  url: string;
  /** Bound ephemeral loopback port. */
  port: number;
  /** Idempotent: closes the listener and removes the server's token file. */
  close: () => Promise<void>;
}

export type DashboardStarter = (options: ServerOptions) => Promise<RunningServer>;

export interface StartDashboardSessionOptions {
  /** Bundled UI directory (`join(context.extensionPath, "dist-ui")`). */
  uiDir: string;
  /** VS Code storage root (Phase 3); omitted keeps the server default. */
  root?: string;
  /** Copilot home root (Phase 3); omitted keeps the server default. */
  copilotHome?: string;
  /** Structural log sink forwarded to the server. */
  log?: (line: string) => void;
  /** Injectable starter; tests wrap the real `startServer` with synthetic roots. */
  start?: DashboardStarter;
}

const LOOPBACK_HOST = "127.0.0.1";
const EPHEMERAL_PORT = 0;
const STRUCTURAL_STARTUP_PREFIX = "vscode-copilot-observability listening at ";

/** Single-flight slot shared by every caller in the extension host. */
let activeSession: Promise<DashboardSession> | undefined;

/**
 * Start (or reuse) the dashboard session. Concurrent and repeated calls reuse
 * the open session; a failed start clears the slot so a later call can retry;
 * `close()` clears the slot after the server has shut down.
 */
export async function startDashboardSession(
  options: StartDashboardSessionOptions,
): Promise<DashboardSession> {
  if (activeSession !== undefined) return activeSession;

  const starter = options.start ?? startServer;
  const pending = (async (): Promise<DashboardSession> => {
    const running = await starter({
      host: LOOPBACK_HOST,
      port: EPHEMERAL_PORT,
      uiDir: options.uiDir,
      ...(options.root === undefined ? {} : { root: options.root }),
      ...(options.copilotHome === undefined ? {} : { copilotHome: options.copilotHome }),
      embeddedSession: true,
      ...(options.log === undefined ? {} : { log: options.log }),
    });

    let closePromise: Promise<void> | undefined;
    const close = (): Promise<void> => {
      if (closePromise === undefined) {
        closePromise = (async () => {
          try {
            await running.close();
          } finally {
            if (activeSession === pending) activeSession = undefined;
          }
        })();
      }
      return closePromise;
    };

    return {
      url: `${running.url}/?token=${running.token}`,
      port: running.port,
      close,
    };
  })();

  activeSession = pending;
  try {
    return await pending;
  } catch (error) {
    if (activeSession === pending) activeSession = undefined;
    throw error;
  }
}

/**
 * Whitelist sink for the server's startup lines: only the structural loopback
 * listening line is forwarded. The token URL line and the token file/directory
 * lines are dropped so no secret or profile path reaches the extension log
 * (DR-2/DR-3).
 */
export function createStructuralLog(sink: (line: string) => void): (line: string) => void {
  return (line: string) => {
    if (line.startsWith(STRUCTURAL_STARTUP_PREFIX)) sink(line);
  };
}
