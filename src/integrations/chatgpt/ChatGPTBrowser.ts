/**
 * ChatGPTBrowser — Playwright page object for ChatGPT web UI automation.
 *
 * This is the ONLY file in CRTX that directly imports and uses Playwright.
 * All ChatGPT-specific UI selectors are delegated to ChatGPTSelectors.
 * All error types come from ChatGPTErrors.
 *
 * Responsibilities:
 *   - Launch/close a persistent Chromium browser context
 *   - Detect and wait for user authentication
 *   - Find ChatGPT projects by visible name
 *   - Create new chats inside a specific project
 *   - Open existing chats by URL
 *   - Send messages (handles multiline, Unicode, code blocks, JSON, Markdown)
 *   - Wait for response completion using DOM state (not arbitrary sleeps)
 *   - Extract the final assistant response text
 *   - Session locking to prevent concurrent operations
 */

import * as fs from 'fs';
import { chromium, BrowserContext, Page } from 'playwright';
import { ChatGPTConfig } from './ChatGPTConfig';
import { ChatGPTSelectors } from './ChatGPTSelectors';
import { ChatGPTError } from './ChatGPTErrors';
import { ChatGPTChromeManager } from './ChatGPTChromeManager';

const CHATGPT_URL = 'https://chatgpt.com';

/** Reference to a located ChatGPT project */
export interface ChatGPTProjectRef {
  name: string;
}

/** Reference to a ChatGPT conversation */
export interface ChatGPTChatRef {
  /** Full URL of the conversation — used as the stable persistent identifier */
  url: string;
  /** The ChatGPT project this conversation belongs to */
  projectName: string;
}

/**
 * Simple async mutex to prevent concurrent Playwright operations.
 * Chat A locks → Chat B waits → Chat A unlocks → Chat B runs.
 */
class AsyncMutex {
  private queue: Array<() => void> = [];
  private locked = false;

  acquire(): Promise<() => void> {
    return new Promise(resolve => {
      const tryAcquire = () => {
        if (!this.locked) {
          this.locked = true;
          resolve(() => this.release());
        } else {
          this.queue.push(tryAcquire);
        }
      };
      tryAcquire();
    });
  }

  private release() {
    this.locked = false;
    const next = this.queue.shift();
    if (next) next();
  }
}

export class ChatGPTBrowser {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private readonly mutex = new AsyncMutex();

  constructor(private readonly config: ChatGPTConfig) {}

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  async launch(): Promise<void> {
    if (this.context) return;

    console.log('[ChatGPT] Starting browser...');

    // Spawn normal Chrome or ensure it's alive
    await ChatGPTChromeManager.startChrome(this.config);

    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= this.config.maxBrowserRetries; attempt++) {
      try {
        const cdpUrl = `http://127.0.0.1:${this.config.cdpPort}`;
        
        // Connect over CDP
        const browser = await chromium.connectOverCDP(cdpUrl, {
          timeout: this.config.navigationTimeoutMs
        });

        // The connected browser always has at least one context (the default persistent one)
        const contexts = browser.contexts();
        this.context = contexts.length > 0 ? contexts[0] : await browser.newContext();
        
        // Find or create a page
        const pages = this.context.pages();
        let validPage;
        for (const p of pages) {
          try {
            await p.title(); // Test if the frame is alive
            validPage = p;
            if (p.url().includes('chatgpt.com')) break; // Prefer ChatGPT page
          } catch {
            // Skip detached or broken pages
          }
        }
        this.page = validPage || await this.context.newPage();
        
        this.page.setDefaultTimeout(this.config.navigationTimeoutMs);
        this.page.setDefaultNavigationTimeout(this.config.navigationTimeoutMs);
        return;
      } catch (e) {
        lastError = e as Error;
        console.warn(`[ChatGPT] CDP connect attempt ${attempt} failed: ${lastError.message}, retrying...`);
        await sleep(2000);
      }
    }

