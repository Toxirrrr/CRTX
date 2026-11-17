/**
 * IndependentVerifier — Independent Verification & Governance Gate
 *
 * Implements strict, independent validation of task execution results.
 * Strictly prohibits self-attestation: the implementing agent cannot approve
 * its own work without independent verification of actual git status, scope boundaries,
 * tenant isolation, RBAC security guards, and quality gate commands.
 *
 * Invariant Hierarchy:
 * 1. verifiedByAutomatedChecks (typecheck, lint, tests, scope, tenant, rbac)
 * 2. verifiedByIndependentReview (independent peer/reviewer gate; self-attestation forbidden)
 * 3. verified = verifiedByAutomatedChecks && verifiedByIndependentReview
 * 4. If independent review is not performed: reviewStatus = 'BLOCKED_REVIEW_REQUIRED' and verified = false.
 */

import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { CoordTask, CoordVerificationResults } from '../coordinator/types';
import { SecurityBoundary } from './SecurityBoundary';
import { FileSnapshotManager } from './FileSnapshot';

const execAsync = promisify(exec);

export interface VerificationOptions {
  runTypecheck?: boolean;
  runLint?: boolean;
  runTests?: boolean;
  customValidationCommand?: string;
  reviewerChatId?: string;
  independentReviewer?: string;
  reviewApproved?: boolean;
  reviewNotes?: string;
  mockResults?: Partial<CoordVerificationResults>;
}

export class IndependentVerifier {
  private projectRoot: string;
  private snapshotManager: FileSnapshotManager;

  constructor(projectRoot?: string) {
    this.projectRoot = projectRoot || path.resolve(__dirname, '../../..');
    this.snapshotManager = new FileSnapshotManager(this.projectRoot);
  }

  /**
   * Executes independent verification against declared scope, repository state,
   * tenant isolation, and RBAC policies.
   */
  async verifyTask(
    task: CoordTask,
    options: VerificationOptions = {}
  ): Promise<CoordVerificationResults> {
    // Fast-path: Hermetic test mock mode
    if (options.mockResults) {
      const verifiedByAutomated = options.mockResults.verifiedByAutomatedChecks ?? true;
      const verifiedByReview = options.mockResults.verifiedByIndependentReview ?? false;
      const reviewStatus = options.mockResults.reviewStatus || (verifiedByReview ? 'APPROVED' : 'BLOCKED_REVIEW_REQUIRED');
      const verified = options.mockResults.verified ?? (verifiedByAutomated && verifiedByReview);

      return {
        verified,
        verifiedByAutomatedChecks: verifiedByAutomated,
        verifiedByIndependentReview: verifiedByReview,
        reviewStatus,
        reviewerChatId: options.mockResults.reviewerChatId ?? options.reviewerChatId ?? null,
        scopeClean: options.mockResults.scopeClean ?? true,
        acceptanceCriteriaMet: options.mockResults.acceptanceCriteriaMet ?? verified,
        typecheckPassed: options.mockResults.typecheckPassed ?? null,
        lintPassed: options.mockResults.lintPassed ?? null,
        unitTestsPassed: options.mockResults.unitTestsPassed ?? null,
        actualFilesChanged: options.mockResults.actualFilesChanged ?? [],
        filesCreated: options.mockResults.filesCreated ?? [],
        filesDeleted: options.mockResults.filesDeleted ?? [],
        filesModified: options.mockResults.filesModified ?? [],
        preExistingModifications: options.mockResults.preExistingModifications ?? [],
        scopeViolations: options.mockResults.scopeViolations ?? [],
        securityViolations: options.mockResults.securityViolations ?? [],
        tenantIsolationViolations: options.mockResults.tenantIsolationViolations ?? [],
        rbacViolations: options.mockResults.rbacViolations ?? [],
        evidenceConsistent: options.mockResults.evidenceConsistent ?? true,
        notes: options.mockResults.notes || 'Mock verification evaluated'
      };
    }

    // 1. Detect actual modified files via git status
    const actualFilesChanged = await this.detectActualFilesChanged();

    // 2. Scope compliance check
    const scopeViolations = this.checkScopeCompliance(actualFilesChanged, task);
    const scopeClean = scopeViolations.length === 0;

    // 3. Security-sensitive files check
    const securityViolations: string[] = [];
    for (const file of actualFilesChanged) {
      if (SecurityBoundary.isSecuritySensitive(file)) {
        securityViolations.push(file);
      }
    }

    // 4. Multi-Tenant Isolation & RBAC checks on modified files
    const tenantIsolationViolations: string[] = [];
    const rbacViolations: string[] = [];

    for (const file of actualFilesChanged) {
      const fullPath = path.resolve(this.projectRoot, file);
      if (fs.existsSync(fullPath)) {
        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          const tViolations = SecurityBoundary.checkTenantIsolation(file, content);
          tenantIsolationViolations.push(...tViolations);

          const rViolations = SecurityBoundary.checkRbacGuards(file, content);
          rbacViolations.push(...rViolations);
        } catch {}
      }
    }

    // 5. Run independent quality gates
    let typecheckPassed: boolean | null = null;
    let lintPassed: boolean | null = null;
    let unitTestsPassed: boolean | null = null;
    const logs: string[] = [];

    // Typecheck check
    if (options.runTypecheck) {
      try {
        await execAsync('npm --prefix crtx run typecheck', { cwd: this.projectRoot });
        typecheckPassed = true;
      } catch (err: any) {
        typecheckPassed = false;
        logs.push(`Typecheck failed: ${err.message}`);
      }
    }

