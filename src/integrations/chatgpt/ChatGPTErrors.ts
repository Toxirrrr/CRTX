/**
 * ChatGPTErrors — typed error classes for all ChatGPT integration failure modes.
 *
 * Every error has a stable machine-readable code so callers can handle
 * specific cases without string-matching message text.
 */

export type ChatGPTErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_PROVIDER_BLOCKED'
  | 'PROJECT_NOT_FOUND'
  | 'CHAT_NOT_FOUND'
  | 'CHAT_CREATION_FAILED'
  | 'MESSAGE_SEND_FAILED'
  | 'RESPONSE_TIMEOUT'
  | 'RESPONSE_NOT_FOUND'
  | 'BROWSER_START_FAILED'
  | 'BROWSER_CLOSED'
  | 'BROWSER_IN_USE'
  | 'NAVIGATION_FAILED'
  | 'UI_CHANGED'
  | 'WRONG_PROJECT'
  | 'WRONG_CHAT';

export class ChatGPTError extends Error {
  readonly code: ChatGPTErrorCode;

  constructor(code: ChatGPTErrorCode, message: string) {
    super(message);
    this.name = 'ChatGPTError';
    this.code = code;
  }
}