    throw new ChatGPTError(
      'BROWSER_START_FAILED',
      `Failed to connect to Chrome CDP after ${this.config.maxBrowserRetries} attempts: ${lastError?.message}`,
    );
  }

  /** Close the Playwright connection. The actual Chrome process lifecycle is managed by ChromeManager/BrowserManager. */
  async close(): Promise<void> {
    if (this.context) {
      // For connectOverCDP, closing the browser disconnects without necessarily killing Chrome.
      // We will just close the pages we track if we want, or rely on browser.close().
      const browser = this.context.browser();
      if (browser) await browser.close();
      this.context = null;
      this.page = null;
    }
  }

  // ── Authentication ──────────────────────────────────────────────────────────

  /**
   * Relaunch the browser in visible mode (headless: false).
   * Useful when session expires during an automated run.
   */
  async relaunchVisible(): Promise<void> {
    await this.close();
    this.config.headless = false;
    // Wait a brief moment for the port to be fully released
    await sleep(1000);
    await this.launch();
  }

  /**
   * Ensure the user is authenticated with ChatGPT.
   * If not: display a prompt and wait for the user to log in manually in the browser.
   * Does NOT enter credentials programmatically.
   */
  async ensureAuthenticated(): Promise<void> {
    const page = this.requirePage();
    console.log('[ChatGPT] Checking authentication...');

    await this.navigateTo(CHATGPT_URL);
    await page.waitForLoadState('domcontentloaded');

    const isAuthed = await this.isAuthenticated();
    if (isAuthed) {
      console.log('[ChatGPT] Authenticated.');
      return;
    }

    if (this.config.headless) {
      console.log('[ChatGPT] Session expired or not authenticated. Relaunching in visible mode for manual login...');
      await this.relaunchVisible();
      return this.ensureAuthenticated();
    }

    // Not authenticated — tell the user to log in manually
    console.log('');
    console.log('─────────────────────────────────────────────────────────');
    console.log('[ChatGPT] Manual authentication required.');
    console.log('[ChatGPT] Complete authentication in the browser window.');
    console.log('[ChatGPT] Waiting for authenticated ChatGPT session...');
    console.log('─────────────────────────────────────────────────────────');
    console.log('');

    // Poll for authentication — give the user up to responseTimeoutMs to log in
    const deadline = Date.now() + this.config.responseTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(2000);
      
      // Check for Google OAuth block
      const currentUrl = this.getCurrentUrl();
      if (currentUrl.includes('accounts.google.com')) {
        const content = (await page.textContent('body').catch(() => '')) || '';
        if (content.includes('unsafe') || content.includes('небезопасны') || content.includes('Не удалось войти')) {
           throw new ChatGPTError(
             'AUTH_PROVIDER_BLOCKED',
             'The authentication provider (Google) rejected the automated browser environment. ' +
             'Please configure CHATGPT_BROWSER_EXECUTABLE_PATH to point to your standard Chrome installation (e.g. C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe), ' +
             'or use an alternative login method in the browser window.'
           );
        }
      }

      const authed = await this.isAuthenticated();
      if (authed) {
        console.log('[ChatGPT] Authentication detected.');
        console.log('[ChatGPT] Continuing automatically.');
        return;
      }
    }

    throw new ChatGPTError(
      'AUTH_REQUIRED',
      'ChatGPT authentication was not completed within the timeout. ' +
      'Please run `crtx chatgpt login` and complete the login in the browser window.',
    );
  }

  private async isAuthenticated(): Promise<boolean> {
    const page = this.requirePage();
    console.log(`[ChatGPT Debug] Checking auth on URL: ${page.url()}`);
    try {
      const userMenu = ChatGPTSelectors.userMenu(page);
      await userMenu.waitFor({ state: 'visible', timeout: 5000 });
      return true;
    } catch (e) {
      console.log(`[ChatGPT Debug] Auth check failed: ${(e as Error).message}`);
      return false;
    }
  }

  // ── Project Discovery ───────────────────────────────────────────────────────

  /**
   * Find a ChatGPT project by its visible name.
   * Throws PROJECT_NOT_FOUND if the project is not visible in the sidebar.
   */
  async findProject(name: string): Promise<ChatGPTProjectRef> {
    const page = this.requirePage();
    console.log(`[ChatGPT] Looking for Project: ${name}`);

    await this.navigateTo(CHATGPT_URL);
    await page.waitForLoadState('domcontentloaded');

    const link = ChatGPTSelectors.projectLink(page, name);
    const isVisible = await link.isVisible().catch(() => false);

    if (!isVisible) {
      throw new ChatGPTError(
        'PROJECT_NOT_FOUND',
        `ChatGPT Project "${name}" was not found in the sidebar.\n` +
        `Please create the project manually in ChatGPT, then run:\n` +
        `  crtx chatgpt connect <crtx-project> --project "${name}"`,
      );
    }

    console.log(`[ChatGPT] Project found: ${name}`);
    return { name };
  }

  /**
   * List all visible ChatGPT project names from the sidebar.
   * Best-effort — returns what is currently visible.
   */
  async listProjects(): Promise<string[]> {
    const page = this.requirePage();
    await this.navigateTo(CHATGPT_URL);
    await page.waitForLoadState('domcontentloaded');
    await sleep(1000); // Allow sidebar to render

    // Look for project list items — this is inherently fragile but isolated here
    const projectLinks = await page.locator('nav a[href*="/g/"], nav [aria-label*="project" i]')
      .allTextContents()
      .catch(() => [] as string[]);

    // Deduplicate and filter empty strings
    return [...new Set(projectLinks.map(t => t.trim()).filter(Boolean))];
  }

  /**
   * Open a ChatGPT project (navigate to it).
   */
  async openProject(project: ChatGPTProjectRef): Promise<void> {
    const page = this.requirePage();
    console.log(`[ChatGPT] Opening Project: ${project.name}`);

    const link = ChatGPTSelectors.projectLink(page, project.name);
    await link.click();
    await page.waitForLoadState('domcontentloaded');
  }

  // ── Chat Management ─────────────────────────────────────────────────────────

  /**
   * Create a new chat inside the given ChatGPT project.
   * The new chat is created FROM WITHIN the project — not at the root level.
   */
  async createChat(project: ChatGPTProjectRef): Promise<ChatGPTChatRef> {
    const page = this.requirePage();
    console.log('[ChatGPT] Creating new conversation...');

    // First open the project
    await this.findProject(project.name);
    await this.openProject(project);
    await sleep(1500); // Allow project view to stabilize

    // Click "New chat" button within the project
    const newChatBtn = ChatGPTSelectors.newChatButton(page);
    const btnVisible = await newChatBtn.isVisible().catch(() => false);
    if (!btnVisible) {
      throw new ChatGPTError(
        'CHAT_CREATION_FAILED',
        `Could not find the "New chat" button inside project "${project.name}". ` +
        `The ChatGPT UI may have changed — check ChatGPTSelectors.ts.`,
      );
    }

    await newChatBtn.click();
    await page.waitForLoadState('domcontentloaded');
    await sleep(1500); // Allow new conversation URL to settle

    const url = page.url();
    if (!url || url === CHATGPT_URL || url === CHATGPT_URL + '/') {
      throw new ChatGPTError(
        'CHAT_CREATION_FAILED',
        `New chat was created but the URL did not change from the base ChatGPT URL. ` +
        `Cannot persist a stable reference. The project context may not have been applied.`,
      );
    }

    console.log(`[ChatGPT] Conversation created: ${url}`);
    return { url, projectName: project.name };
  }

  /**
   * Navigate to an existing ChatGPT conversation by URL.
   * Verifies the URL matches after navigation.
   */
  async openChat(chat: ChatGPTChatRef): Promise<void> {
    const page = this.requirePage();
    console.log(`[ChatGPT] Opening existing conversation...`);

    for (let attempt = 1; attempt <= this.config.maxBrowserRetries; attempt++) {
      try {
        await this.navigateTo(chat.url);
        await page.waitForLoadState('domcontentloaded');

        const currentUrl = page.url();
        if (!currentUrl.startsWith(chat.url.split('?')[0])) {
          throw new ChatGPTError(
            'NAVIGATION_FAILED',
            `Expected to be at "${chat.url}" but ended up at "${currentUrl}". ` +
            `The conversation may have been deleted or its URL may have changed.`,
          );
        }

        await sleep(1000); // Allow conversation history to render
        return;
      } catch (e) {
        if (e instanceof ChatGPTError) throw e;
        if (attempt < this.config.maxBrowserRetries) {
          console.warn(`[ChatGPT] Navigation attempt ${attempt} failed, retrying...`);
          await sleep(1500 * attempt);
        } else {
          throw new ChatGPTError(
            'NAVIGATION_FAILED',
            `Failed to navigate to conversation after ${this.config.maxBrowserRetries} attempts: ${(e as Error).message}`,
          );
        }
      }
    }
  }

  // ── Message Exchange ────────────────────────────────────────────────────────

  /**
   * Send a message in the currently open conversation.
   * Handles multiline, Unicode, code blocks, Russian, JSON, Markdown.
   * Does NOT use clipboard — uses Playwright's fill() for reliability.
   */
  async sendMessage(message: string): Promise<void> {
    const page = this.requirePage();
    console.log('[ChatGPT] Sending message...');

    const composer = ChatGPTSelectors.composer(page);
    const composerVisible = await composer.isVisible().catch(() => false);
    if (!composerVisible) {
      throw new ChatGPTError(
        'MESSAGE_SEND_FAILED',
        `The ChatGPT composer/textarea was not found. ` +
        `The UI may have changed — check ChatGPTSelectors.ts.`,
      );
    }

    // Clear any existing text and fill the full message
    await composer.click();
    await composer.fill(message);

    // Small delay to allow any debounced UI updates before sending
    await sleep(300);

    const sendBtn = ChatGPTSelectors.sendButton(page);
    const sendVisible = await sendBtn.isVisible().catch(() => false);
    if (!sendVisible) {
      // Fallback: press Enter
      await composer.press('Enter');
    } else {
      await sendBtn.click();
    }
  }

  /**
   * Wait for ChatGPT to finish generating a response and return the final text.
   *
   * Detection strategy (no arbitrary sleeps as primary mechanism):
   *   1. Wait for the stop button to appear (generation started)
   *   2. Wait for the stop button to disappear (generation finished)
   *   3. Extract text from the last assistant message element
   *
   * A configurable timeout acts as a safety net only.
   */
  async waitForResponse(): Promise<string> {
    const page = this.requirePage();
    console.log('[ChatGPT] Waiting for response...');

    const stopBtn = ChatGPTSelectors.stopButton(page);

    // Step 1: Wait for generation to START (stop button appears)
    try {
      await stopBtn.waitFor({ state: 'visible', timeout: 10000 });
    } catch {
      // Generation may have been so fast the stop button was never visible — continue
    }

    // Step 2: Wait for generation to END (stop button disappears)
    try {
      await stopBtn.waitFor({ state: 'hidden', timeout: this.config.responseTimeoutMs });
    } catch {
      throw new ChatGPTError(
        'RESPONSE_TIMEOUT',
        `ChatGPT did not finish generating within ${this.config.responseTimeoutMs}ms. ` +
        `Increase CHATGPT_RESPONSE_TIMEOUT_MS if your prompts are very long.`,
      );
    }

    // Small buffer for the final DOM update after generation ends
    await sleep(800);

    // Step 3: Extract the final assistant response
    const lastMessage = ChatGPTSelectors.lastAssistantMessage(page);
    const responseVisible = await lastMessage.isVisible().catch(() => false);
    if (!responseVisible) {
      throw new ChatGPTError(
        'RESPONSE_NOT_FOUND',
        `Generation completed but no assistant message was found in the DOM. ` +
        `The ChatGPT UI may have changed — check ChatGPTSelectors.ts.`,
      );
    }

    const text = await lastMessage.textContent();
    const trimmed = (text ?? '').trim();

    if (!trimmed) {
      throw new ChatGPTError(
        'RESPONSE_NOT_FOUND',
        `The last assistant message was found but its text content was empty.`,
      );
    }

    console.log('[ChatGPT] Response received.');
    return trimmed;
  }

  /**
   * Send a message and wait for the complete response.
   * Convenience method combining sendMessage() + waitForResponse().
   */
  async sendAndWait(message: string): Promise<string> {
    await this.sendMessage(message);
    return this.waitForResponse();
  }

  // ── Session Lock ────────────────────────────────────────────────────────────

  /**
   * Acquire the browser session lock.
   * Returns a release function — call it when done.
   *
   * Usage:
   *   const release = await browser.acquireLock();
   *   try { ... } finally { release(); }
   */
  acquireLock(): Promise<() => void> {
    return this.mutex.acquire();
  }

  // ── Utility ─────────────────────────────────────────────────────────────────

  /** Return the current page URL, or empty string if browser is not running. */
  getCurrentUrl(): string {
    return this.page?.url() ?? '';
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private requirePage(): Page {
    if (!this.page) {
      throw new ChatGPTError(
        'BROWSER_CLOSED',
        'Browser is not running. Call launch() before performing any browser operations.',
      );
    }
    return this.page;
  }

  private async navigateTo(url: string): Promise<void> {
    const page = this.requirePage();
    const currentUrl = page.url();

    // Avoid redundant navigations
    if (currentUrl === url || currentUrl.startsWith(url)) return;

    for (let attempt = 1; attempt <= this.config.maxBrowserRetries; attempt++) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.config.navigationTimeoutMs });
        return;
      } catch (e) {
        if (attempt < this.config.maxBrowserRetries) {
          console.warn(`[ChatGPT] Navigation to ${url} attempt ${attempt} failed, retrying...`);
          await sleep(1500 * attempt);
        } else {
          throw new ChatGPTError(
            'NAVIGATION_FAILED',
            `Failed to navigate to "${url}" after ${this.config.maxBrowserRetries} attempts: ${(e as Error).message}`,
          );
        }
      }
    }
  }
}

/** Non-blocking sleep — used sparingly for UI stabilization delays only */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
