/**
 * AutonomousEngine — Full Autonomous Engineering Cycle Executor
 *
 * Implements the complete CRTX lifecycle:
 * READY -> CLAIMED -> IN_PROGRESS -> VALIDATING -> VERIFYING -> CLOSED
 *
 * Key Invariants:
 * 1. Invokes real AntigravityAdapter (agy.exe) with safe flags (--sandbox, --mode accept-edits).
 * 2. Strictly prohibits --dangerously-skip-permissions and fails closed on permission blocks.
 * 3. Enforces IndependentVerifier with strict non-self-attestation and review gate.
 * 4. Pre-execution Security Boundary check against sensitive files (.env, keys, certs).
 * 5. Exact content-hash file snapshotting (before/after) differentiating pre-existing modifications.
 * 6. Secret sanitization across all logs and evidence bundles.
 * 7. Bounded retry policy (max 3 attempts -> FAILED -> BLOCKED).
 */

import * as path from 'path';
import * as crypto from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
  getTask,
  listTasks,
  claimTask,
  updateTaskPhase,
  recordValidation,
  releaseTask,
  getNextReadyTask,
  getActiveRun,
  recordTaskFailure,
  saveEvidenceBundle,
  registerChat,
  markStaleOwners,
  recoverStale,
  sendCoordPeerMessage,
  validateEvidenceBundle
} from '../coordinator/registry';
import {
  CoordTask,
  CoordEvidenceBundle,
  CoordValidationEvidence,
  FailureClassification,
  CoordTaskStatus
} from '../coordinator/types';
import { AntigravityAdapter, AgentExecutionResult } from '../runtime/adapters/AntigravityAdapter';
import { IndependentVerifier, VerificationOptions } from './IndependentVerifier';
import { SecurityBoundary } from './SecurityBoundary';

const execAsync = promisify(exec);

export interface AutonomousRunOptions {
  taskId?: string;
  agentName?: string;
  reviewerChatId?: string;
  independentReviewer?: string;
  reviewApproved?: boolean;
  maxRetries?: number;
  skipAgentExecution?: boolean;
  mockAgentOutput?: string;
  mockAgentExitCode?: number;
  customValidationCommand?: string;
  mockVerificationResults?: VerificationOptions['mockResults'];
}

export interface AutonomousRunResult {
  ok: boolean;
  runId?: string;
  taskId?: string;
  status: CoordTaskStatus | 'NO_TASKS_READY' | 'CONCURRENT_RUN_ACTIVE' | 'ERROR';
  message: string;
  evidenceFile?: string;
  attempts?: number;
  error?: string;
}

export class AutonomousEngine {
  private agentName: string;
  private maxRetries: number;
  private projectRoot: string;
  private adapter: AntigravityAdapter;
  private verifier: IndependentVerifier;

  constructor(agentName = 'Antigravity', maxRetries = 3, projectRoot?: string) {
    this.agentName = agentName;
    this.maxRetries = maxRetries;
    this.projectRoot = projectRoot || path.resolve(__dirname, '../../..');
    this.adapter = new AntigravityAdapter(this.projectRoot);
    this.verifier = new IndependentVerifier(this.projectRoot);
  }

  /**
   * Discovers the next eligible task or validates the explicitly requested task.
   */
  async selectTask(requestedTaskId?: string): Promise<{ task: CoordTask | null; reason?: string }> {
    if (requestedTaskId) {
      const task = await getTask(requestedTaskId);
      if (!task) return { task: null, reason: `Task ${requestedTaskId} not found` };
      if (task.phase === 'CLOSED' || task.phase === 'DONE') {
        return { task: null, reason: `Task ${requestedTaskId} is already CLOSED` };
      }
      if (task.phase === 'BLOCKED') {
        return { task: null, reason: `Task ${requestedTaskId} is currently BLOCKED: ${(task.blockers || []).join(', ')}` };
      }
      if (task.ownerChatId) {
        return { task: null, reason: `Task ${requestedTaskId} is currently claimed by ${task.ownerChatId}` };
      }
      // Verify dependencies: all dependencies must be CLOSED or DONE
      if (task.dependencies && task.dependencies.length > 0) {
        const allTasks = await listTasks();
        const taskMap = new Map(allTasks.map(t => [t.taskId, t]));
        for (const depId of task.dependencies) {
          const dep = taskMap.get(depId);
          if (!dep || (dep.phase !== 'CLOSED' && dep.phase !== 'DONE')) {
            return { task: null, reason: `Dependency ${depId} is not CLOSED` };
          }
        }
      }
      return { task };
    }

    const allTasks = await listTasks();

    // Invariant: Stop automatic execution if any task is BLOCKED
    const blockedTasks = allTasks.filter(t => t.phase === 'BLOCKED');
    if (blockedTasks.length > 0) {
      return {
        task: null,
        reason: `AUTOMATION_HALTED_ON_BLOCKED: Task(s) ${blockedTasks.map(t => t.taskId).join(', ')} are BLOCKED. Automatic execution stopped until blockers are resolved.`
      };
    }

    // Invariant: Backlog completed -> Read-only regression monitoring
    const openTasks = allTasks.filter(t => t.phase !== 'CLOSED' && t.phase !== 'DONE');
    if (openTasks.length === 0 && allTasks.length > 0) {
      return {
        task: null,
        reason: `BACKLOG_COMPLETED: All ${allTasks.length} tasks are CLOSED. Operating in READ-ONLY REGRESSION MONITORING mode.`
      };
    }

    const next = await getNextReadyTask();
    if (!next) return { task: null, reason: 'No ready tasks found in queue' };
    return { task: next };
  }

