/**
 * ChatGPTSelectors — single source of truth for all ChatGPT UI element locators.
 *
 * IMPORTANT: When ChatGPT changes its UI, update selectors ONLY here.
 * No Playwright selectors should appear anywhere else in the codebase.
 *
 * Selector strategy (in preference order):
 *   1. Accessible roles + visible text (getByRole)
 *   2. Stable semantic attributes (aria-label, data-testid)
 *   3. CSS selectors as last resort — ONLY in this file
 *
 * The .or() pattern provides resilience to ChatGPT A/B tests and gradual UI changes.
 */

import { Page } from 'playwright';

export class ChatGPTSelectors {
  /**
   * The composer textarea where messages are typed.
   */
  static composer(page: Page) {
    return page
      .getByRole('textbox', { name: /message/i })
      .or(page.locator('#prompt-textarea'))
      .or(page.locator('[contenteditable="true"][data-id="root"]'))
      .first();
  }

  /**
   * The send button (submits the composed message).
   */
  static sendButton(page: Page) {
    return page
      .getByRole('button', { name: /send message/i })
      .or(page.locator('[data-testid="send-button"]'))
      .or(page.locator('button[aria-label*="Send"]'))
      .first();
  }

  /**
   * The "Stop generating" button — visible while ChatGPT is generating a response.
   * When this button disappears, generation is complete.
   */
  static stopButton(page: Page) {
    return page
      .getByRole('button', { name: /stop/i })
      .or(page.locator('[data-testid="stop-button"]'))
      .or(page.locator('button[aria-label*="Stop"]'))
      .first();
  }

  /**
   * The last assistant message block in the conversation.
   * Used to extract the final response text.
   */
  static lastAssistantMessage(page: Page) {
    return page.locator('[data-message-author-role="assistant"]').last();
  }

  /**
   * Navigation link/item for a ChatGPT project by its visible name.
   * Used to locate the project in the sidebar.
   */
  static projectLink(page: Page, name: string) {
    return page
      .getByRole('link', { name, exact: false })
      .or(page.locator(`[aria-label*="${name}" i]`))
      .or(page.getByText(name, { exact: false }))
      .first();
  }

  /**
   * "New chat" button inside an open project context.
   */
  static newChatButton(page: Page) {
    return page
      .getByRole('button', { name: /new chat/i })
      .or(page.locator('[data-testid="new-chat-button"]'))
      .or(page.locator('[aria-label*="New chat" i]'))
      .first();
  }

  /**
   * User menu button — visible only when the user is authenticated.
   * Used as the authentication detection signal.
   */
  static userMenu(page: Page) {
    return page
      .getByRole('button', { name: /open user menu|account menu/i })
      .or(page.locator('[data-testid="profile-button"]'))
      .or(page.locator('[data-testid="accounts-profile-button"]'))
      .or(page.locator('[aria-label*="User menu" i]'))
      .or(page.locator('[aria-label*="account" i]'))
      .or(page.locator('[aria-label*="меню профиля" i]'))
      .first();
  }

  /**
   * The main content area of the page — used to detect page load completion.
   */
  static mainContent(page: Page) {
    return page.locator('main').or(page.locator('[role="main"]')).first();
  }
}
