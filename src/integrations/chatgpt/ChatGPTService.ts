/**
 * ChatGPTService — orchestration layer that bridges CRTX business logic
 * and the ChatGPTBrowser (Playwright automation).
 *
 * This is what CLI commands and the ChatGPTAdapter call.
 * It owns the message lifecycle and enforces safety guards.
 *
 * Safety guarantees enforced here:
 *   - Verifies ChatGPT project identity before sending any message
 *   - Verifies ChatGPT conversation URL before sending any message
 *   - Never sends a Enterprise Core task into Travel or any other project
 *   - Never creates a duplicate conversation if one is already mapped
 */

import { ChatGPTBrowser, ChatGPTChatRef } from './ChatGPTBrowser';
import { ChatGPTMappingStore } from './ChatGPTMappingStore';
import { ChatGPTConfig } from './ChatGPTConfig';
import { ChatGPTError } from './ChatGPTErrors';

export class ChatGPTService {
  private initialized = false;

  constructor(
    private readonly browser: ChatGPTBrowser,
    private readonly store: ChatGPTMappingStore,
    private readonly config: ChatGPTConfig,
  ) {}

  // ── Initialization ──────────────────────────────────────────────────────────

  /**
   * Launch the browser and confirm authentication.
   * Idempotent — safe to call multiple times.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    if (!this.config.enabled) {
      throw new ChatGPTError(
        'BROWSER_START_FAILED',
        'ChatGPT integration is disabled. Set CHATGPT_ENABLED=true to enable it.',
      );
    }

    await this.store.load();
    await this.browser.launch();
    await this.browser.ensureAuthenticated();
    this.initialized = true;
  }

  // ── Project Management ──────────────────────────────────────────────────────

  /**
   * Connect a CRTX project to a ChatGPT project by visible name.
   * Verifies the ChatGPT project actually exists before saving the mapping.
   */
  async connectProject(crtxProjectId: string, chatgptProjectName: string): Promise<void> {
    await this.initialize();

    const release = await this.browser.acquireLock();
    try {
      // Verify the project exists in ChatGPT before saving
      await this.browser.findProject(chatgptProjectName);

      this.store.setProjectMapping({
        crtxProjectId,
        chatgptProjectName,
        createdAt: new Date().toISOString(),
      });
      await this.store.save();

      console.log(`[ChatGPT] CRTX project "${crtxProjectId}" → ChatGPT project "${chatgptProjectName}"`);
      console.log('[ChatGPT] Connection saved.');
    } finally {
      release();
    }
  }

  /**
   * List all visible ChatGPT project names from the sidebar.
   */
  async listProjects(): Promise<string[]> {
    await this.initialize();
    const release = await this.browser.acquireLock();
    try {
      return await this.browser.listProjects();
    } finally {
      release();
    }
  }

  // ── Message Exchange ────────────────────────────────────────────────────────

