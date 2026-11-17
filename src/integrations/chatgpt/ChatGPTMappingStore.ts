/**
 * ChatGPTMappingStore — persists CRTX - ChatGPT project/chat mappings.
 *
 * Storage: memory/chatgpt_mapping.json (gitignored — contains personal ChatGPT URLs)
 *
 * Follows the existing CRTX pattern of JSON file persistence in the memory/ directory.
 */

import fsp from 'node:fs/promises';
import * as path from 'path';

export interface ProjectMapping {
  /** CRTX internal project identifier, e.g. "project" */
  crtxProjectId: string;
  /** Visible ChatGPT project name, e.g. "Enterprise Core" */
  chatgptProjectName: string;
  createdAt: string;
}

export interface ChatMapping {
  /** CRTX internal project identifier */
  crtxProjectId: string;
  /** CRTX chat/task identifier, e.g. "task-001" */
  crtxChatId: string;
  /** Visible ChatGPT project name this conversation belongs to */
  chatgptProjectName: string;
  /** Full URL of the ChatGPT conversation, used as the stable reference */
  chatgptChatUrl: string;
  createdAt: string;
  updatedAt: string;
}

interface MappingData {
  projects: ProjectMapping[];
  chats: ChatMapping[];
}

export class ChatGPTMappingStore {
  private readonly mappingPath: string;
  private data: MappingData = { projects: [], chats: [] };
  private loaded = false;

  constructor(cwd?: string) {
    const base = cwd ?? process.cwd();
    this.mappingPath = path.resolve(base, 'memory', 'chatgpt_mapping.json');
  }

  /** Load mapping from disk. Safe to call multiple times — only loads once. */
  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await fsp.readFile(this.mappingPath, 'utf8');
      this.data = JSON.parse(raw);
    } catch {
      // File does not exist yet — start with empty state
      this.data = { projects: [], chats: [] };
    }
    this.loaded = true;
  }

  /** Persist current mapping to disk. */
  async save(): Promise<void> {
    const dir = path.dirname(this.mappingPath);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(this.mappingPath, JSON.stringify(this.data, null, 2) + '\n', 'utf8');
  }

  // -- Project Mappings --------------------------------------------------------

  getProjectMapping(crtxProjectId: string): ProjectMapping | undefined {
    return this.data.projects.find(p => p.crtxProjectId === crtxProjectId);
  }

  setProjectMapping(mapping: ProjectMapping): void {
    const idx = this.data.projects.findIndex(p => p.crtxProjectId === mapping.crtxProjectId);
    if (idx >= 0) {
      this.data.projects[idx] = mapping;
    } else {
      this.data.projects.push(mapping);
    }
  }

  getAllProjectMappings(): ProjectMapping[] {
    return [...this.data.projects];
  }

  // -- Chat Mappings -----------------------------------------------------------

  getChatMapping(crtxProjectId: string, crtxChatId: string): ChatMapping | undefined {
    return this.data.chats.find(
      c => c.crtxProjectId === crtxProjectId && c.crtxChatId === crtxChatId,
    );
  }

  setChatMapping(mapping: ChatMapping): void {
    const idx = this.data.chats.findIndex(
      c => c.crtxProjectId === mapping.crtxProjectId && c.crtxChatId === mapping.crtxChatId,
    );
    if (idx >= 0) {
      this.data.chats[idx] = mapping;
    } else {
      this.data.chats.push(mapping);
    }
  }

  getAllChatMappings(): ChatMapping[] {
    return [...this.data.chats];
  }
}

