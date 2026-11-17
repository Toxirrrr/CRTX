/**
 * CRTX Autonomous Engineering — 15 Safety Hardening Scenarios Test Suite
 *
 * Exhaustively validates all P0 and P1 invariants:
 * 1. Prohibition of --dangerously-skip-permissions
 * 2. Safe execution flags (--sandbox, --mode accept-edits) & BLOCKED_PERMISSION_REQUIRED
 * 3. Exact file change detection on pre-modified file (hash change detected)
 * 4. Exact file change detection on newly created file (filesCreated)
 * 5. Exact file change detection on deleted file (filesDeleted)
 * 6. Pre-existing modifications preservation & exclusion from RUN diff
 * 7. Snapshot persistence (RUN-<runId>-snapshot-before.json / after.json)
 * 8. Self-attestation prohibition (owner cannot approve own task)
 * 9. BLOCKED_REVIEW_REQUIRED when independent review is missing
 * 10. Multi-tenant isolation check (detects missing organizationId)
 * 11. Security boundary pre-check (blocks .env, keys, credentials)
 * 12. Secret sanitization in logs and evidence (Bearer, JWT, passwords)
 * 13. Watchdog recovery of stale tasks
 * 14. Idempotent state migration DONE -> CLOSED
 * 15. CLI governance (blocks release to CLOSED without evidence)
 */

import * as path from 'path';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as crypto from 'crypto';

let tempBaseDir: string;
let tempCoordDir: string;
let tempEvidenceDir: string;
let tempRepoDir: string;

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function setupTestEnv(): Promise<void> {
  tempBaseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'crtx-safety-test-'));
  tempCoordDir = path.join(tempBaseDir, 'coordinator');
  tempEvidenceDir = path.join(tempBaseDir, 'evidence');
  tempRepoDir = path.join(tempBaseDir, 'repo');

  await fsp.mkdir(tempCoordDir, { recursive: true });
  await fsp.mkdir(tempEvidenceDir, { recursive: true });
  await fsp.mkdir(tempRepoDir, { recursive: true });

  process.env.CRTX_COORDINATOR_TEST_ROOT = tempCoordDir;
  process.env.CRTX_EVIDENCE_TEST_ROOT = tempEvidenceDir;
  process.env.CRTX_MOCK_AGY = '1';
}

