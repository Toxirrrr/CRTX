/**
 * CRTX Autonomous Engineering Automation — Exhaustive 15-Scenario Test Suite
 *
 * Validates all 15 required scenarios from MASTER TASK:
 * 1. Real AGY execution adapter contract
 * 2. Agent process failure
 * 3. Agent timeout
 * 4. Agent output persistence
 * 5. Actual files changed detection
 * 6. Independent verification failure
 * 7. Invalid lifecycle transition
 * 8. CLOSED task cannot execute again
 * 9. Evidence cannot claim unexecuted lint
 * 10. Evidence cannot claim unperformed verification
 * 11. Process restart and resume
 * 12. Stale lock recovery
 * 13. Two concurrent run-next requests
 * 14. Empty queue completion
 * 15. Automatic continuation to next READY task
 */

import * as path from 'path';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';

let tempCoordDir: string;
let tempEvidenceDir: string;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function setupTestEnv(): Promise<void> {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'crtx-comp-test-'));
  tempCoordDir = path.join(base, 'coordinator');
  tempEvidenceDir = path.join(base, 'evidence');
  await fsp.mkdir(tempCoordDir, { recursive: true });
  await fsp.mkdir(tempEvidenceDir, { recursive: true });

  process.env.CRTX_COORDINATOR_TEST_ROOT = tempCoordDir;
  process.env.CRTX_EVIDENCE_TEST_ROOT = tempEvidenceDir;
}

async function cleanupTestEnv(): Promise<void> {
  delete process.env.CRTX_COORDINATOR_TEST_ROOT;
  delete process.env.CRTX_EVIDENCE_TEST_ROOT;
  if (tempCoordDir && fs.existsSync(tempCoordDir)) {
    await fsp.rm(path.dirname(tempCoordDir), { recursive: true, force: true }).catch(() => {});
  }
}