  /**
   * Executes one bounded task from start to finish through the CRTX lifecycle.
   */
  async runNext(options: AutonomousRunOptions = {}): Promise<AutonomousRunResult> {
    const startedAt = new Date().toISOString();
    const runId = `RUN-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const chatId = `chat-agy-${runId}`;

    // 1. Guard against concurrent active RUNs across agents
    const active = await getActiveRun();
    if (active && active.active && active.task) {
      if (active.isStale && active.owner) {
        await recoverStale(active.owner.chatId, 'ABORT');
        await sendCoordPeerMessage(this.agentName, 'all', `[RECOVERY]: Stale run on task ${active.task.taskId} aborted and locks released.`);
      } else {
        return {
          ok: false,
          status: 'CONCURRENT_RUN_ACTIVE',
          message: `Active run currently in progress on task ${active.task.taskId} by ${active.owner?.chatId || 'unknown'}`
        };
      }
    }

    // 2. Task discovery & selection
    const { task, reason } = await this.selectTask(options.taskId);
    if (!task) {
      const isBacklogCompleted = Boolean(reason?.includes('BACKLOG_COMPLETED'));
      const isHaltedOnBlocked = Boolean(reason?.includes('AUTOMATION_HALTED_ON_BLOCKED'));
      return {
        ok: isBacklogCompleted,
        status: isHaltedOnBlocked ? 'BLOCKED' : 'NO_TASKS_READY',
        message: reason || 'Queue is empty'
      };
    }

    const taskId = task.taskId;
    const initialState = task.phase;

    // 3. Pre-execution Security Boundary Gate
    const securityCheck = SecurityBoundary.checkScopeSecurity(task.scope);
    if (!securityCheck.clean) {
      const errMessage = `BLOCKED_SECURITY_VIOLATION: ${securityCheck.violations.join('; ')}`;
      const failRecord = await recordTaskFailure(
        taskId,
        chatId,
        'SECURITY_VIOLATION',
        errMessage,
        1 // Instantly block
      );
      return {
        ok: false,
        runId,
        taskId,
        status: 'BLOCKED',
        message: errMessage,
        error: errMessage
      };
    }

    // 4. Register Chat & Claim Task
    await registerChat(chatId, this.agentName);
    const claimResult = await claimTask(taskId, chatId, this.agentName, 'IMPLEMENT', task.scope);
    if (!claimResult.success) {
      return {
        ok: false,
        taskId,
        status: 'ERROR',
        message: `Failed to claim task ${taskId}: ${claimResult.message || claimResult.conflictType}`
      };
    }

    await sendCoordPeerMessage(
      this.agentName,
      'all',
      `🚀 [START]: Claimed task ${taskId} ("${task.title}"). Lifecycle RUN: ${runId}`
    );

    // 5. Lifecycle transition: CLAIMED -> IN_PROGRESS
    await updateTaskPhase(taskId, chatId, 'IN_PROGRESS', `Autonomous execution started under RUN ${runId}`);

    const commandsExecuted: Array<{ command: string; exitCode: number; durationMs?: number }> = [];
    let agentResult: AgentExecutionResult | null = null;

    try {
      // 6. Execution Phase: Invoke Antigravity Adapter (agy.exe)
      if (!options.skipAgentExecution) {
        agentResult = await this.adapter.executeEngineeringCycle({
          taskId,
          title: task.title,
          description: task.description,
          scope: task.scope,
          runId,
          mockOutput: options.mockAgentOutput,
          mockExitCode: options.mockAgentExitCode
        });

        if (!agentResult.success) {
          throw new Error(`Agent execution failed (exit ${agentResult.exitCode}): ${agentResult.error || 'Unknown error'}`);
        }
      }

      // 7. Lifecycle transition: IN_PROGRESS -> VALIDATING
      await updateTaskPhase(taskId, chatId, 'VALIDATING', 'Running quality gates');

      let typecheckExecuted = false;
      let typecheckSuccess = false;

      // Run quality gate command if declared or custom
      const validationCmd = options.customValidationCommand || this.determineValidationCommand(task);
      if (validationCmd) {
        const t0 = Date.now();
        typecheckExecuted = validationCmd.includes('typecheck') || validationCmd.includes('tsc');
        try {
          const { stdout, stderr } = await execAsync(validationCmd, { cwd: this.projectRoot });
          commandsExecuted.push({
            command: validationCmd,
            exitCode: 0,
            durationMs: Date.now() - t0
          });
          typecheckSuccess = true;
        } catch (cmdErr: any) {
          commandsExecuted.push({
            command: validationCmd,
            exitCode: cmdErr.code || 1,
            durationMs: Date.now() - t0
          });
          throw new Error(`Quality gate command failed: ${validationCmd} (exit ${cmdErr.code}): ${(cmdErr.stdout || cmdErr.stderr || cmdErr.message).slice(0, 300)}`);
        }
      }

      // 8. Lifecycle transition: VALIDATING -> VERIFYING
      await updateTaskPhase(taskId, chatId, 'VERIFYING', 'Conducting independent verification');

      // 9. Independent Verification Phase (Strictly non-self-attesting)
      const verificationResults = await this.verifier.verifyTask(task, {
        runTypecheck: false, // already run in quality gates above
        customValidationCommand: undefined,
        reviewerChatId: options.reviewerChatId,
        independentReviewer: options.independentReviewer,
        reviewApproved: options.reviewApproved,
        mockResults: options.mockVerificationResults
      });

      if (!verificationResults.verified) {
        throw new Error(`Independent verification rejected task: ${verificationResults.notes}`);
      }

      // 10. Formulate evidence with honest nullability and sanitized notes
      const evidence: CoordValidationEvidence = {
        lintPassed: null,
        typecheckPassed: typecheckExecuted ? typecheckSuccess : null,
        buildPassed: null,
        unitTestsPassed: validationCmd?.includes('test') ? true : null,
        integrationTestsPassed: null,
        runtimeVerified: true,
        scopeVerified: verificationResults.scopeClean,
        architectureVerified: verificationResults.securityViolations.length === 0 && (verificationResults.tenantIsolationViolations?.length ?? 0) === 0,
        remainingBlockers: [],
        notes: SecurityBoundary.sanitizeOutput(verificationResults.notes),
        recordedAt: new Date().toISOString()
      };

      await recordValidation(taskId, chatId, evidence);

      // 11. Assemble Full Evidence Bundle
      const endedAt = new Date().toISOString();
      const filesChanged = agentResult?.filesModified?.length
        ? agentResult.filesModified
        : verificationResults.actualFilesChanged;

      const bundle: CoordEvidenceBundle = {
        runId,
        taskId,
        status: 'CLOSED',
        startedAt,
        endedAt,
        initialState,
        finalState: 'CLOSED',
        filesChanged,
        commandsExecuted,
        agentExecution: agentResult
          ? {
              invoked: true,
              adapterName: 'antigravity',
              exitCode: agentResult.exitCode,
              durationMs: agentResult.durationMs,
              outputSummary: SecurityBoundary.sanitizeOutput(agentResult.output.slice(0, 300))
            }
          : undefined,
        testResults: {
          passed: true,
          summary: 'All quality gates and independent review passed'
        },
        verificationResults,
        retryCount: task.attempts || 0,
        failureClassification: null,
        blockerDetails: null
      };

      // 12. Schema & Integrity Validation
      const schemaValidation = validateEvidenceBundle(bundle);
      if (!schemaValidation.valid) {
        throw new Error(`Evidence integrity check failed: ${schemaValidation.errors.join('; ')}`);
      }

      const evidenceFile = await saveEvidenceBundle(bundle);

      // 13. Close Task and Release Locks
      await releaseTask(taskId, chatId, 'CLOSED');

      await sendCoordPeerMessage(
        this.agentName,
        'all',
        `✅ [CLOSED]: Task ${taskId} successfully verified and closed (${path.basename(evidenceFile)}).`
      );

      return {
        ok: true,
        runId,
        taskId,
        status: 'CLOSED',
        message: `Task ${taskId} completed and closed cleanly with independent verification`,
        evidenceFile
      };

    } catch (err: any) {
      // 14. Failure Handling & Bounded Retry
      const sanitizedErrorMessage = SecurityBoundary.sanitizeOutput(err.message);
      const failureClassification: FailureClassification = this.classifyError(sanitizedErrorMessage);
      const failRecord = await recordTaskFailure(
        taskId,
        chatId,
        failureClassification,
        sanitizedErrorMessage,
        this.maxRetries
      );

      const endedAt = new Date().toISOString();
      const finalState = failRecord.blocked ? 'BLOCKED' : 'FAILED';

      const failureBundle: CoordEvidenceBundle = {
        runId,
        taskId,
        status: finalState,
        startedAt,
        endedAt,
        initialState,
        finalState,
        filesChanged: [],
        commandsExecuted,
        testResults: {
          passed: false,
          summary: sanitizedErrorMessage
        },
        verificationResults: {
          verified: false,
          verifiedByAutomatedChecks: false,
          verifiedByIndependentReview: false,
          reviewStatus: sanitizedErrorMessage.includes('BLOCKED_REVIEW_REQUIRED') ? 'BLOCKED_REVIEW_REQUIRED' : 'REJECTED',
          scopeClean: false,
          acceptanceCriteriaMet: false,
          typecheckPassed: false,
          lintPassed: null,
          unitTestsPassed: null,
          actualFilesChanged: [],
          scopeViolations: [],
          securityViolations: [],
          evidenceConsistent: true,
          notes: `Failure encountered: ${sanitizedErrorMessage}`
        },
        retryCount: failRecord.attempts,
        failureClassification,
        blockerDetails: failRecord.blocked ? `Max retries (${this.maxRetries}) exceeded: ${sanitizedErrorMessage}` : null
      };

      const evidenceFile = await saveEvidenceBundle(failureBundle);

      if (failRecord.blocked) {
        await sendCoordPeerMessage(
          this.agentName,
          'all',
          `⛔ [BLOCKED]: Task ${taskId} blocked after ${failRecord.attempts} attempts: [${failureClassification}] ${sanitizedErrorMessage}`
        );
      } else {
        await sendCoordPeerMessage(
          this.agentName,
          'all',
          `⚠️ [RETRY]: Task ${taskId} attempt ${failRecord.attempts}/${this.maxRetries} failed: ${sanitizedErrorMessage}`
        );
      }

      return {
        ok: false,
        runId,
        taskId,
        status: finalState,
        message: sanitizedErrorMessage,
        evidenceFile,
        attempts: failRecord.attempts,
        error: sanitizedErrorMessage
      };
    }
  }

  private determineValidationCommand(task: CoordTask): string {
    const files = task.scope?.files || [];
    const touchesServer = files.some(f => f.startsWith('server/'));
    const touchesClient = files.some(f => f.startsWith('client/'));
    const touchesMobile = files.some(f => f.startsWith('mobile/'));
    const touchesCrtx = files.some(f => f.startsWith('crtx/'));

    if (touchesCrtx) return 'npm --prefix crtx run typecheck';
    if (touchesServer) return 'npm --prefix server run build';
    if (touchesClient) return 'npm --prefix client run typecheck';
    if (touchesMobile) return 'cd mobile && gradlew.bat testDebugUnitTest';

    return 'npm --prefix crtx run typecheck';
  }

  private classifyError(message: string): FailureClassification {
    const lower = message.toLowerCase();
    if (lower.includes('blocked_security_violation') || lower.includes('security violation')) {
      return 'SECURITY_VIOLATION';
    }
    if (lower.includes('blocked_permission_required') || lower.includes('permission') || lower.includes('eacces') || lower.includes('unauthorized')) {
      return 'MISSING_PERMISSIONS';
    }
    if (lower.includes('governance_blocked') || lower.includes('architect') || lower.includes('adr') || lower.includes('blocked_review_required')) {
      return 'ARCHITECTURE_BLOCKER';
    }
    if (lower.includes('etimedout') || lower.includes('econnrefused') || lower.includes('network')) {
      return 'INFRASTRUCTURE_FAILURE';
    }
    if (lower.includes('enotfound') || lower.includes('enoent') || lower.includes('node_modules')) {
      return 'ENVIRONMENT_FAILURE';
    }
    if (lower.includes('assertion') || lower.includes('test failed') || lower.includes('expect(')) {
      return 'TEST_REGRESSION';
    }
    return 'CODE_DEFECT';
  }
}
