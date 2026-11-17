import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ChatGPTBrowser } from './ChatGPTBrowser';
import { ChatGPTConfig } from './ChatGPTConfig';
import { ChatGPTError } from './ChatGPTErrors';
import { ChatGPTChromeManager } from './ChatGPTChromeManager';

interface BrowserLock {
  pid: number;
  createdAt: number;
  command: string;
}

export class ChatGPTBrowserManager {
  private static instance: ChatGPTBrowser | null = null;
  private static lockFile = path.join(os.homedir(), '.crtx', 'locks', 'chatgpt-browser.lock');
  private static isShuttingDown = false;

  /**
   * Acquire the in-process singleton browser instance.
   * Also acquires the cross-process OS lock.
   */
  static async getBrowser(config: ChatGPTConfig): Promise<ChatGPTBrowser> {
    if (this.instance) {
      return this.instance;
    }

    this.acquireLock();
    this.setupShutdownHandlers();

    try {
      this.instance = new ChatGPTBrowser(config);
      await this.instance.launch();
      return this.instance;
    } catch (e) {
      this.releaseLock();
      this.instance = null;
      throw e;
    }
  }

  /**
   * Close the browser and release the cross-process lock.
   */
  static async closeBrowser(): Promise<void> {
    if (this.instance) {
      await this.instance.close();
      this.instance = null;
    }
    ChatGPTChromeManager.closeChrome();
    this.releaseLock();
  }

  /**
   * Check if the browser is currently owned by THIS process.
   */
  static ownsBrowser(): boolean {
    return this.instance !== null;
  }

  // ── Cross-Process Lock Management ──────────────────────────────────────────

  private static acquireLock(): void {
    const lockDir = path.dirname(this.lockFile);
    if (!fs.existsSync(lockDir)) {
      fs.mkdirSync(lockDir, { recursive: true });
    }

    if (fs.existsSync(this.lockFile)) {
      try {
        const lockData = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as BrowserLock;
        if (this.isPidAlive(lockData.pid)) {
          throw new ChatGPTError(
            'BROWSER_IN_USE',
            `ChatGPT browser is already in use by another CRTX process (PID: ${lockData.pid}, Command: ${lockData.command}). ` +
            `Only one process can use the persistent profile at a time.`
          );
        } else {
          console.warn(`[ChatGPT] Found stale browser lock for dead PID ${lockData.pid}. Recovering lock...`);
        }
      } catch (e) {
        if (e instanceof ChatGPTError) throw e;
        console.warn(`[ChatGPT] Found corrupted lock file. Recovering lock...`);
      }
    }

    const newLock: BrowserLock = {
      pid: process.pid,
      createdAt: Date.now(),
      command: process.argv.join(' ')
    };
    fs.writeFileSync(this.lockFile, JSON.stringify(newLock, null, 2), 'utf8');
  }

  private static releaseLock(): void {
    if (fs.existsSync(this.lockFile)) {
      try {
        const lockData = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')) as BrowserLock;
        // Only delete if we own the lock!
        if (lockData.pid === process.pid) {
          fs.unlinkSync(this.lockFile);
        }
      } catch (e) {
        // If corrupted, just delete it to recover
        fs.unlinkSync(this.lockFile);
      }
    }
  }

  private static isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e: any) {
      // EPERM means the process exists but we don't have permission to signal it
      return e.code === 'EPERM';
    }
  }

  // ── Graceful Shutdown ──────────────────────────────────────────────────────

  private static setupShutdownHandlers() {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    const cleanup = async (signal: string) => {
      console.log(`\n[ChatGPT] Caught ${signal}, cleaning up browser...`);
      if (this.instance) {
        await this.closeBrowser().catch(() => {});
      } else {
        this.releaseLock();
      }
      process.exit(130);
    };

    process.once('SIGINT', () => cleanup('SIGINT'));
    process.once('SIGTERM', () => cleanup('SIGTERM'));
    
    // exit is synchronous, so we just release the lock file
    process.on('exit', () => this.releaseLock());
  }
}