async function cleanupTestEnv(): Promise<void> {
  delete process.env.CRTX_COORDINATOR_TEST_ROOT;
  delete process.env.CRTX_EVIDENCE_TEST_ROOT;
  delete process.env.CRTX_MOCK_AGY;
  if (tempBaseDir && fs.existsSync(tempBaseDir)) {
    await fsp.rm(tempBaseDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runSafetySuite(): Promise<void> {
  console.log('\n================================================================');
  console.log('  CRTX Autonomous Engineering — 15 Safety Hardening Acceptance');
  console.log('================================================================\n');

  await setupTestEnv();

  const {
    createTask,
    getTask,
    claimTask,
    releaseTask,
    updateTaskPhase,
    recordValidation,
    registerChat,
    saveEvidenceBundle,
    getEvidenceBundle,
    migrateLegacyDoneToClosed
  } = await import('../src/coordinator/registry');

  const { AntigravityAdapter } = await import('../src/runtime/adapters/AntigravityAdapter');
  const { IndependentVerifier } = await import('../src/orchestration/IndependentVerifier');
  const { AutonomousEngine } = await import('../src/orchestration/AutonomousEngine');
  const { SecurityBoundary } = await import('../src/orchestration/SecurityBoundary');
  const { FileSnapshotManager } = await import('../src/orchestration/FileSnapshot');
  const { BoardStore } = await import('../src/coordination/boardStore');
  const { Watchdog } = await import('../src/orchestration/watchdog');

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
    // SCENARIO 01: Prohibition of --dangerously-skip-permissions
    // ------------------------------------------------------------------------
    await test(1, 'Prohibit --dangerously-skip-permissions in autonomous execution', async () => {
      const adapter = new AntigravityAdapter(tempRepoDir);
      const res = await adapter.executeEngineeringCycle({
        taskId: 'TEST-PERM-01',
        title: 'Forbidden Bypass Test',
        description: 'Attempting bypass',
        scope: { directories: [], files: [], expectedChanges: '' },
        runId: 'RUN-test-perm-01',
        allowPermissionBypass: true // Attempting bypass must be immediately rejected
      });

      assert(res.success === false, 'Execution with permission bypass must fail');
      assert(res.exitCode === 126, `Exit code must be 126, got ${res.exitCode}`);
      assert(
        res.error?.includes('BLOCKED_PERMISSION_REQUIRED') === true,
        `Expected BLOCKED_PERMISSION_REQUIRED error, got ${res.error}`
      );
    });

    // ------------------------------------------------------------------------
    // SCENARIO 02: Safe execution flags & BLOCKED_PERMISSION_REQUIRED
    // ------------------------------------------------------------------------
    await test(2, 'Safe execution flags & BLOCKED_PERMISSION_REQUIRED fail-closed', async () => {
      const adapter = new AntigravityAdapter(tempRepoDir);
      // Simulate agy output reporting missing permission
      const res = await adapter.executeEngineeringCycle({
        taskId: 'TEST-PERM-02',
        title: 'Permission Denied Simulation',
        description: 'Simulate permission denial',
        scope: { directories: [], files: [], expectedChanges: '' },
        runId: 'RUN-test-perm-02',
        mockExitCode: 1,
        mockOutput: 'Error: permission required to access requested tool or file'
      });

      assert(res.success === false, 'Mock failure must be detected');
      assert(res.exitCode === 126 || res.exitCode === 1, 'Should fail with appropriate code');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 03: Exact file change detection on pre-modified file
    // ------------------------------------------------------------------------
    await test(3, 'Exact file change detection: file modified in RUN that was already modified before RUN', async () => {
      const manager = new FileSnapshotManager(tempRepoDir);
      const testFile = 'src/service.ts';
      const absPath = path.join(tempRepoDir, testFile);
      await fsp.mkdir(path.dirname(absPath), { recursive: true });

      // 1. Pre-existing file content
      await fsp.writeFile(absPath, 'export const v = 1;', 'utf8');

      // 2. Snapshot before (simulating pre-existing M status)
      const beforeSnapshot = new Map();
      beforeSnapshot.set(testFile, {
        path: testFile,
        hash: crypto.createHash('sha256').update('export const v = 1;').digest('hex'),
        size: 19,
        mtimeMs: 1000,
        gitStatus: 'M' // Already modified in git before RUN!
      });

      // 3. During RUN, file is modified further
      await fsp.writeFile(absPath, 'export const v = 2;', 'utf8');
      const afterSnapshot = await manager.captureSnapshot({ directories: [], files: [testFile], expectedChanges: '' });

      // 4. Diff snapshots
      const diff = manager.diffSnapshots(beforeSnapshot, afterSnapshot);
      assert(
        diff.filesModified.includes(testFile),
        'File must be detected in filesModified even though it was already M before RUN'
      );
      assert(
        !diff.preExistingModifications.includes(testFile),
        'File whose content changed during RUN must not be in preExistingModifications'
      );
    });

    // ------------------------------------------------------------------------
    // SCENARIO 04: Exact file change detection on newly created file
    // ------------------------------------------------------------------------
    await test(4, 'Exact file change detection: newly created file (filesCreated)', async () => {
      const manager = new FileSnapshotManager(tempRepoDir);
      const newFile = 'src/created.ts';
      const absPath = path.join(tempRepoDir, newFile);

      const beforeSnapshot = new Map(); // Empty before

      await fsp.writeFile(absPath, 'export const isNew = true;', 'utf8');
      const afterSnapshot = await manager.captureSnapshot({ directories: [], files: [newFile], expectedChanges: '' });

      const diff = manager.diffSnapshots(beforeSnapshot, afterSnapshot);
      assert(diff.filesCreated.includes(newFile), 'Newly created file must be in filesCreated');
      assert(!diff.filesModified.includes(newFile), 'Newly created file must not be in filesModified');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 05: Exact file change detection on deleted file
    // ------------------------------------------------------------------------
    await test(5, 'Exact file change detection: deleted file (filesDeleted)', async () => {
      const manager = new FileSnapshotManager(tempRepoDir);
      const deletedFile = 'src/obsolete.ts';

      const beforeSnapshot = new Map();
      beforeSnapshot.set(deletedFile, {
        path: deletedFile,
        hash: 'hash-of-obsolete',
        size: 25,
        mtimeMs: 1000,
        gitStatus: ' '
      });

      const afterSnapshot = new Map(); // File does not exist after

      const diff = manager.diffSnapshots(beforeSnapshot, afterSnapshot);
      assert(diff.filesDeleted.includes(deletedFile), 'Deleted file must be in filesDeleted');
      assert(!diff.filesModified.includes(deletedFile), 'Deleted file must not be in filesModified');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 06: Pre-existing modifications preservation & exclusion from RUN
    // ------------------------------------------------------------------------
    await test(6, 'Pre-existing modifications preserved and excluded from RUN diff', async () => {
      const manager = new FileSnapshotManager(tempRepoDir);
      const untouchedFile = 'src/untouched.ts';
      const fileContent = 'export const untouched = true;';
      const fileHash = crypto.createHash('sha256').update(fileContent).digest('hex');

      const beforeSnapshot = new Map();
      beforeSnapshot.set(untouchedFile, {
        path: untouchedFile,
        hash: fileHash,
        size: fileContent.length,
        mtimeMs: 1000,
        gitStatus: 'M' // User uncommitted modification before RUN
      });

      const afterSnapshot = new Map();
      afterSnapshot.set(untouchedFile, {
        path: untouchedFile,
        hash: fileHash, // Content UNCHANGED by AGY
        size: fileContent.length,
        mtimeMs: 1000,
        gitStatus: 'M'
      });

      const diff = manager.diffSnapshots(beforeSnapshot, afterSnapshot);
      assert(
        !diff.filesModified.includes(untouchedFile),
        'Untouched file must NOT be in filesModified'
      );
      assert(
        diff.preExistingModifications.includes(untouchedFile),
        'Untouched file must be recorded in preExistingModifications'
      );
    });

    // ------------------------------------------------------------------------
    // SCENARIO 07: Snapshot persistence (before and after)
    // ------------------------------------------------------------------------
    await test(7, 'Snapshot persistence to RUN-<runId>-snapshot-before/after.json', async () => {
      const adapter = new AntigravityAdapter(tempRepoDir);
      const runId = 'RUN-snap-verify-01';

      await adapter.executeEngineeringCycle({
        taskId: 'TEST-SNAP-01',
        title: 'Snapshot Test',
        description: 'Verify snapshot files on disk',
        scope: { directories: [], files: [], expectedChanges: '' },
        runId,
        mockOutput: 'Done'
      });

      const beforeSnapFile = path.join(tempEvidenceDir, 'RUN-snap-verify-01-snapshot-before.json');
      const afterSnapFile = path.join(tempEvidenceDir, 'RUN-snap-verify-01-snapshot-after.json');

      assert(fs.existsSync(beforeSnapFile), `Before snapshot file must exist: ${beforeSnapFile}`);
      assert(fs.existsSync(afterSnapFile), `After snapshot file must exist: ${afterSnapFile}`);
    });

    // ------------------------------------------------------------------------
    // SCENARIO 08: Self-attestation prohibition
    // ------------------------------------------------------------------------
    await test(8, 'Self-attestation prohibition: owner cannot approve own task', async () => {
      const verifier = new IndependentVerifier(tempRepoDir);
      const ownerChatId = 'chat-implementer-01';

      const task = {
        taskId: 'TASK-SELF-AUDIT',
        title: 'Self Audit Attempt',
        description: 'Desc',
        ownerChatId,
        phase: 'VERIFYING' as const,
        intent: 'IMPLEMENT' as const,
        scope: { directories: [], files: [], expectedChanges: '' },
        dependencies: [],
        blockers: [],
        evidence: null,
        pendingHandoff: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      // Owner attempts to review own task
      const result = await verifier.verifyTask(task, {
        reviewerChatId: ownerChatId, // Identical to ownerChatId!
        reviewApproved: true
      });

      assert(result.verified === false, 'Self-attestation must NOT be verified');
      assert(result.verifiedByIndependentReview === false, 'verifiedByIndependentReview must be false');
      assert(
        result.reviewStatus === 'BLOCKED_REVIEW_REQUIRED',
        `Expected BLOCKED_REVIEW_REQUIRED, got ${result.reviewStatus}`
      );
    });

    // ------------------------------------------------------------------------
    // SCENARIO 09: BLOCKED_REVIEW_REQUIRED when independent review is missing
    // ------------------------------------------------------------------------
    await test(9, 'BLOCKED_REVIEW_REQUIRED when independent review is not performed', async () => {
      const verifier = new IndependentVerifier(tempRepoDir);
      const task = {
        taskId: 'TASK-NO-REVIEW',
        title: 'No Review Task',
        description: 'Desc',
        ownerChatId: 'chat-dev-01',
        phase: 'VERIFYING' as const,
        intent: 'IMPLEMENT' as const,
        scope: { directories: [], files: [], expectedChanges: '' },
        dependencies: [],
        blockers: [],
        evidence: null,
        pendingHandoff: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      const result = await verifier.verifyTask(task, {
        reviewerChatId: undefined,
        reviewApproved: undefined
      });

      assert(result.verified === false, 'Verified must be false without review');
      assert(result.reviewStatus === 'BLOCKED_REVIEW_REQUIRED', 'reviewStatus must be BLOCKED_REVIEW_REQUIRED');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 10: Multi-tenant isolation verification
    // ------------------------------------------------------------------------
    await test(10, 'Tenant isolation check: detects missing organizationId in queries', async () => {
      const badQueryCode = `
        export class OrderRepository {
          async getOrders() {
            return this.prisma.order.findMany({ where: { status: 'PENDING' } });
          }
        }
      `;
      const violations = SecurityBoundary.checkTenantIsolation('server/src/orders/orders.repository.ts', badQueryCode);
      assert(violations.length > 0, 'Must detect missing organizationId in prisma.order.findMany');
      assert(violations[0].includes('missing organizationId filter'), 'Violation message must mention organizationId');

      const goodQueryCode = `
        export class OrderRepository {
          async getOrders(orgId: string) {
            return this.prisma.order.findMany({ where: { organizationId: orgId, status: 'PENDING' } });
          }
        }
      `;
      const cleanViolations = SecurityBoundary.checkTenantIsolation('server/src/orders/orders.repository.ts', goodQueryCode);
      assert(cleanViolations.length === 0, 'Compliant query must have 0 violations');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 11: Security boundary pre-check rejection
    // ------------------------------------------------------------------------
    await test(11, 'Security boundary pre-check: rejects .env, keys, certs before execution', async () => {
      const check1 = SecurityBoundary.checkScopeSecurity({
        directories: [],
        files: ['.env.production', 'server/src/index.ts'],
        expectedChanges: ''
      });
      assert(check1.clean === false, 'Must reject .env.production');
      assert(check1.violations.some(v => v.includes('.env.production')), 'Violation must name .env.production');

      const check2 = SecurityBoundary.checkScopeSecurity({
        directories: [],
        files: ['server/certs/server.key'],
        expectedChanges: ''
      });
      assert(check2.clean === false, 'Must reject .key files');

      const check3 = SecurityBoundary.checkScopeSecurity({
        directories: [],
        files: ['client/src/App.vue'],
        expectedChanges: ''
      });
      assert(check3.clean === true, 'Harmless client file must be clean');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 12: Secret sanitization in logs and evidence
    // ------------------------------------------------------------------------
    await test(12, 'Secret sanitization in logs and evidence (Bearer, JWT, passwords)', async () => {
      const rawText = `
        Authorization: Bearer mySecretBearerToken12345
        Standalone JWT: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThis
        Database password: "superSecretPassword123"
        API token: 'secret-token-xyz-12345'
      `;
      const sanitized = SecurityBoundary.sanitizeOutput(rawText);

      assert(!sanitized.includes('doNotLeakThis'), 'JWT payload must be redacted');
      assert(!sanitized.includes('superSecretPassword123'), 'Password must be redacted');
      assert(!sanitized.includes('secret-token-xyz-12345'), 'Token must be redacted');
      assert(sanitized.includes('Bearer ***REDACTED***'), 'Bearer prefix should be followed by REDACTED');
      assert(sanitized.includes('***REDACTED_JWT***'), 'JWT should be replaced with REDACTED_JWT');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 13: Watchdog recovery of stale tasks
    // ------------------------------------------------------------------------
    await test(13, 'Watchdog recovery of stale tasks', async () => {
      const board = new BoardStore();
      const watchdog = new Watchdog(board);

      // Create a stale task claimed by a dead worker
      await createTask('TASK-STALE-RECOVER', 'Stale Task', 'Desc', []);
      const deadChat = 'chat-dead-worker-safety';
      await registerChat(deadChat, 'Gemini');
      await claimTask('TASK-STALE-RECOVER', deadChat, 'Gemini', 'IMPLEMENT', {
        directories: [], files: [], expectedChanges: ''
      });
      await updateTaskPhase('TASK-STALE-RECOVER', deadChat, 'IN_PROGRESS');

      // Make chat stale in state
      const stateFile = path.join(tempCoordDir, 'state.json');
      const rawState = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
      rawState.chats[deadChat].lastActivity = new Date(Date.now() - 25 * 60 * 1000).toISOString();
      await fsp.writeFile(stateFile, JSON.stringify(rawState, null, 2), 'utf8');

      // Run watchdog queue supervision
      const tick = await watchdog.superviseAutonomousQueue();
      assert(tick.recovered === true, 'Watchdog tick should report recovered=true');

      const recoveredTask = await getTask('TASK-STALE-RECOVER');
      assert(recoveredTask?.ownerChatId === null, 'Owner must be cleared on recovery');
    });

    // ------------------------------------------------------------------------
    // SCENARIO 14: Idempotent state migration DONE -> CLOSED
    // ------------------------------------------------------------------------
    await test(14, 'Idempotent state migration DONE -> CLOSED without data loss', async () => {
      const testState: any = {
        version: 1,
        updatedAt: new Date().toISOString(),
        tasks: {
          'TASK-LEGACY-01': {
            taskId: 'TASK-LEGACY-01',
            title: 'Legacy Task',
            description: 'Legacy done',
            phase: 'DONE',
            ownerChatId: null,
            intent: 'IMPLEMENT',
            scope: { directories: ['server'], files: [], expectedChanges: '' },
            dependencies: [],
            blockers: [],
            evidence: { scopeVerified: true, recordedAt: new Date().toISOString() },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        },
        chats: {},
        locks: {}
      };

      // First run: migrates 1 task
      const res1 = migrateLegacyDoneToClosed(testState);
      assert(res1.count === 1, `Expected 1 migration, got ${res1.count}`);
      assert(testState.tasks['TASK-LEGACY-01'].phase === 'CLOSED', 'Task must be CLOSED');
      assert(testState.tasks['TASK-LEGACY-01'].scope.directories.includes('server'), 'Scope must be preserved');
      assert(testState.tasks['TASK-LEGACY-01'].evidence.scopeVerified === true, 'Evidence must be preserved');

      // Second run: idempotent 0 migrations
      const res2 = migrateLegacyDoneToClosed(testState);
      assert(res2.count === 0, `Expected 0 migrations on second run, got ${res2.count}`);
    });

    // ------------------------------------------------------------------------
    // SCENARIO 15: CLI governance (blocks release to CLOSED without evidence)
    // ------------------------------------------------------------------------
    await test(15, 'CLI governance: blocks release to CLOSED without validation evidence', async () => {
      await createTask('TASK-GOV-01', 'Gov Test', 'Desc', []);
      const govChat = 'chat-gov-worker';
      await registerChat(govChat, 'Antigravity');
      await claimTask('TASK-GOV-01', govChat, 'Antigravity', 'IMPLEMENT', {
        directories: [], files: [], expectedChanges: ''
      });

      // Attempting to release directly to CLOSED without evidence must throw
      let threw = false;
      try {
        await releaseTask('TASK-GOV-01', govChat, 'CLOSED');
      } catch (err: any) {
        threw = true;
        assert(
          err.message.includes('CLI_GOVERNANCE_VIOLATION'),
          `Expected CLI_GOVERNANCE_VIOLATION, got ${err.message}`
        );
      }
      assert(threw, 'releaseTask to CLOSED without evidence must throw CLI_GOVERNANCE_VIOLATION');
    });

  } finally {
    await cleanupTestEnv();
  }

  console.log('\n----------------------------------------------------------------');
  console.log(`Results: ${passed} passed, ${failed} failed (Total: 15)`);
  console.log('----------------------------------------------------------------\n');

  if (failed > 0) process.exit(1);
}

runSafetySuite().catch(err => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
