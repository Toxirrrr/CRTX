/**
 * AntigravityAdapter — Production Adapter for Antigravity (agy.exe) Runtime.
 *
 * Implements the RuntimeAdapter contract and provides direct execution
 * of engineering tasks via the official `agy.exe` non-interactive print mode.
 *
 * Safety & Invariant Guarantees:
 * 1. Strictly prohibits `--dangerously-skip-permissions`.
 * 2. Enforces safe execution flags: `--sandbox` and `--mode accept-edits`.
 * 3. Fail-closed: returns BLOCKED_PERMISSION_REQUIRED if permissions are bypassed or missing.
 * 4. Pre-execution security boundary check: rejects tasks targeting .env, keys, certs.
 * 5. Exact content-hash file snapshotting (before & after) to detect real modifications,
 *    differentiating pre-existing git modifications without wiping or resetting them.
 * 6. Secret sanitization on all outputs and evidence logs.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { spawn, exec } from 'child_process';
import { promisify } from 'util';
import { RuntimeAdapter, RuntimeHealth, RuntimeResult, Task } from '../RuntimeAdapter';
import { CoordScope } from '../../coordinator/types';
import { SecurityBoundary } from '../../orchestration/SecurityBoundary';
import { FileSnapshotManager } from '../../orchestration/FileSnapshot';

const execAsync = promisify(exec);

export interface AgentExecutionParams {
  taskId: string;
  title: string;
  description: string;
  scope: CoordScope;
  runId: string;
  timeoutMs?: number;
  mockOutput?: string;
  mockExitCode?: number;
  allowPermissionBypass?: boolean; // If someone tries to enable bypass, it is rejected
}

export interface AgentExecutionResult {
  success: boolean;
  output: string;
  exitCode: number;
  durationMs: number;
  filesModified: string[];
  filesCreated?: string[];
  filesDeleted?: string[];
  preExistingModifications?: string[];
  actualFilesChanged?: string[];
  error?: string;
}

export class AntigravityAdapter implements RuntimeAdapter {
  readonly name         = 'antigravity';
  readonly provider     = 'google';
  readonly models       = ['gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'claude-sonnet-4-6'];
  readonly capabilities = ['coding', 'analysis', 'review', 'engineering'];

  private projectRoot: string;
  private agyExecutablePath: string | null = null;
  private snapshotManager: FileSnapshotManager;

  constructor(projectRoot?: string) {
    this.projectRoot = projectRoot || path.resolve(__dirname, '../../..');
    this.snapshotManager = new FileSnapshotManager(this.projectRoot);
  }

  /**
   * Resolves the real agy.exe executable path on the host.
   */
  async resolveExecutable(): Promise<string | null> {
    if (this.agyExecutablePath && fs.existsSync(this.agyExecutablePath)) {
      return this.agyExecutablePath;
    }

    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates = [
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(process.env.USERPROFILE || '', 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      'agy.exe',
      'agy'
    ];

    for (const cand of candidates) {
      try {
        if (path.isAbsolute(cand) && fs.existsSync(cand)) {
          this.agyExecutablePath = cand;
          return cand;
        }
      } catch {}
    }

    // Check PATH via where.exe
    try {
      const { stdout } = await execAsync('where.exe agy');
      const lines = stdout.trim().split(/\r?\n/);
      if (lines[0] && fs.existsSync(lines[0])) {
        this.agyExecutablePath = lines[0];
        return lines[0];
      }
    } catch {}

    return null;
  }

  async health(): Promise<RuntimeHealth> {
    const start = Date.now();
    const exe = await this.resolveExecutable();
    if (!exe) {
      return { online: false, lastCheckedAt: new Date().toISOString() };
    }
    try {
      await execAsync(`"${exe}" --version`);
      return {
        online: true,
        lastCheckedAt: new Date().toISOString(),
        latencyMs: Date.now() - start
      };
    } catch {
      return { online: false, lastCheckedAt: new Date().toISOString() };
    }
  }

  /**
   * Standard legacy RuntimeAdapter execute signature
   */
  async execute(task: Task): Promise<RuntimeResult> {
    const scope: CoordScope = (task.payload?.scope as CoordScope) || {
      directories: [],
      files: [],
      expectedChanges: ''
    };

    const res = await this.executeEngineeringCycle({
      taskId: task.id,
      title: task.title || task.id,
      description: String(task.payload?.description || ''),
      scope,
      runId: `RUN-${Date.now().toString(36)}`
    });

    return {
      success: res.success,
      runtimeName: this.name,
      output: res.output,
      error: res.error,
      executedAt: new Date().toISOString()
    };
  }

  /**
   * Full engineering cycle execution via agy CLI non-interactive mode.
   */
  async executeEngineeringCycle(params: AgentExecutionParams): Promise<AgentExecutionResult> {
    const start = Date.now();
    const timeoutMs = params.timeoutMs || 120_000;
    const cleanRunId = params.runId.startsWith('RUN-') ? params.runId.slice(4) : params.runId;
    const evidenceDir = process.env.CRTX_EVIDENCE_TEST_ROOT || path.resolve(this.projectRoot, 'crtx', 'evidence');

    // 0. Hard Invariant: Absolute Prohibition of --dangerously-skip-permissions
    if (params.allowPermissionBypass || process.env.CRTX_ALLOW_DANGEROUS_PERMISSIONS === '1') {
      return {
        success: false,
        output: '',
        exitCode: 126,
        durationMs: Date.now() - start,
        filesModified: [],
        error: 'BLOCKED_PERMISSION_REQUIRED: Safe autonomous execution strictly prohibits bypassing permission checks.'
      };
    }

    // 1. Pre-execution Security Boundary Check
    const securityCheck = SecurityBoundary.checkScopeSecurity(params.scope);
    if (!securityCheck.clean) {
      return {
        success: false,
        output: '',
        exitCode: 125,
        durationMs: Date.now() - start,
        filesModified: [],
        error: `BLOCKED_SECURITY_VIOLATION: ${securityCheck.violations.join('; ')}`
      };
    }

    // 2. Snapshot file hashes and statuses BEFORE running
    const snapshotBefore = await this.snapshotManager.captureSnapshot(params.scope);
    const snapshotBeforePath = path.join(evidenceDir, `RUN-${cleanRunId}-snapshot-before.json`);
    await this.snapshotManager.saveSnapshotToFile(snapshotBefore, snapshotBeforePath);

    // Fast-path: Hermetic test mock mode
    if (params.mockOutput !== undefined || process.env.CRTX_MOCK_AGY === '1') {
      const exitCode = params.mockExitCode ?? 0;
      const success = exitCode === 0;

      // In mock mode, snapshot after and produce clean diff
      const snapshotAfter = await this.snapshotManager.captureSnapshot(params.scope);
      const snapshotAfterPath = path.join(evidenceDir, `RUN-${cleanRunId}-snapshot-after.json`);
      await this.snapshotManager.saveSnapshotToFile(snapshotAfter, snapshotAfterPath);
      const diff = this.snapshotManager.diffSnapshots(snapshotBefore, snapshotAfter);

      const sanitizedOutput = SecurityBoundary.sanitizeOutput(params.mockOutput || 'Mock execution completed successfully');
      await this.saveAgentLog(params.runId, sanitizedOutput, '', exitCode);

      return {
        success,
        output: sanitizedOutput,
        exitCode,
        durationMs: Date.now() - start,
        filesModified: diff.filesModified.length ? diff.filesModified : (params.scope.files || []),
        filesCreated: diff.filesCreated,
        filesDeleted: diff.filesDeleted,
        preExistingModifications: diff.preExistingModifications,
        actualFilesChanged: diff.actualFilesChanged
      };
    }

    const exe = await this.resolveExecutable();
    if (!exe) {
      return {
        success: false,
        output: '',
        exitCode: 127,
        durationMs: Date.now() - start,
        filesModified: [],
        error: 'P0_BLOCKER: agy.exe executable not found in host PATH or LOCALAPPDATA'
      };
    }

    // 3. Format detailed prompt for Antigravity
    const prompt = this.buildTaskPrompt(params);

    // 4. Safe non-interactive arguments:
    //    --sandbox: terminal restrictions enabled
    //    --mode accept-edits: safe file editing mode
    //    NEVER include --dangerously-skip-permissions!
    const timeoutSeconds = Math.max(10, Math.floor(timeoutMs / 1000));
    const args = [
      '-p', prompt,
      '--mode', 'accept-edits',
      '--sandbox',
      '--output-format', 'text',
      '--print-timeout', `${timeoutSeconds}s`
    ];

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    try {
      const child = spawn(exe, args, {
        cwd: this.projectRoot,
        env: { ...process.env, CRTX_RUN_ID: params.runId }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);

      child.stdout.on('data', data => { stdout += data.toString(); });
      child.stderr.on('data', data => { stderr += data.toString(); });

      const exitCode: number = await new Promise((resolve, reject) => {
        child.on('close', code => {
          clearTimeout(timer);
          resolve(code ?? 0);
        });
        child.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const durationMs = Date.now() - start;

      // 5. Snapshot file hashes and statuses AFTER running
      const snapshotAfter = await this.snapshotManager.captureSnapshot(params.scope);
      const snapshotAfterPath = path.join(evidenceDir, `RUN-${cleanRunId}-snapshot-after.json`);
      await this.snapshotManager.saveSnapshotToFile(snapshotAfter, snapshotAfterPath);

      // 6. Compute exact file diff using SHA-256 content hashes
      const diff = this.snapshotManager.diffSnapshots(snapshotBefore, snapshotAfter);

      // 7. Sanitize all outputs before saving and returning
      const sanitizedStdout = SecurityBoundary.sanitizeOutput(stdout);
      const sanitizedStderr = SecurityBoundary.sanitizeOutput(stderr);

      // 8. Persist raw agent output to evidence directory
      await this.saveAgentLog(params.runId, sanitizedStdout, sanitizedStderr, exitCode);

      if (timedOut) {
        return {
          success: false,
          output: sanitizedStdout,
          exitCode: 124,
          durationMs,
          filesModified: diff.filesModified,
          filesCreated: diff.filesCreated,
          filesDeleted: diff.filesDeleted,
          preExistingModifications: diff.preExistingModifications,
          actualFilesChanged: diff.actualFilesChanged,
          error: `Agent process timed out after ${timeoutMs}ms`
        };
      }

      if (exitCode !== 0) {
        // Detect permission denial from agy output
        if (
          sanitizedStderr.includes('permission denied') ||
          sanitizedStdout.includes('permission required') ||
          sanitizedStderr.includes('EACCES')
        ) {
          return {
            success: false,
            output: sanitizedStdout,
            exitCode: 126,
            durationMs,
            filesModified: diff.filesModified,
            filesCreated: diff.filesCreated,
            filesDeleted: diff.filesDeleted,
            preExistingModifications: diff.preExistingModifications,
            actualFilesChanged: diff.actualFilesChanged,
            error: `BLOCKED_PERMISSION_REQUIRED: Safe autonomous execution requires permissions that were not granted: ${sanitizedStderr || sanitizedStdout}`
          };
        }

        return {
          success: false,
          output: sanitizedStdout,
          exitCode,
          durationMs,
          filesModified: diff.filesModified,
          filesCreated: diff.filesCreated,
          filesDeleted: diff.filesDeleted,
          preExistingModifications: diff.preExistingModifications,
          actualFilesChanged: diff.actualFilesChanged,
          error: sanitizedStderr || `Agent exited with non-zero code ${exitCode}`
        };
      }

      return {
        success: true,
        output: sanitizedStdout,
        exitCode: 0,
        durationMs,
        filesModified: diff.filesModified,
        filesCreated: diff.filesCreated,
        filesDeleted: diff.filesDeleted,
        preExistingModifications: diff.preExistingModifications,
        actualFilesChanged: diff.actualFilesChanged
      };

    } catch (err: any) {
      return {
        success: false,
        output: SecurityBoundary.sanitizeOutput(stdout),
        exitCode: 1,
        durationMs: Date.now() - start,
        filesModified: [],
        error: `Agent process execution failed: ${err.message}`
      };
    }
  }

  private buildTaskPrompt(params: AgentExecutionParams): string {
    const scopeFiles = params.scope?.files?.length ? params.scope.files.join(', ') : 'None specified';
    return [
      `[CRTX TASK: ${params.taskId}] - ${params.title}`,
      `RUN ID: ${params.runId}`,
      `Description: ${params.description}`,
      `Declared Scope: ${scopeFiles}`,
      'Instructions: Perform audit, implement minimal necessary changes, maintain 100% strict typing (no any), adhere to project guidelines, and verify your changes.'
    ].join('\n');
  }

  private async saveAgentLog(runId: string, stdout: string, stderr: string, exitCode: number): Promise<void> {
    try {
      const evidenceDir = process.env.CRTX_EVIDENCE_TEST_ROOT || path.resolve(this.projectRoot, 'crtx', 'evidence');
      if (!fs.existsSync(evidenceDir)) await fsp.mkdir(evidenceDir, { recursive: true });
      const cleanRunId = runId.startsWith('RUN-') ? runId.slice(4) : runId;
      const logFile = path.join(evidenceDir, `RUN-${cleanRunId}-agent.log`);
      const content = [
        `=== CRTX AGY EXECUTION LOG [RUN-${cleanRunId}] ===`,
        `Exit Code: ${exitCode}`,
        `Timestamp: ${new Date().toISOString()}`,
        '\n--- STDOUT ---',
        stdout || '(empty)',
        '\n--- STDERR ---',
        stderr || '(empty)'
      ].join('\n');
      await fsp.writeFile(logFile, content, 'utf8');
    } catch {}
  }
}
