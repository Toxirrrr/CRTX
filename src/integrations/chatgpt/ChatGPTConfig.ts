import * as path from 'path';
import * as os from 'os';

export interface ChatGPTConfig {
  enabled: boolean;
  headless: boolean;
  executablePath?: string;
  browserProfileDir: string;
  responseTimeoutMs: number;
  navigationTimeoutMs: number;
  maxBrowserRetries: number;
  cdpPort: number;
}

export function loadChatGPTConfig(): ChatGPTConfig {
  const defaultProfileDir = path.join(os.homedir(), '.crtx', 'browser', 'chatgpt');
  
  return {
    enabled: process.env.CHATGPT_ENABLED !== 'false',
    headless: process.env.CHATGPT_HEADLESS === 'true',
    browserProfileDir: process.env.CHATGPT_BROWSER_PROFILE_DIR ?? defaultProfileDir,
    responseTimeoutMs: parseInt(process.env.CHATGPT_RESPONSE_TIMEOUT_MS ?? '120000', 10),
    navigationTimeoutMs: parseInt(process.env.CHATGPT_NAVIGATION_TIMEOUT_MS ?? '30000', 10),
    maxBrowserRetries: parseInt(process.env.CHATGPT_MAX_BROWSER_RETRIES ?? '3', 10),
    cdpPort: parseInt(process.env.CHATGPT_CDP_PORT ?? '9222', 10)
  };
}
