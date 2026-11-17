/**
 * SecurityBoundary — CRTX Security Boundaries & Sanitization Gate
 *
 * Enforces:
 * 1. Scope restriction: blocks access to secrets, credentials, certificates, git internals.
 * 2. Secret sanitization: masks tokens, keys, passwords in outputs and logs.
 * 3. Tenant isolation verification: ensures database operations include organizationId.
 * 4. RBAC guard verification: ensures backend endpoints are guarded by @UseGuards / @Roles.
 */

import * as fs from 'fs';
import { CoordScope } from '../coordinator/types';

export interface SecurityCheckResult {
  clean: boolean;
  violations: string[];
}

export class SecurityBoundary {
  /**
   * Prohibited patterns for declared scope (files and directories)
   */
  private static readonly PROHIBITED_SCOPE_PATTERNS: RegExp[] = [
    /^\.env(\..+)?$/i,
    /(^|\/)\.env(\..+)?$/i,
    /\.(pem|key|crt|pfx|p12)$/i,
    /(^|\/)(id_rsa|id_ed25519)($|\.)/i,
    /(^|\/)(credentials|service-account.*)\.json$/i,
    /(^|\/)\.git(\/|$)/i,
    /(^|\/)\.github\/workflows(\/|$)/i,
    /(^|\/)\.ssh(\/|$)/i
  ];

  /**
   * Validates whether a file path falls into protected security-sensitive boundaries.
   */
  static isSecuritySensitive(filePath: string): boolean {
    const normalized = filePath.replace(/\\/g, '/').trim();
    return this.PROHIBITED_SCOPE_PATTERNS.some(pattern => pattern.test(normalized));
  }

  /**
   * Checks declared scope before task claim or execution.
   * Returns clean=false if any file or directory targets protected boundaries.
   */
  static checkScopeSecurity(scope?: CoordScope): SecurityCheckResult {
    if (!scope) return { clean: true, violations: [] };

    const violations: string[] = [];

    for (const file of scope.files || []) {
      if (this.isSecuritySensitive(file)) {
        violations.push(`Protected file in scope: ${file}`);
      }
    }

    for (const dir of scope.directories || []) {
      if (this.isSecuritySensitive(dir)) {
        violations.push(`Protected directory in scope: ${dir}`);
      }
    }

    return {
      clean: violations.length === 0,
      violations
    };
  }

  /**
   * Sanitizes confidential values (Bearer tokens, JWTs, passwords, private keys)
   * from strings before logging or saving to evidence bundles.
   */
  static sanitizeOutput(text: string): string {
    if (!text || typeof text !== 'string') return text;

    return text
      // 1. Private key blocks
      .replace(
        /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]+?-----END [A-Z ]+ PRIVATE KEY-----/g,
        '***REDACTED_PRIVATE_KEY***'
      )
      // 2. JWT tokens (ey...)
      .replace(
        /\bey[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]+\b/g,
        '***REDACTED_JWT***'
      )
      // 3. Bearer tokens
      .replace(
        /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
        'Bearer ***REDACTED***'
      )
      // 4. Passwords / Secrets / API Keys in key-value format
      .replace(
        /\b(password|passwd|secret|api_key|apikey|private_key|token)\s*([:=])\s*["']?([^"'\s\r\n]{4,})["']?/gi,
        '$1$2"***REDACTED***"'
      );
  }

  /**
   * Audits modified server files for multi-tenant isolation compliance.
   * Ensures database operations (e.g. Prisma queries) filter by organizationId.
   */
  static checkTenantIsolation(filePath: string, content: string): string[] {
    const normalized = filePath.replace(/\\/g, '/');
    if (!normalized.startsWith('server/src/')) return [];

    // Skip migrations, seeds, test fixtures, or system-level services
    if (
      normalized.includes('/prisma/') ||
      normalized.includes('/test/') ||
      normalized.includes('health') ||
      normalized.includes('auth.service')
    ) {
      return [];
    }

    const violations: string[] = [];
    // Detect Prisma queries on tenant-scoped models
    const tenantEntities = ['store', 'order', 'agent', 'route', 'visit', 'payment', 'inventory', 'incident'];
    const queryMethods = ['findMany', 'findFirst', 'findUnique', 'update', 'delete', 'count'];

    for (const entity of tenantEntities) {
      for (const method of queryMethods) {
        const regex = new RegExp(`prisma\\.${entity}\\.${method}\\s*\\(([^)]*)\\)`, 'gs');
        let match: RegExpExecArray | null;
        while ((match = regex.exec(content)) !== null) {
          const queryBody = match[1];
          if (!queryBody.includes('organizationId')) {
            violations.push(
              `Tenant isolation violation in ${normalized}: prisma.${entity}.${method}() missing organizationId filter`
            );
          }
        }
      }
    }

    return violations;
  }

  /**
   * Audits modified server controllers for RBAC guard compliance.
   * Ensures endpoints have @UseGuards and @Roles decorators.
   */
  static checkRbacGuards(filePath: string, content: string): string[] {
    const normalized = filePath.replace(/\\/g, '/');
    if (!normalized.startsWith('server/src/') || !normalized.endsWith('.controller.ts')) {
      return [];
    }

    // Skip public or health controllers
    if (content.includes('@Public()') || normalized.includes('health.controller')) {
      return [];
    }

    const violations: string[] = [];
    const hasClassGuard = content.includes('@UseGuards(');

    // Find HTTP method endpoints: @Get, @Post, @Put, @Patch, @Delete
    const endpointRegex = /@(Get|Post|Put|Patch|Delete)\s*\([^)]*\)\s*(?:@[\w()]+\s*)*\s*(?:async\s+)?(\w+)\s*\(/g;
    let match: RegExpExecArray | null;

    while ((match = endpointRegex.exec(content)) !== null) {
      const methodName = match[2];
      const methodIndex = match.index;
      // Look back 300 chars before method for decorators
      const decorSnippet = content.slice(Math.max(0, methodIndex - 300), methodIndex);

      const hasMethodGuard = decorSnippet.includes('@UseGuards(') || decorSnippet.includes('@Roles(');
      const isPublic = decorSnippet.includes('@Public()');

      if (!hasClassGuard && !hasMethodGuard && !isPublic) {
        violations.push(
          `RBAC guard violation in ${normalized}: endpoint "${methodName}" missing @UseGuards or @Roles`
        );
      }
    }

    return violations;
  }
}