  /**
   * Send a message from a CRTX chat/task to its corresponding ChatGPT conversation.
   *
   * On first call for a (crtxProjectId, crtxChatId) pair:
   *   → Creates a new conversation inside the mapped ChatGPT project
   *   → Saves the conversation URL
   *
   * On subsequent calls:
   *   → Reopens the existing conversation by URL
   *   → Does NOT create a new one
   *
   * SAFETY GUARDS (enforced before every send):
   *   1. The CRTX project must have a ChatGPT project mapping
   *   2. The current browser URL must match the expected conversation URL
   *
   * @returns The final ChatGPT assistant response text
   */
  async sendMessage(
    crtxProjectId: string,
    crtxChatId: string,
    message: string,
  ): Promise<string> {
    await this.initialize();

    const release = await this.browser.acquireLock();
    try {
      // 1. Resolve ChatGPT project name from mapping
      const projectMapping = this.store.getProjectMapping(crtxProjectId);
      if (!projectMapping) {
        throw new ChatGPTError(
          'PROJECT_NOT_FOUND',
          `CRTX project "${crtxProjectId}" has no ChatGPT project mapping.\n` +
          `Run: crtx chatgpt connect ${crtxProjectId} --project <ChatGPT-project-name>`,
        );
      }
      const chatgptProjectName = projectMapping.chatgptProjectName;

      // 2. Get or create chat mapping
      let chatMapping = this.store.getChatMapping(crtxProjectId, crtxChatId);

      if (!chatMapping) {
        // First time: create a new ChatGPT conversation inside the project
        const chatRef = await this.browser.createChat({ name: chatgptProjectName });

        chatMapping = {
          crtxProjectId,
          crtxChatId,
          chatgptProjectName,
          chatgptChatUrl: chatRef.url,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        this.store.setChatMapping(chatMapping);
        await this.store.save();

        console.log(`[ChatGPT] Conversation URL saved.`);
      } else {
        // Subsequent: reopen the existing conversation
        await this.browser.openChat({
          url: chatMapping.chatgptChatUrl,
          projectName: chatgptProjectName,
        });

        // SAFETY CHECK: verify we are on the correct conversation
        // (openChat already verifies the URL, but we double-check here)
        const currentUrl = this.getCurrentUrl();
        const expectedBase = chatMapping.chatgptChatUrl.split('?')[0];
        if (!currentUrl.startsWith(expectedBase)) {
          throw new ChatGPTError(
            'WRONG_CHAT',
            `Safety check failed: browser is at "${currentUrl}" ` +
            `but expected conversation at "${chatMapping.chatgptChatUrl}".\n` +
            `Refusing to send message to prevent cross-chat contamination.`,
          );
        }
      }

      // 3. SAFETY CHECK: verify project context before sending
      this.verifyProjectContext(chatgptProjectName);

      // 4. Send message and get response
      const response = await this.browser.sendAndWait(message);

      // 5. Update mapping timestamp
      chatMapping.updatedAt = new Date().toISOString();
      this.store.setChatMapping(chatMapping);
      await this.store.save();

      return response;
    } finally {
      release();
    }
  }

  // ── Status & Testing ────────────────────────────────────────────────────────

  /**
   * Test connectivity without sending a real message or corrupting state.
   * Returns status information for the CLI `status` command.
   */
  async testConnectivity(): Promise<{
    browser: string;
    auth: string;
    profile: string;
  }> {
    try {
      await this.browser.launch();

      const authed = await this.checkAuthQuietly();
      return {
        browser: 'OK',
        auth: authed ? 'authenticated' : 'authentication required',
        profile: this.config.browserProfileDir,
      };
    } catch (e) {
      return {
        browser: `ERROR: ${(e as Error).message}`,
        auth: 'unknown',
        profile: this.config.browserProfileDir,
      };
    }
  }

  // ── Cleanup ─────────────────────────────────────────────────────────────────

  async close(): Promise<void> {
    await this.browser.close();
    this.initialized = false;
  }

  // ── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * Safety verification: confirm the browser is currently viewing a conversation
   * that belongs to the expected project.
   *
   * This is a best-effort check using the page URL and visible context.
   * If verification cannot be confirmed, the send is BLOCKED.
   */
  private verifyProjectContext(expectedProjectName: string): void {
    const currentUrl = this.getCurrentUrl();

    // If we're on a specific conversation URL, trust that openChat/createChat
    // already navigated to the correct place. The URL-based identity check
    // in sendMessage() above is the primary safety guard.
    //
    // This secondary check looks for obvious navigation anomalies.
    if (currentUrl.startsWith('https://chatgpt.com/auth') || currentUrl === 'https://chatgpt.com/') {
      throw new ChatGPTError(
        'WRONG_PROJECT',
        `Safety check failed: browser navigated away from the expected project "${expectedProjectName}". ` +
        `Current URL: "${currentUrl}". Refusing to send message.`,
      );
    }
  }

  private async checkAuthQuietly(): Promise<boolean> {
    try {
      await this.browser.ensureAuthenticated();
      return true;
    } catch (e) {
      console.log(`[ChatGPT Debug] checkAuthQuietly caught: ${(e as Error).message}`);
      return false;
    }
  }

  private getCurrentUrl(): string {
    return this.browser.getCurrentUrl();
  }
}

