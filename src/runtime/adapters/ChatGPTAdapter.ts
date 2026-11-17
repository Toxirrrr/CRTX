/**
 * ChatGPTAdapter — RuntimeAdapter implementation for ChatGPT via Playwright.
 *
 * Registers ChatGPT as a CRTX runtime so the RuntimeSelector can route
 * tasks with capability "supervision", "analysis", or "planning" to ChatGPT.
 *
 * Expected task.payload fields:
 *   projectId  — CRTX project identifier (must have a ChatGPT project mapping)
 *   chatId     — CRTX chat/task identifier
 *   message    — The message to send to ChatGPT
 *
 * The adapter lazily initializes the ChatGPTService on first use.
 * The browser session is shared across calls (do not create multiple adapters).
 */

import { RuntimeAdapter, RuntimeHealth, RuntimeResult, Task } from '../RuntimeAdapter';
import { loadChatGPTConfig } from '../../integrations/chatgpt/ChatGPTConfig';
import { ChatGPTBrowserManager } from '../../integrations/chatgpt/ChatGPTBrowserManager';
import { ChatGPTMappingStore } from '../../integrations/chatgpt/ChatGPTMappingStore';
import { ChatGPTService } from '../../integrations/chatgpt/ChatGPTService';
import { ChatGPTError } from '../../integrations/chatgpt/ChatGPTErrors';

export class ChatGPTAdapter implements RuntimeAdapter {
  readonly name         = 'chatgpt';
  readonly provider     = 'openai-browser';
  readonly models       = ['gpt-4o', 'gpt-4-turbo', 'gpt-4o-mini'];
  readonly capabilities = ['supervision', 'analysis', 'planning'];

  private service: ChatGPTService | null = null;

  async health(): Promise<RuntimeHealth> {
    const config = loadChatGPTConfig();
    if (!config.enabled) {
      return { online: false, lastCheckedAt: new Date().toISOString() };
    }
    // Lightweight health check — does not open the browser
    // Full auth verification requires explicit `crtx chatgpt status`
    return {
      online: true,
      lastCheckedAt: new Date().toISOString(),
    };
  }

  async execute(task: Task): Promise<RuntimeResult> {
    const config = loadChatGPTConfig();

    if (!config.enabled) {
      return {
        success: false,
        runtimeName: this.name,
        error: 'ChatGPT integration is disabled. Set CHATGPT_ENABLED=true to enable it.',
        executedAt: new Date().toISOString(),
      };
    }

    const payload = task.payload as Record<string, unknown> | undefined;
    const projectId = payload?.projectId as string | undefined;
    const chatId    = payload?.chatId    as string | undefined;
    const message   = payload?.message   as string | undefined;

    if (!projectId || !chatId || !message) {
      return {
        success: false,
        runtimeName: this.name,
        error: `ChatGPTAdapter: task "${task.id}" is missing required payload fields: projectId, chatId, message.`,
        executedAt: new Date().toISOString(),
      };
    }

    try {
      const svc = await this.getService(config);
      const response = await svc.sendMessage(projectId, chatId, message);

      return {
        success: true,
        runtimeName: this.name,
        output: response,
        executedAt: new Date().toISOString(),
      };
    } catch (e) {
      const err = e as Error;
      const code = e instanceof ChatGPTError ? ` [${e.code}]` : '';
      return {
        success: false,
        runtimeName: this.name,
        error: `ChatGPTAdapter${code}: ${err.message}`,
        executedAt: new Date().toISOString(),
      };
    }
  }

  private async getService(config: ReturnType<typeof loadChatGPTConfig>): Promise<ChatGPTService> {
    if (!this.service) {
      const browser = await ChatGPTBrowserManager.getBrowser(config);
      const store   = new ChatGPTMappingStore();
      this.service  = new ChatGPTService(browser, store, config);
    }
    return this.service;
  }
}