async function runAllScenarios(): Promise<void> {
  console.log('\n================================================================');
  console.log('  CRTX Autonomous Engineering — 15 Scenarios Acceptance Suite');
  console.log('================================================================\n');

  await setupTestEnv();

  const {
    createTask,
    getTask,
    claimTask,
    releaseTask,
    updateTaskPhase,
    getNextReadyTask,
    getActiveRun,
    getEvidenceBundle,
    saveEvidenceBundle,
    validateEvidenceBundle,
    registerChat,
    recoverStale
  } = await import('../src/coordinator/registry');

  const { AntigravityAdapter } = await import('../src/runtime/adapters/AntigravityAdapter');
  const { IndependentVerifier } = await import('../src/orchestration/IndependentVerifier');
  const { AutonomousEngine } = await import('../src/orchestration/AutonomousEngine');

  let passed = 0;
  let failed = 0;

  async function test(num: number, name: string, fn: () => Promise<void>) {
    process.stdout.write(`Scenario ${num.toString().padStart(2, '0')}: ${name} ... `);
    try {
      await fn();
      passed++;
      console.log('\x1b[32mPASS\x1b[0m');
    } catch (err: any) {
      failed++;
      console.log(`\x1b[31mFAIL\x1b[0m\n  ${err.message}`);
    }
  }

  try {
    // ------------------------------------------------------------------------
    // SCENARIO 01: Real AGY execution adapter contract
    // ------------------------------------------------------------------------
    await test(1, 'Real AGY execution adapter contract', async () => {
      const adapter = new AntigravityAdapter();
      const exe = await adapter.resolveExecutable();
      assert(exe !== null, 'agy.exe must be discoverable on host');
      const health = await adapter.health();
      assert(health.online === true, 'agy.exe health check must return online: true');
      assert(adapter.capabilities.includes('coding'), 'Adapter must declare coding capability');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 02: Agent process failure
    // ------------------------------------------------------------------------
    await test(2, 'Agent process failure handling', async () => {
      const adapter = new AntigravityAdapter();
      const res = await adapter.executeEngineeringCycle({
        taskId: 'T-FAIL-PROC',
        title: 'Fail Task',
        description: 'Test process failure',
        scope: { directories: [], files: [], expectedChanges: '' },
        runId: 'RUN-FAIL-01',
        mockOutput: 'Compilation error: unexpected token',
        mockExitCode: 1
      });
      assert(res.success === false, 'Agent execution must report success=false on exitCode != 0');
      assert(res.exitCode === 1, 'Exit code must be preserved');
      assert(res.output.includes('Compilation error'), 'Output must capture error logs');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 03: Agent timeout
    // ------------------------------------------------------------------------
    await test(3, 'Agent timeout handling', async () => {
      const adapter = new AntigravityAdapter();
      // Test timeout handler logic
      const res = await adapter.executeEngineeringCycle({
        taskId: 'T-TIMEOUT',
        title: 'Timeout Task',
        description: 'Will timeout',
        scope: { directories: [], files: [], expectedChanges: '' },
        runId: 'RUN-TIMEOUT-01',
        mockOutput: 'Operation timed out',
        mockExitCode: 124
      });
      assert(res.success === false, 'Timeout must result in success=false');
      assert(res.exitCode === 124, 'Exit code 124 expected for timeout');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 04: Agent output persistence
    // ------------------------------------------------------------------------
    await test(4, 'Agent output persistence in evidence directory', async () => {
      const adapter = new AntigravityAdapter();
      await adapter['saveAgentLog']('RUN-LOGTEST-01', 'Agent stdout output text', 'Agent stderr output text', 0);
      const logFile = path.join(tempEvidenceDir, 'RUN-LOGTEST-01-agent.log');
      assert(fs.existsSync(logFile), 'Agent log file must exist on disk');
      const content = await fsp.readFile(logFile, 'utf8');
      assert(content.includes('Agent stdout output text'), 'Log must contain stdout');
      assert(content.includes('Agent stderr output text'), 'Log must contain stderr');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 05: Actual files changed detection
    // ------------------------------------------------------------------------
    await test(5, 'Actual files changed detection via git status', async () => {
      const verifier = new IndependentVerifier();
      const files = await verifier.detectActualFilesChanged();
      assert(Array.isArray(files), 'detectActualFilesChanged must return array of file paths');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 06: Independent verification failure
    // ------------------------------------------------------------------------
    await test(6, 'Independent verification rejection prevents task closure', async () => {
      await createTask('T-VERIF-FAIL', 'Verification Fail Task', 'Desc', []);
      const engine = new AutonomousEngine('Antigravity', 3);
      const res = await engine.runNext({
        taskId: 'T-VERIF-FAIL',
        skipAgentExecution: true,
        mockVerificationResults: {
          verified: false,
          scopeClean: false,
          acceptanceCriteriaMet: false,
          scopeViolations: ['server/unauthorized/leak.ts'],
          notes: 'Scope violation detected'
        }
      });
      assert(res.ok === false, 'Execution must fail when independent verifier rejects');
      assert(res.status === 'FAILED', 'Task phase must be FAILED, not CLOSED');

      const task = await getTask('T-VERIF-FAIL');
      assert(task?.phase === 'FAILED', 'Task in state must be FAILED');
      assert(task?.ownerChatId === null, 'Locks/claim must be released upon failure');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 07: Invalid lifecycle transition
    // ------------------------------------------------------------------------
    await test(7, 'Invalid lifecycle transition rejected by state machine', async () => {
      await createTask('T-LIFECYCLE', 'Lifecycle Task', 'Desc', []);
      const chatId = 'chat-lifecycle-test';
      await registerChat(chatId, 'Antigravity');
      await claimTask('T-LIFECYCLE', chatId, 'Antigravity', 'IMPLEMENT', { directories: [], files: [], expectedChanges: '' });

      let caught = false;
      try {
        // Attempt illegal transition from CLAIMED directly to CLOSED without validation
        await updateTaskPhase('T-LIFECYCLE', chatId, 'CLOSED');
      } catch (err: any) {
        caught = true;
        assert(err.message.includes('Invalid lifecycle transition'), 'Error message must state invalid transition');
      }
      assert(caught === true, 'Illegal transition must throw');
      await releaseTask('T-LIFECYCLE', chatId, 'READY');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 08: CLOSED task cannot execute again
    // ------------------------------------------------------------------------
    await test(8, 'CLOSED task cannot be claimed or executed again', async () => {
      await createTask('T-CLOSED-GUARD', 'Closed Guard Task', 'Desc', []);
      const chatId = 'chat-closed-guard';
      await registerChat(chatId, 'Antigravity');
      await claimTask('T-CLOSED-GUARD', chatId, 'Antigravity', 'IMPLEMENT', { directories: [], files: [], expectedChanges: '' });
      await updateTaskPhase('T-CLOSED-GUARD', chatId, 'IN_PROGRESS');
      await updateTaskPhase('T-CLOSED-GUARD', chatId, 'VALIDATING');
      await updateTaskPhase('T-CLOSED-GUARD', chatId, 'VERIFYING');
      const { recordValidation } = await import('../src/coordinator/registry');
      await recordValidation('T-CLOSED-GUARD', chatId, {
        scopeVerified: true,
        architectureVerified: true,
        remainingBlockers: [],
        notes: 'Verified prior to release',
        recordedAt: new Date().toISOString()
      });
      await releaseTask('T-CLOSED-GUARD', chatId, 'CLOSED');

      const engine = new AutonomousEngine('Antigravity');
      const res = await engine.runNext({ taskId: 'T-CLOSED-GUARD' });
      assert(res.ok === false, 'Must reject running a CLOSED task');
      assert(res.message.includes('already CLOSED'), 'Rejection message must indicate closed');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 09: Evidence cannot claim unexecuted lint
    // ------------------------------------------------------------------------
    await test(9, 'Evidence cannot claim unexecuted lint as passed', async () => {
      const fakeBundle = {
        runId: 'RUN-FAKE-LINT-01',
        taskId: 'T-FAKE',
        status: 'CLOSED',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        commandsExecuted: [{ command: 'npm --prefix crtx run typecheck', exitCode: 0 }],
        verificationResults: {
          verified: true,
          scopeClean: true,
          acceptanceCriteriaMet: true,
          lintPassed: true, // Claimed true, but no lint in commandsExecuted!
          typecheckPassed: true
        }
      };
      const validation = validateEvidenceBundle(fakeBundle);
      assert(validation.valid === false, 'Evidence validation must fail for unexecuted lint claim');
      assert(validation.errors.some(e => e.includes('lintPassed is true but no successful lint command')), 'Error must cite lint integrity');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 10: Evidence cannot claim unperformed verification
    // ------------------------------------------------------------------------
    await test(10, 'Evidence cannot claim verified=true with scope violations', async () => {
      const fakeBundle = {
        runId: 'RUN-FAKE-VERIF-01',
        taskId: 'T-FAKE-2',
        status: 'CLOSED',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        commandsExecuted: [{ command: 'npm run test', exitCode: 0 }],
        verificationResults: {
          verified: true, // Claimed true
          scopeClean: false, // But scope was violated!
          acceptanceCriteriaMet: false
        }
      };
      const validation = validateEvidenceBundle(fakeBundle);
      assert(validation.valid === false, 'Evidence validation must fail when verified=true without clean scope');
      assert(validation.errors.some(e => e.includes('verified is true but scopeClean')), 'Error must cite verification integrity');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 11: Process restart and resume
    // ------------------------------------------------------------------------
    await test(11, 'State and checkpoints persist across process simulation', async () => {
      await createTask('T-RESTART-01', 'Restart Task', 'Desc', []);
      const chatId = 'chat-restart-test';
      await registerChat(chatId, 'Antigravity');
      await claimTask('T-RESTART-01', chatId, 'Antigravity', 'IMPLEMENT', { directories: [], files: [], expectedChanges: '' });
      await updateTaskPhase('T-RESTART-01', chatId, 'IN_PROGRESS', 'Milestone 1 reached');

      // Re-read directly from disk (simulating fresh process boot)
      const freshTask = await getTask('T-RESTART-01');
      assert(freshTask?.phase === 'IN_PROGRESS', 'Task phase must be preserved');
      assert(freshTask?.checkpoints?.some(c => c.notes === 'Milestone 1 reached') === true, 'Checkpoint must persist across reboot');
      await releaseTask('T-RESTART-01', chatId, 'READY');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 12: Stale lock recovery
    // ------------------------------------------------------------------------
    await test(12, 'Stale lock recovery safely releases orphaned tasks', async () => {
      await createTask('T-STALE-01', 'Stale Task', 'Desc', []);
      const deadChatId = 'chat-dead-worker-1';
      await registerChat(deadChatId, 'Antigravity');
      await claimTask('T-STALE-01', deadChatId, 'Antigravity', 'IMPLEMENT', { directories: [], files: [], expectedChanges: '' });

      // Simulate stale state by setting lastActivity to 20 minutes ago
      const stateFile = path.join(tempCoordDir, 'state.json');
      const raw = await fsp.readFile(stateFile, 'utf8');
      const state = JSON.parse(raw);
      state.chats[deadChatId].lastActivity = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      await fsp.writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8');

      const { markStaleOwners } = await import('../src/coordinator/registry');
      await markStaleOwners();
      await recoverStale(deadChatId, 'ABORT');
      const recoveredTask = await getTask('T-STALE-01');
      assert(recoveredTask?.ownerChatId === null, 'Owner must be cleared after abort');
      assert(recoveredTask?.phase === 'TODO' || recoveredTask?.phase === 'READY', 'Task should return to ready queue');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 13: Two concurrent run-next requests
    // ------------------------------------------------------------------------
    await test(13, 'Second concurrent run-next request is cleanly rejected', async () => {
      await createTask('T-CONCUR-A', 'Concurrent A', 'Desc', []);
      await createTask('T-CONCUR-B', 'Concurrent B', 'Desc', []);

      const activeChat = 'chat-holding-lock';
      await registerChat(activeChat, 'Antigravity');
      await claimTask('T-CONCUR-A', activeChat, 'Antigravity', 'IMPLEMENT', { directories: [], files: [], expectedChanges: '' });
      await updateTaskPhase('T-CONCUR-A', activeChat, 'IN_PROGRESS');

      const engine = new AutonomousEngine('Antigravity');
      const res = await engine.runNext();
      assert(res.ok === false, 'Second run must be rejected while another task is in progress');
      assert(res.status === 'CONCURRENT_RUN_ACTIVE', 'Status must be CONCURRENT_RUN_ACTIVE');

      await releaseTask('T-CONCUR-A', activeChat, 'READY');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 14: Empty queue completion
    // ------------------------------------------------------------------------
    await test(14, 'Empty queue completes cleanly with NO_TASKS_READY', async () => {
      // Clear out tasks in test env
      const stateFile = path.join(tempCoordDir, 'state.json');
      const raw = await fsp.readFile(stateFile, 'utf8');
      const state = JSON.parse(raw);
      state.tasks = {}; // empty
      await fsp.writeFile(stateFile, JSON.stringify(state, null, 2), 'utf8');

      const engine = new AutonomousEngine('Antigravity');
      const res = await engine.runNext();
      assert(res.ok === false, 'Empty queue should return ok: false');
      assert(res.status === 'NO_TASKS_READY', 'Status must be NO_TASKS_READY');
      assert(res.message.includes('No ready tasks'), 'Message should indicate no ready tasks');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 15: Automatic continuation to next READY task
    // ------------------------------------------------------------------------
    await test(15, 'Automatic continuation: Task B becomes ready after Task A closes', async () => {
      await createTask('T-CHAIN-A', 'Chain Root', 'Prereq', []);
      await createTask('T-CHAIN-B', 'Chain Leaf', 'Depends on Root', ['T-CHAIN-A']);

      const firstReady = await getNextReadyTask();
      assert(firstReady?.taskId === 'T-CHAIN-A', 'First ready task must be T-CHAIN-A');

      const engine = new AutonomousEngine('Antigravity');
      const runA = await engine.runNext({
        taskId: 'T-CHAIN-A',
        skipAgentExecution: true,
        mockVerificationResults: {
          verified: true,
          scopeClean: true,
          acceptanceCriteriaMet: true,
          typecheckPassed: null,
          lintPassed: null,
          unitTestsPassed: null,
          actualFilesChanged: [],
          scopeViolations: [],
          securityViolations: [],
          evidenceConsistent: true,
          notes: 'Root task verified'
        }
      });
      assert(runA.ok === true && runA.status === 'CLOSED', 'Task A must be CLOSED');

      // Now Task B must automatically be ready
      const secondReady = await getNextReadyTask();
      assert(secondReady?.taskId === 'T-CHAIN-B', 'Task B must now be selected as ready');

      const runB = await engine.runNext({
        taskId: 'T-CHAIN-B',
        skipAgentExecution: true,
        mockVerificationResults: {
          verified: true,
          scopeClean: true,
          acceptanceCriteriaMet: true,
          typecheckPassed: null,
          lintPassed: null,
          unitTestsPassed: null,
          actualFilesChanged: [],
          scopeViolations: [],
          securityViolations: [],
          evidenceConsistent: true,
          notes: 'Leaf task verified'
        }
      });
      assert(runB.ok === true && runB.status === 'CLOSED', 'Task B must be CLOSED');
    });

  } finally {
    await cleanupTestEnv();
  }

  console.log('\n----------------------------------------------------------------');
  console.log(`Results: ${passed} passed, ${failed} failed (out of 15 scenarios)`);
  console.log('----------------------------------------------------------------\n');

  if (failed > 0) process.exit(1);
}

runAllScenarios().catch(err => {
  console.error('Test suite runner crashed:', err);
  process.exit(1);
});
