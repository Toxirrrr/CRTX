import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { ChatGPTConfig } from './ChatGPTConfig';
import { ChatGPTError } from './ChatGPTErrors';

export class ChatGPTChromeManager {
  private static chromeProcess: ChildProcess | null = null;

  /**
   * Discovers the best Google Chrome executable to launch.
   */
  static findChromeExecutable(config: ChatGPTConfig): string {
    if (config.executablePath && fs.existsSync(config.executablePath)) {
      return config.executablePath;
    }

    const paths = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ];

    for (const p of paths) {
      if (fs.existsSync(p)) return p;
    }

    throw new ChatGPTError(
      'BROWSER_START_FAILED',
      'Could not find a standard Google Chrome installation. Please set CHATGPT_BROWSER_EXECUTABLE_PATH.'
    );
  }

  /**
   * Checks if the CDP endpoint is responsive.
   */
  static isCdpAlive(port: number): Promise<boolean> {
    return new Promise(resolve => {
      const req = http.get(`http://127.0.0.1:${port}/json/version`, res => {
        resolve(res.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    });
  }

  /**
   * Launches Chrome with the CRTX profile and CDP port, if not already running.
   */
  static async startChrome(config: ChatGPTConfig): Promise<void> {
    const port = config.cdpPort;

    if (await this.isCdpAlive(port)) {
      console.log(`[ChatGPT] Chrome CDP is already alive on port ${port}. Attaching...`);
      return;
    }

    const exe = this.findChromeExecutable(config);
    const profileDir = config.browserProfileDir;
    
    // Ensure the profile directory exists
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-restore-session-state',
      '--disable-sync',
      '--hide-crash-restore-bubble',
      '--disable-crash-reporter'
    ];

    if (config.headless) {
      args.push('--headless=new');
    }

    console.log(`[ChatGPT] Launching normal Chrome process...`);
    console.log(`[ChatGPT] Executable: ${exe}`);
    
    const proc = spawn(exe, args, {
      detached: true,
      stdio: 'ignore'
    });
    
    proc.unref(); // Allow Node to exit independently
    this.chromeProcess = proc;

    // Wait for the CDP endpoint to become ready
    let alive = false;
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (await this.isCdpAlive(port)) {
        alive = true;
        break;
      }
    }

    if (!alive) {
      throw new ChatGPTError(
        'BROWSER_START_FAILED',
        `Chrome started, but the remote debugging endpoint on port ${port} did not become available.`
      );
    }
  }

  /**
   * Kills the Chrome process if we started it during this session.
   */
  static closeChrome(): void {
    if (this.chromeProcess) {
      try {
        this.chromeProcess.kill();
      } catch (e) {
        // ignore errors during kill
      }
      this.chromeProcess = null;
    }
  }
}
