/**
 * FileSnapshot — Exact Content-Hash File Snapshotting & Diff Engine
 *
 * Provides robust detection of modified, created, deleted, and pre-existing files
 * by computing SHA-256 hashes, file sizes, and mtimes.
 *
 * Guarantees:
 * 1. Accurately detects modifications to files that were ALREADY modified in git before the RUN.
 * 2. Preserves and separates pre-existing uncommitted modifications without wiping them.
 * 3. Zero destructive git commands (no git reset, no git checkout, no git clean).
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { CoordScope } from '../coordinator/types';

const execAsync = promisify(exec);

export interface FileSnapshotEntry {
  path: string;
  hash: string;
  size: number;
  mtimeMs: number;
  gitStatus: string;
}

export interface FileSnapshotDiff {
  filesCreated: string[];
  filesDeleted: string[];
  filesModified: string[];
  preExistingModifications: string[];
  actualFilesChanged: string[];
}

export class FileSnapshotManager {
  private projectRoot: string;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
  }

  /**
   * Captures a comprehensive snapshot of relevant repository files.
   */
  async captureSnapshot(scope?: CoordScope): Promise<Map<string, FileSnapshotEntry>> {
    const snapshot = new Map<string, FileSnapshotEntry>();
    const filePathsToInspect = new Set<string>();

    // 1. Detect git status lines to discover modified, untracked, deleted files
    const gitStatusMap = new Map<string, string>();
    try {
      const { stdout } = await execAsync('git status --porcelain', { cwd: this.projectRoot });
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const status = line.slice(0, 2).trim();
        const rawFile = line.slice(3).trim();
        const norm = rawFile.replace(/\\/g, '/');
        // Ignore evidence files, lock files, and node_modules
        if (this.shouldIgnore(norm)) continue;
        gitStatusMap.set(norm, status);
        filePathsToInspect.add(norm);
      }
    } catch {}

    // 2. Add declared scope files if provided
    if (scope?.files) {
      for (const f of scope.files) {
        const norm = f.replace(/\\/g, '/');
        if (!this.shouldIgnore(norm)) {
          filePathsToInspect.add(norm);
        }
      }
    }

    // 3. For each file, compute hash, size, and mtime
    for (const relPath of filePathsToInspect) {
      const fullPath = path.resolve(this.projectRoot, relPath);
      const gitStatus = gitStatusMap.get(relPath) || ' ';

      try {
        if (fs.existsSync(fullPath)) {
          const stat = fs.statSync(fullPath);
          if (stat.isFile()) {
            const content = fs.readFileSync(fullPath);
            const hash = crypto.createHash('sha256').update(content).digest('hex');
            snapshot.set(relPath, {
              path: relPath,
              hash,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              gitStatus
            });
          }
        } else {
          // File does not exist (may have been deleted or not created yet)
          snapshot.set(relPath, {
            path: relPath,
            hash: '',
            size: 0,
            mtimeMs: 0,
            gitStatus: gitStatus || 'D'
          });
        }
      } catch {
        snapshot.set(relPath, {
          path: relPath,
          hash: '',
          size: 0,
          mtimeMs: 0,
          gitStatus: gitStatus || '?'
        });
      }
    }

    return snapshot;
  }

  /**
   * Compares two snapshots (before and after) and produces exact categorization.
   */
  diffSnapshots(
    before: Map<string, FileSnapshotEntry>,
    after: Map<string, FileSnapshotEntry>
  ): FileSnapshotDiff {
    const filesCreated: string[] = [];
    const filesDeleted: string[] = [];
    const filesModified: string[] = [];
    const preExistingModifications: string[] = [];

    const allKeys = new Set([...before.keys(), ...after.keys()]);

    for (const file of allKeys) {
      const b = before.get(file);
      const a = after.get(file);

      const hadContentBefore = Boolean(b && b.hash !== '');
      const hasContentAfter = Boolean(a && a.hash !== '');

      if (!hadContentBefore && hasContentAfter) {
        // Created in this run
        filesCreated.push(file);
      } else if (hadContentBefore && !hasContentAfter) {
        // Deleted in this run
        filesDeleted.push(file);
      } else if (hadContentBefore && hasContentAfter && b && a) {
        if (b.hash !== a.hash) {
          // Content changed during this run
          filesModified.push(file);
        } else if (b.gitStatus !== ' ' && b.gitStatus !== '') {
          // Content unchanged during run, but was pre-existing uncommitted in git
          preExistingModifications.push(file);
        }
      }
    }

    const actualFilesChanged = [
      ...filesCreated,
      ...filesDeleted,
      ...filesModified
    ];

    return {
      filesCreated: filesCreated.sort(),
      filesDeleted: filesDeleted.sort(),
      filesModified: filesModified.sort(),
      preExistingModifications: preExistingModifications.sort(),
      actualFilesChanged: actualFilesChanged.sort()
    };
  }

  /**
   * Persists a snapshot to disk.
   */
  async saveSnapshotToFile(snapshot: Map<string, FileSnapshotEntry>, filePath: string): Promise<void> {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      await fsp.mkdir(dir, { recursive: true });
    }
    const plainObj: Record<string, FileSnapshotEntry> = {};
    for (const [key, entry] of snapshot.entries()) {
      plainObj[key] = entry;
    }
    await fsp.writeFile(filePath, JSON.stringify(plainObj, null, 2), 'utf8');
  }

  /**
   * Loads a saved snapshot from disk.
   */
  async loadSnapshotFromFile(filePath: string): Promise<Map<string, FileSnapshotEntry>> {
    const map = new Map<string, FileSnapshotEntry>();
    if (!fs.existsSync(filePath)) return map;
    const content = await fsp.readFile(filePath, 'utf8');
    const plainObj = JSON.parse(content) as Record<string, FileSnapshotEntry>;
    for (const [key, entry] of Object.entries(plainObj)) {
      map.set(key, entry);
    }
    return map;
  }

  private shouldIgnore(relPath: string): boolean {
    return (
      relPath.startsWith('node_modules/') ||
      relPath.startsWith('.git/') ||
      relPath.startsWith('crtx/evidence/') ||
      relPath.startsWith('crtx/coordinator/') ||
      relPath.startsWith('dist/') ||
      relPath.startsWith('.nuxt/') ||
      relPath.startsWith('.output/')
    );
  }
}