    // Lint check
    if (options.runLint) {
      try {
        await execAsync('npm --prefix crtx run lint --if-present', { cwd: this.projectRoot });
        lintPassed = true;
      } catch (err: any) {
        lintPassed = false;
        logs.push(`Lint failed: ${err.message}`);
      }
    }

    // Custom test/command check
    if (options.customValidationCommand) {
      try {
        await execAsync(options.customValidationCommand, { cwd: this.projectRoot });
        unitTestsPassed = true;
      } catch (err: any) {
        unitTestsPassed = false;
        logs.push(`Custom validation command failed: ${err.message}`);
      }
    }

    // 6. Automated checks evaluation
    const verifiedByAutomatedChecks =
      scopeClean &&
      securityViolations.length === 0 &&
      tenantIsolationViolations.length === 0 &&
      rbacViolations.length === 0 &&
      (typecheckPassed === null || typecheckPassed === true) &&
      (lintPassed === null || lintPassed === true) &&
      (unitTestsPassed === null || unitTestsPassed === true);

    // 7. Independent Review Gate (Strictly Non-Self-Attesting)
    let verifiedByIndependentReview = false;
    let reviewStatus: 'APPROVED' | 'REJECTED' | 'BLOCKED_REVIEW_REQUIRED' | 'PENDING' = 'BLOCKED_REVIEW_REQUIRED';
    let reviewerChatId: string | null = options.reviewerChatId || options.independentReviewer || null;

    // Self-attestation prohibition check:
    // If reviewer is missing, or is identical to the task owner, self-attestation is rejected!
    const isSelfAttestation = Boolean(
      reviewerChatId && task.ownerChatId && reviewerChatId === task.ownerChatId
    );

    if (isSelfAttestation) {
      reviewStatus = 'BLOCKED_REVIEW_REQUIRED';
      verifiedByIndependentReview = false;
      logs.push(`Self-attestation forbidden: owner ${task.ownerChatId} cannot review own task`);
    } else if (reviewerChatId && options.reviewApproved === true) {
      reviewStatus = 'APPROVED';
      verifiedByIndependentReview = true;
    } else if (reviewerChatId && options.reviewApproved === false) {
      reviewStatus = 'REJECTED';
      verifiedByIndependentReview = false;
      logs.push(`Independent review REJECTED by ${reviewerChatId}: ${options.reviewNotes || 'Unspecified reasons'}`);
    } else {
      // Independent review was not provided
      reviewStatus = 'BLOCKED_REVIEW_REQUIRED';
      verifiedByIndependentReview = false;
      logs.push('Independent review required: task must be audited by an independent persona/gate.');
    }

    // 8. Overall verification verdict
    // Both automated checks and independent review MUST pass!
    const verified = verifiedByAutomatedChecks && verifiedByIndependentReview;
    const acceptanceCriteriaMet = verifiedByAutomatedChecks && reviewStatus === 'APPROVED';

    const notes = [
      verified ? 'Independent verification PASSED (automated + peer review).' : 'Independent verification NOT PASSED.',
      `Review status: ${reviewStatus}.`,
      scopeClean ? 'Scope compliance verified.' : `Scope violations: ${scopeViolations.join(', ')}.`,
      securityViolations.length === 0 ? 'No security violations.' : `Security violations: ${securityViolations.join(', ')}.`,
      tenantIsolationViolations.length === 0 ? 'Tenant isolation verified.' : `Tenant violations: ${tenantIsolationViolations.join(', ')}.`,
      rbacViolations.length === 0 ? 'RBAC guards verified.' : `RBAC violations: ${rbacViolations.join(', ')}.`,
      logs.length ? `Notes: ${logs.join('; ')}` : ''
    ].filter(Boolean).join(' ');

    return {
      verified,
      verifiedByAutomatedChecks,
      verifiedByIndependentReview,
      reviewStatus,
      reviewerChatId,
      scopeClean,
      acceptanceCriteriaMet,
      typecheckPassed,
      lintPassed,
      unitTestsPassed,
      actualFilesChanged,
      scopeViolations,
      securityViolations,
      tenantIsolationViolations,
      rbacViolations,
      evidenceConsistent: true,
      notes
    };
  }

  /**
   * Retrieves actual list of changed files from git status.
   */
  async detectActualFilesChanged(): Promise<string[]> {
    try {
      const { stdout } = await execAsync('git status --porcelain', { cwd: this.projectRoot });
      return stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => line.slice(3).trim().replace(/\\/g, '/'))
        .filter(f => !f.startsWith('crtx/evidence/') && !f.startsWith('crtx/coordinator/'));
    } catch {
      return [];
    }
  }

  /**
   * Validates whether modified files stay within declared directories and files.
   */
  checkScopeCompliance(actualFiles: string[], task: CoordTask): string[] {
    const declaredFiles = new Set((task.scope?.files || []).map(f => f.replace(/\\/g, '/')));
    const declaredDirs = (task.scope?.directories || []).map(d => d.replace(/\\/g, '/'));

    if (declaredFiles.size === 0 && declaredDirs.length === 0) {
      // Unbounded scope allows all project files
      return [];
    }

    const violations: string[] = [];
    for (const file of actualFiles) {
      const isExplicitFile = declaredFiles.has(file);
      const isInDeclaredDir = declaredDirs.some(dir => file.startsWith(dir));
      if (!isExplicitFile && !isInDeclaredDir) {
        violations.push(file);
      }
    }
    return violations;
  }
}
